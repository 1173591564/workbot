/**
 * Memory & Token Governance · Milestone 4 回归套件（跨会话主动 RAG 召回）：
 *   1. 默认关闭验证：不传 recall=true 时绝不注入历史会话、不发射 recall SSE
 *   2. 快速模式跨会话召回：排除当前会话自身，召回高相关历史会话工作记忆与正文，发射 recall SSE 并注入 system prompt
 *   3. 深度模式跨会话召回：Hermes 提示词带入【跨会话历史参考】块并同步推送 recall SSE
 *   4. Playwright 浏览器 E2E：默认关闭 → 点亮「跨会话召回」开关 → 发送提问 → 展开「已参考 N 条历史记忆」并点击跳回源会话
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { sseEvents, startChatbot, startFakeHermes, streamText, TOKEN } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

async function startFakeDeepSeek(t) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ url: req.url, body });
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
      return;
    }
    const last = String(body?.messages?.at(-1)?.content || '');
    const reply = last.includes('大理')
      ? '已结合你之前的云南预算与双廊海景民宿偏好给出推荐方案。'
      : '好的，记录下了云南大理五日游预算 5000 元、住双廊海景民宿、不吃折耳根。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 420, completion_tokens: 90, prompt_cache_hit_tokens: 200, prompt_cache_miss_tokens: 220 },
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

test('M4 HTTP E2E：跨会话召回默认常开；显式 recall=false 可关闭；快速与深度模式均召回他话并排除本话', async (t) => {
  const ds = await startFakeDeepSeek(t);
  const hermes = await startFakeHermes(t, (_entry, _idx, res) => streamText(res, '深度模式已结合历史记忆完成调研。'));

  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-m4' },
  });

  // 先建立历史会话 A（含正文 + 工作记忆）
  const s1Evts = await sseEvents(await bot.chat({
    message: '规划云南行程：预算 5000 元，住双廊海景民宿，不吃折耳根',
    model: 'deepseek-flash',
  }));
  const sidOld = s1Evts.find((e) => e.type === 'session').sessionId;
  await fetch(`${bot.base}/api/sessions/${sidOld}/memory`, {
    method: 'PUT',
    headers: bot.headers,
    body: JSON.stringify({
      memory: {
        goal: '云南大理五日游',
        constraints: ['总预算 ≤ 5000 元', '不吃折耳根'],
      },
    }),
  });

  // 1a. 新会话显式传 recall: false：绝不发射 recall 事件，也不注入历史
  const reqIdxOff = ds.requests.length;
  const offEvts = await sseEvents(await bot.chat({
    message: '再帮我查查大理双廊海景民宿的价格',
    model: 'deepseek-flash',
    recall: false,
  }));
  assert.equal(offEvts.some((e) => e.type === 'recall'), false, '显式 recall=false 时不应发射 recall 事件');
  assert.ok(!JSON.stringify(ds.requests[reqIdxOff].body.messages).includes('[MEMORY_CONTEXT]'));

  // 1b. 新会话不传 recall 参数（默认常开）：应自动召回 sidOld 并以 [MEMORY_CONTEXT] 附着在当轮 user 消息（不动顶部 system）
  const reqIdxDef = ds.requests.length;
  const defEvts = await sseEvents(await bot.chat({
    message: '再帮我查查大理双廊海景民宿的价格和折耳根忌口',
    model: 'deepseek-flash',
  }));
  const defRecall = defEvts.find((e) => e.type === 'recall');
  assert.ok(defRecall && defRecall.items.some((it) => it.sessionId === sidOld), '默认常开时未传 recall 也应自动召回历史');
  const defMsgs = ds.requests[reqIdxDef].body.messages;
  assert.ok(!defMsgs.filter((m) => m.role === 'system').some((m) => String(m.content).includes('[MEMORY_CONTEXT]')));
  assert.match(String(defMsgs.at(-1)?.content || ''), /\[MEMORY_CONTEXT\]/);

  // 1c. 同会话下一轮再问同主题：窗口内已注入过的块通过 turnRecalls 增量去重，不重复注入且第 1 轮历史信封原样保留保 KV 缓存
  const defSid = defEvts.find((e) => e.type === 'session').sessionId;
  const reqIdxTurn2 = ds.requests.length;
  const turn2Evts = await sseEvents(await bot.chat({
    sessionId: defSid,
    message: '折耳根忌口和双廊预算具体怎么安排',
    model: 'deepseek-flash',
  }));
  const turn2Recall = turn2Evts.find((e) => e.type === 'recall');
  const recalledOldBlockIds = new Set(defRecall.items.filter((x) => x.sessionId === sidOld).map((x) => x.blockId));
  if (turn2Recall) {
    for (const it of turn2Recall.items) {
      assert.ok(!recalledOldBlockIds.has(it.blockId), `窗口内已注入过的块 ${it.blockId} 不得重复注入`);
    }
  }
  const turn2Msgs = ds.requests[reqIdxTurn2].body.messages;
  const firstUserInTurn2 = turn2Msgs.find((m) => m.role === 'user');
  assert.match(String(firstUserInTurn2?.content || ''), /\[MEMORY_CONTEXT\]/, '历史轮次已附着的信封必须原样回放以保前缀 KV 缓存');

  // 2. 在老会话自身开启 recall=true：严格排除当前会话自身，不自言自语
  const selfEvts = await sseEvents(await bot.chat({
    sessionId: sidOld,
    message: '关于折耳根和大理预算还有什么要注意',
    model: 'deepseek-flash',
    recall: true,
  }));
  const selfRecall = selfEvts.find((e) => e.type === 'recall');
  assert.ok(!selfRecall || !selfRecall.items.some((it) => it.sessionId === sidOld), '跨会话召回必须排除当前会话自身');

  // 3. 全新会话开启 recall=true（快速模式）：应召回 sidOld 并以 7 字段 JSON 信封注入 user 消息
  const reqIdxOn = ds.requests.length;
  const onEvts = await sseEvents(await bot.chat({
    message: '按我之前定的大理预算和忌口推荐 2 家双廊海景民宿',
    model: 'deepseek-flash',
    recall: true,
  }));
  const recallEvt = onEvts.find((e) => e.type === 'recall');
  assert.ok(recallEvt && recallEvt.items.length >= 1, '开启跨会话召回后应发射 recall 事件');
  assert.ok(recallEvt.items.some((it) => it.sessionId === sidOld), '应召回原大理行程会话 sidOld');
  const sentStr = JSON.stringify(ds.requests[reqIdxOn].body.messages);
  assert.match(sentStr, /\[MEMORY_CONTEXT\]/);
  assert.match(sentStr, /不吃折耳根/);

  // 4. 全新深度会话开启 recall=true：Hermes 提示词应带入 [MEMORY_CONTEXT] 信封
  const deepEvts = await sseEvents(await bot.chat({
    message: '深度调研大理双廊民宿价格和折耳根避雷餐厅',
    model: 'deepseek-flash',
    deep: true,
    recall: true,
  }));
  assert.ok(deepEvts.some((e) => e.type === 'recall' && e.items.some((x) => x.sessionId === sidOld)));
  assert.match(hermes.requests[0].text, /\[MEMORY_CONTEXT\]/);
  assert.match(hermes.requests[0].text, /5000/);
});

test('M4 浏览器 E2E：默认常开无需点击 → 自动展示可折叠历史记忆条并跳回原会话 → 点击可关闭并持久化', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('未安装 playwright（请设置 PLAYWRIGHT_MODULE）');
    return;
  }
  const ds = await startFakeDeepSeek(t);
  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-m4-ui' },
  });

  // 预种历史会话
  const oldEvts = await sseEvents(await bot.chat({
    message: '云南大理五日游预算 5000 元，住双廊海景民宿，不吃折耳根',
    model: 'deepseek-flash',
  }));
  const sidOld = oldEvts.find((e) => e.type === 'session').sessionId;
  await fetch(`${bot.base}/api/sessions/${sidOld}`, {
    method: 'PATCH',
    headers: bot.headers,
    body: JSON.stringify({ title: '云南大理五日游' }),
  });

  const shotsDir = process.env.M4_SHOTS_DIR || '';
  if (shotsDir) await mkdir(shotsDir, { recursive: true });

  const browser = await pw.chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.addInitScript((tok) => { localStorage.setItem('ds.token', tok); }, TOKEN);
  await page.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btnRecall', { timeout: 10_000 });

  // 默认应为常开态，无需手动点击即可直接提问触发召回
  assert.equal(await page.getAttribute('#btnRecall', 'aria-pressed'), 'true', '跨会话召回默认必须开启');

  await page.fill('#input', '按之前定好的大理双廊预算帮我推荐民宿');
  await page.click('#btnSend');

  await page.waitForSelector('.recall-box .recall-head', { timeout: 10_000 });
  const headText = await page.textContent('.recall-box .recall-head');
  assert.match(headText || '', /已参考 \d+ 条历史记忆/);
  await page.click('.recall-box .recall-head');
  await page.waitForSelector('.recall-box.open .recall-item', { timeout: 5_000 });
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-desktop-rag-recall.png') });

  // 点击召回项，应跳回历史会话「云南大理五日游」
  await page.click('.recall-box .recall-item');
  await page.waitForFunction(() => (document.getElementById('chatTitle')?.textContent || '').includes('云南大理五日游'), { timeout: 5_000 });

  // 点击按钮可关闭并持久化到 localStorage
  await page.click('#btnRecall');
  assert.equal(await page.getAttribute('#btnRecall', 'aria-pressed'), 'false', '点击后应切换为关闭态');
  assert.equal(await page.evaluate(() => localStorage.getItem('ds.recall')), '0');
  assert.deepEqual(pageErrors, [], `页面不应有 JS 异常：${pageErrors.join(' | ')}`);
});
