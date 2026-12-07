/**
 * Memory & Token Governance · Milestone 2 回归套件（结构化工作记忆 + 自动/手动压缩）：
 *   1. 单元：WorkingMemory 规范化（pinnedNotes 强制保留）、Prompt 格式化与 toApiMessages 水位线跳过
 *   2. HTTP E2E：手动编辑置顶指令 → 手动压缩（非破坏性保留原消息 + 记入 usageLogs source=compact + 下轮精简上下文 + 导出导入恢复）
 *   3. HTTP E2E：自动压缩阈值触发（memory_compact_start/end）与压缩失败故障隔离（绝不阻断正常对话）
 *   4. HTTP E2E：深度模式压缩同步换代 Hermes 线程（cb-<sid>-r1）并保留活跃工作台不误归档，下轮播种结构化工作记忆
 *   5. Playwright 桌面/移动双端 E2E：顶栏打开「工作记忆」面板、添加置顶指令、点击「立即压缩」、验证聊天流压缩分割线与视觉截图
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatWorkingMemoryForPrompt, normalizeWorkingMemory } from '../lib/memory.js';
import { toApiMessages } from '../lib/sessions.js';
import { sseEvents, startChatbot, startFakeHermes, TOKEN } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

async function startFakeDeepSeek(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ url: req.url, method: req.method, body });
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }));
      return;
    }
    await respond(body, requests.length - 1, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

function sendChatSse(res, text, usage) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({
    choices: [{ delta: {}, finish_reason: 'stop' }],
    ...(usage ? { usage } : {}),
  })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function sendCompactJson(res, memObj, usage = { prompt_tokens: 600, completion_tokens: 180 }) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    choices: [{ message: { content: JSON.stringify(memObj) } }],
    usage,
  }));
}

test('M2 单元：WorkingMemory 规范化保护 pinnedNotes，toApiMessages 仅发水位线之后原文', () => {
  const mem = normalizeWorkingMemory(
    {
      goal: '规划云南五日游',
      constraints: ['总预算不超过 5000 元', '总预算不超过 5000 元', '住海景民宿'],
      verifiedFacts: ['苍山洱海适合安排 2 天'],
      exclusions: ['不去商业化过重的酒吧街'],
      openQuestions: ['高铁还是飞机往返'],
      rollingSummary: '已确定行程框架与预算。',
      pinnedNotes: ['模型试图篡改的置顶'],
    },
    ['绝不推荐含折耳根的菜品'],
  );
  assert.deepEqual(mem.pinnedNotes, ['绝不推荐含折耳根的菜品'], 'preservePinned 必须原样保护用户置顶指令');
  assert.equal(mem.constraints.length, 2, '重复约束应去重');

  const block = formatWorkingMemoryForPrompt(mem);
  assert.match(block, /置顶永久指令/);
  assert.match(block, /绝不推荐含折耳根的菜品/);
  assert.match(block, /不去商业化过重的酒吧街/);

  const session = {
    id: 's1',
    title: '云南',
    model: 'deepseek-flash',
    createdAt: 1,
    updatedAt: 4,
    leafId: 'n4',
    nodes: [
      { id: 'n1', parentId: null, role: 'user', content: '旧问题1', createdAt: 1 },
      { id: 'n2', parentId: 'n1', role: 'assistant', content: '旧回答1', createdAt: 2 },
      { id: 'n3', parentId: 'n2', role: 'user', content: '新问题2', createdAt: 3 },
      { id: 'n4', parentId: 'n3', role: 'assistant', content: '新回答2', createdAt: 4 },
    ],
  };
  const msgs = toApiMessages(session, '系统提示', 'n4', { memoryBlock: block, watermarkNodeId: 'n2' });
  const contents = msgs.map((m) => String(m.content));
  assert.ok(contents.some((c) => c.includes('绝不推荐含折耳根的菜品')));
  assert.ok(!contents.some((c) => c.includes('旧问题1')), '水位线及之前消息不应再原样发送');
  assert.ok(!contents.some((c) => c.includes('旧回答1')));
  assert.ok(contents.some((c) => c.includes('新问题2')));
  assert.ok(contents.some((c) => c.includes('新回答2')));
});

test('M2 HTTP E2E：手动编辑置顶指令 + 手动压缩 + 非破坏性保留 + 导出导入恢复', async (t) => {
  const ds = await startFakeDeepSeek(t, async (body, _idx, res) => {
    const isCompact = body?.stream === false && String(body?.messages?.[0]?.content || '').includes('工作记忆提炼引擎');
    if (isCompact) {
      assert.match(String(body.messages[1].content), /保留预算和忌口/, '手动压缩 focus 应传给压缩模型');
      sendCompactJson(res, {
        goal: '制定大理丽江五日游行程',
        constraints: ['总预算 ≤ 5000 元', '不吃折耳根'],
        verifiedFacts: ['洱海环湖安排在第二天'],
        exclusions: ['排除跟团大巴'],
        openQuestions: ['确认酒店是否含早'],
        rollingSummary: '前几轮已敲定大理优先、排除跟团游。',
      });
      return;
    }
    sendChatSse(res, '好的，已按你的要求继续规划。', {
      prompt_tokens: 2200,
      completion_tokens: 300,
      prompt_cache_hit_tokens: 1500,
      prompt_cache_miss_tokens: 700,
    });
  });

  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-m2' },
  });

  // 跑 4 轮对话（8 条消息）
  let sid = '';
  for (let i = 1; i <= 4; i += 1) {
    const res = await bot.chat({
      sessionId: sid || undefined,
      message: `第 ${i} 轮讨论：云南预算 5000 元，绝不跟团，不吃折耳根。`,
      model: 'deepseek-flash',
    });
    const evts = await sseEvents(res);
    sid = sid || evts.find((e) => e.type === 'session')?.sessionId;
  }
  assert.ok(sid);

  // 手动写入置顶指令
  const putRes = await fetch(`${bot.base}/api/sessions/${sid}/memory`, {
    method: 'PUT',
    headers: bot.headers,
    body: JSON.stringify({
      memory: { pinnedNotes: ['所有价格必须标注人民币含税价'] },
    }),
  });
  assert.equal(putRes.status, 200);
  const putData = await putRes.json();
  assert.deepEqual(putData.checkpoint.memory.pinnedNotes, ['所有价格必须标注人民币含税价']);

  // 手动压缩
  const compactRes = await fetch(`${bot.base}/api/sessions/${sid}/compact`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ focus: '保留预算和忌口' }),
  });
  assert.equal(compactRes.status, 200);
  const cData = await compactRes.json();
  assert.equal(cData.ok, true);
  assert.equal(cData.compactedCount, 4, '8 条消息留最近 4 条，应压缩前 4 条');
  assert.deepEqual(cData.checkpoint.memory.pinnedNotes, ['所有价格必须标注人民币含税价'], '手动压缩不得丢失置顶指令');
  assert.ok(cData.checkpoint.memory.exclusions.includes('排除跟团大巴'));

  // 原始历史 8 条全部完整保留
  const detail = await bot.session(sid);
  assert.equal(detail.session.messages.length, 8, '压缩是非破坏性的，全部原消息必须完整保留');
  assert.equal(detail.memoryCheckpoint.watermarkNodeId, detail.session.messages[3].id);

  // 下一轮快速对话应注入工作记忆并跳过前 4 条原文
  const beforeReqs = ds.requests.length;
  await sseEvents(await bot.chat({ sessionId: sid, message: '推荐 3 家大理民宿', model: 'deepseek-flash' }));
  const nextReq = ds.requests[beforeReqs].body;
  const serialized = JSON.stringify(nextReq.messages);
  assert.match(serialized, /所有价格必须标注人民币含税价/);
  assert.match(serialized, /排除跟团大巴/);
  assert.ok(!serialized.includes('第 1 轮讨论'), '被压缩的第 1 轮不应再原样发送');
  assert.ok(serialized.includes('第 3 轮讨论'), '水位线之后的近期轮次应原样保留');

  // usageLogs 应记录了 source = compact
  const stats = await (await fetch(`${bot.base}/api/usage/stats?range=7d`, { headers: bot.headers })).json();
  assert.ok(stats.bySource.some((x) => x.source === 'compact'), '压缩调用应计入 usageLogs(source=compact)');

  // 导出再导入到新实例应完整恢复 memoryCheckpoints
  const exported = await bot.exportAll();
  assert.ok(Array.isArray(exported.memoryCheckpoints) && exported.memoryCheckpoints.length >= 1);
  const bot2 = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-m2-2' },
  });
  const imp = await bot2.importAll(exported);
  assert.ok(imp.memoryCheckpoints?.imported >= 1);
  const restored = await bot2.session(sid);
  assert.equal(restored.memoryCheckpoint?.memory?.goal, '制定大理丽江五日游行程');
  assert.deepEqual(restored.memoryCheckpoint?.memory?.pinnedNotes, ['所有价格必须标注人民币含税价']);
});

test('M2 HTTP E2E：自动压缩触发（低阈值）与压缩失败故障隔离', async (t) => {
  let failCompact = false;
  let compactCalls = 0;
  const ds = await startFakeDeepSeek(t, async (body, _idx, res) => {
    const isCompact = body?.stream === false && String(body?.messages?.[0]?.content || '').includes('工作记忆提炼引擎');
    if (isCompact) {
      compactCalls += 1;
      if (failCompact) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'compactor overloaded' } }));
        return;
      }
      sendCompactJson(res, {
        goal: '完成自动压缩验证',
        constraints: ['保持零依赖'],
        verifiedFacts: ['前 3 轮已自动归档'],
        exclusions: [],
        openQuestions: [],
        rollingSummary: '自动压缩成功合并上下文。',
      });
      return;
    }
    sendChatSse(res, '收到！继续执行任务。', {
      prompt_tokens: 1800,
      completion_tokens: 400,
    });
  });

  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-test-m2-auto',
      AUTO_COMPACT_THRESHOLD: '1500', // 测试用低阈值，3 轮（6 条）后的第 4 轮即触发
    },
  });

  let sid = '';
  for (let i = 1; i <= 3; i += 1) {
    const evts = await sseEvents(await bot.chat({
      sessionId: sid || undefined,
      message: `第 ${i} 轮积累上下文`,
      model: 'deepseek-flash',
    }));
    sid = sid || evts.find((e) => e.type === 'session')?.sessionId;
  }

  // 第 4 轮先模拟压缩失败：应发射 memory_compact_end(ok=false)，但主回答照常成功
  failCompact = true;
  const failEvts = await sseEvents(await bot.chat({
    sessionId: sid,
    message: '第 4 轮（模拟压缩临时失败）',
    model: 'deepseek-flash',
  }));
  assert.ok(failEvts.some((e) => e.type === 'memory_compact_start' && e.trigger === 'auto'));
  assert.ok(failEvts.some((e) => e.type === 'memory_compact_end' && e.ok === false));
  assert.ok(failEvts.some((e) => e.type === 'end' && e.assistantId), '压缩失败不得阻断正常回答');

  // 第 5 轮压缩恢复正常：应自动压缩并落检查点
  failCompact = false;
  const okEvts = await sseEvents(await bot.chat({
    sessionId: sid,
    message: '第 5 轮（自动压缩应成功）',
    model: 'deepseek-flash',
  }));
  assert.ok(okEvts.some((e) => e.type === 'memory_compact_start' && e.trigger === 'auto'));
  const compactEnd = okEvts.find((e) => e.type === 'memory_compact_end');
  assert.equal(compactEnd?.ok, true);
  assert.equal(compactEnd?.memory?.goal, '完成自动压缩验证');
  assert.equal(compactCalls, 2);
});

test('M2 HTTP E2E：深度模式压缩换代 Hermes 线程且保留活跃工作台，下轮播种结构化工作记忆', async (t) => {
  const ds = await startFakeDeepSeek(t, async (body, _idx, res) => {
    const isCompact = body?.stream === false && String(body?.messages?.[0]?.content || '').includes('工作记忆提炼引擎');
    if (isCompact) {
      sendCompactJson(res, {
        goal: '筛选云南高性价比海景酒店',
        constraints: ['单晚预算 ≤ 600 元'],
        verifiedFacts: ['已建立云南酒店对比工作台'],
        exclusions: ['排除无窗房型'],
        openQuestions: [],
        rollingSummary: '前 3 轮已完成调研与初步工作台搭建。',
      });
      return;
    }
    // GUI Synthesizer
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const line of [
      JSON.stringify({ op: 'meta', title: '云南酒店筛选' }),
      JSON.stringify({ op: 'component', value: { id: 'root', type: 'Column', children: ['t1'] } }),
      JSON.stringify({ op: 'component', value: { id: 't1', type: 'Text', text: '共 4 家备选' } }),
      JSON.stringify({ op: 'done' }),
    ]) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${line}\n` } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  const hermes = await startFakeHermes(t, async (_entry, idx, res) => {
    const text = idx === 0
      ? '调研完毕。\n\n```ui-brief\n{"title":"云南酒店筛选","goal":"筛选酒店","data":{"hotels":[{"name":"洱海松月","price":420}]}}\n```'
      : `深度第 ${idx + 1} 轮回复完毕。`;
    sendChatSse(res, text, { prompt_tokens: 1500, completion_tokens: 300 });
  });

  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-test-m2-deep',
      GUI_AGENT_BASE_URL: ds.baseUrl,
      GUI_AGENT_API_KEY: 'sk-test-m2-deep',
    },
  });

  let sid = '';
  let surfaceId = '';
  for (let i = 1; i <= 3; i += 1) {
    const evts = await sseEvents(await bot.chat({
      sessionId: sid || undefined,
      message: `深度第 ${i} 轮：筛选云南海景酒店，预算 600 以内`,
      model: 'deepseek-flash',
      deep: true,
    }));
    sid = sid || evts.find((e) => e.type === 'session')?.sessionId;
    const se = evts.find((e) => e.type === 'surface_end' && e.ok);
    if (se?.surfaceId) surfaceId = se.surfaceId;
  }
  assert.ok(surfaceId, '首轮应创建工作台');

  // 执行深度会话手动压缩
  const compactRes = await fetch(`${bot.base}/api/sessions/${sid}/compact`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({}),
  });
  assert.equal(compactRes.status, 200);
  const cData = await compactRes.json();
  assert.equal(cData.hermesRotated, true, '深度会话压缩应同步换代 Hermes 线程');
  assert.equal(cData.hermesGen, 1);

  // 活跃工作台仍为 active 且不误归档
  const detail = await bot.session(sid);
  const sf = detail.surfaces.find((x) => x.surfaceId === surfaceId);
  assert.equal(sf?.status, 'active', '压缩记忆绝不能归档活跃工作台');

  // 下一轮深度提问应打到新代际 cb-<sid>-r1，且携带结构化工作记忆
  const beforeHermes = hermes.requests.length;
  await sseEvents(await bot.chat({
    sessionId: sid,
    message: '再补充两家双廊古镇的备选',
    model: 'deepseek-flash',
    deep: true,
  }));
  const nextReq = hermes.requests[beforeHermes];
  assert.equal(nextReq.session, `cb-${sid}-r1`, '压缩后应切换到新一代 Hermes 线程');
  assert.match(nextReq.text, /筛选云南高性价比海景酒店/);
  assert.match(nextReq.text, /排除无窗房型/);
});

test('M2 浏览器 E2E：打开「工作记忆」面板、置顶约束、点击压缩、验证聊天流分割线与桌面/手机视觉自查', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('未安装 playwright（请设置 PLAYWRIGHT_MODULE）');
    return;
  }

  const ds = await startFakeDeepSeek(t, async (body, _idx, res) => {
    const isCompact = body?.stream === false && String(body?.messages?.[0]?.content || '').includes('工作记忆提炼引擎');
    if (isCompact) {
      sendCompactJson(res, {
        goal: '推进 Workbot 混合检索与工作记忆落地',
        constraints: ['零第三方运行时依赖', 'Node 20 文件引擎与 SQLite 双栈同构'],
        verifiedFacts: ['生产环境 SQLite 3.54.1 内置 FTS5', '默认上下文窗口 1M，自动压缩阈值 256K'],
        exclusions: ['不用 trigram 单独做中文索引'],
        openQuestions: ['后续是否接入硅基流动 bge-m3'],
        rollingSummary: '已完成 M1 用量账本，当前正在验证 M2 工作记忆与非破坏性压缩。',
      });
      return;
    }
    sendChatSse(res, '明白，这项架构约束已记录在案。', {
      prompt_tokens: 6400,
      completion_tokens: 420,
      prompt_cache_hit_tokens: 4800,
      prompt_cache_miss_tokens: 1600,
    });
  });

  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-m2-ui' },
  });

  // 预种 3 轮对话（6 条消息），浏览器直接打开体验长会话压缩
  let sid = '';
  for (let i = 1; i <= 3; i += 1) {
    const evts = await sseEvents(await bot.chat({
      sessionId: sid || undefined,
      message: `讨论第 ${i} 轮：记住零依赖和双栈同构约束，不用 trigram。`,
      model: 'deepseek-flash',
    }));
    sid = sid || evts.find((e) => e.type === 'session')?.sessionId;
  }

  const shotsDir = process.env.M2_SHOTS_DIR || '';
  if (shotsDir) await mkdir(shotsDir, { recursive: true });

  const browser = await pw.chromium.launch();
  t.after(() => browser.close());

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.addInitScript(({ tok, sessionId }) => {
    localStorage.setItem('ds.token', tok);
    localStorage.setItem('ds.sessionId', JSON.stringify(sessionId));
  }, { tok: TOKEN, sessionId: sid });
  await page.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.msg.assistant', { timeout: 10_000 });

  // 1. 点击顶栏「工作记忆」图标打开右侧面板
  await page.click('#btnMemory');
  await page.waitForSelector('#panelMemory:not([hidden]) #btnCompactNow', { timeout: 5_000 });

  // 2. 添加一条置顶永久指令
  const pinInput = page.locator('#panelMemory .mem-section.is-pinned .mem-add-input');
  await pinInput.fill('回答先给结论再展开细节');
  await pinInput.press('Enter');
  await page.waitForSelector('#panelMemory .mem-section.is-pinned .mem-item-text', { timeout: 5_000 });
  assert.match(await page.textContent('#panelMemory .mem-section.is-pinned .mem-item-text') || '', /回答先给结论/);

  // 3. 点击「立即压缩」
  await page.click('#btnCompactNow');
  await page.waitForSelector('.compact-divider', { timeout: 10_000 });
  const divText = await page.textContent('.compact-divider-text');
  assert.match(divText || '', /已压缩至工作记忆/, `聊天流应出现非破坏性压缩分割线，实际：${divText}`);
  assert.match(divText || '', /省 ~[\d.]+k? tokens/, `压缩后应真实体现节省的 tokens，实际：${divText}`);
  const btnTextAfter = await page.textContent('#btnCompactNow');
  assert.equal(btnTextAfter, '立即压缩', '压缩完成后按钮应恢复为「立即压缩」而非卡在「压缩中…」');
  const panelText = await page.textContent('#panelMemory');
  assert.match(panelText || '', /零第三方运行时依赖/);
  assert.match(panelText || '', /不用 trigram 单独做中文索引/);
  assert.match(panelText || '', /回答先给结论再展开细节/, '压缩后置顶指令仍需显示');
  assert.deepEqual(pageErrors, [], `页面不应有 JS 异常：${pageErrors.join(' | ')}`);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-desktop-memory-panel.png') });

  // 4. 手机视口打开「工作记忆」面板检查无横向溢出
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mPage = await mCtx.newPage();
  await mPage.addInitScript(({ tok, sessionId }) => {
    localStorage.setItem('ds.token', tok);
    localStorage.setItem('ds.sessionId', JSON.stringify(sessionId));
  }, { tok: TOKEN, sessionId: sid });
  await mPage.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await mPage.waitForSelector('.compact-divider', { timeout: 10_000 });
  await mPage.click('.compact-divider-btn');
  await mPage.waitForSelector('#panelMemory:not([hidden]) .mem-hero', { timeout: 5_000 });
  const overflow = await mPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow, false, '手机端工作记忆抽屉不得横向溢出');
  if (shotsDir) await mPage.screenshot({ path: join(shotsDir, '02-mobile-memory-panel.png') });
  await mCtx.close();
});
