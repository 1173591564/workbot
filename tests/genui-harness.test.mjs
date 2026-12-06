/**
 * Generative UI v2 · Milestone 3 回归套件（Dual-Agent GENUI-Harness）：
 *   1. extractUiBrief / buildGuiSystemPrompt 单元测试（围栏剥离、容错、allowScripts 开关）
 *   2. 双 Agent 端到端管道：Hermes 收轻量 ui-brief 契约（不背 3500 字组件协议）→ 静默剥离围栏 → GUI Synthesizer 实时流式编译
 *   3. 三级交互分流：L1（scope=ui_only）直达 GUI Agent 绝不唤醒 Hermes；L2（scope=research）带偏好 Diff 回流 Hermes + GUI 增量补丁
 *   4. 独立失败隔离与一键重试（Playwright 浏览器）：GUI Agent 失败保留 Hermes 正文 → 点击「重新生成工作台」复用 ui-brief 零 Hermes 调用完成装配
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildGuiSystemPrompt, extractUiBrief } from '../lib/gui-agent.js';
import { sseEvents, startChatbot, startFakeHermes, streamText, TOKEN } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

/** 假 GUI Synthesizer（模拟 DeepSeek Chat Completions SSE 端点） */
async function startFakeGuiAgent(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ url: req.url, body });
    try {
      await respond(body, requests.length - 1, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

function streamGuiOps(res, lines) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const line of lines) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${line}\n` } }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function sampleBriefFence() {
  const brief = {
    title: '云南 5 日酒店筛选',
    goal: '帮用户在 4 家真实酒店里按单晚预算与偏好标签筛选',
    ambiguities: ['单晚预算上限', '偏好标签（湖景/亲子/安静）'],
    data: {
      hotels: [
        { name: '洱海松月', city: '大理', price: 420, tags: ['lake', 'family'] },
        { name: '古城云栖', city: '丽江', price: 320, tags: ['quiet'] },
        { name: '雪山观景', city: '丽江', price: 680, tags: ['family', 'quiet'] },
        { name: '泸沽秘境', city: '宁蒗', price: 850, tags: ['lake', 'quiet'] },
      ],
    },
    preferredActions: [
      { action: 'toggle_compact_view', label: '切换紧凑视图', scope: 'ui_only' },
      { action: 'find_more_hotels', label: '按预算补查更多酒店', scope: 'research' },
    ],
  };
  return `已完成云南热门区域酒店调研，共整理 4 家高分备选。\n\n\`\`\`ui-brief\n${JSON.stringify(brief)}\n\`\`\``;
}

function sampleCreateOps() {
  return [
    JSON.stringify({ op: 'meta', title: '云南 5 日酒店筛选', ambiguities: ['单晚预算上限', '偏好标签'] }),
    JSON.stringify({ op: 'step', label: '搭建决策面板骨架', detail: '指标卡 · 滑块筛选 · 候选表' }),
    JSON.stringify({ op: 'component', value: { id: 'root', type: 'Column', children: ['kpiRow', 'controls', 'tbl', 'actRow'] } }),
    JSON.stringify({ op: 'component', value: { id: 'kpiRow', type: 'Row', children: ['mCount', 'mAvg'] } }),
    JSON.stringify({ op: 'component', value: { id: 'mCount', type: 'Metric', label: '匹配酒店', value: { path: '/derived/count' }, unit: '家', tone: 'info' } }),
    JSON.stringify({ op: 'component', value: { id: 'mAvg', type: 'Metric', label: '均价', value: { path: '/derived/avgPrice' }, unit: '元/晚', tone: 'ok' } }),
    JSON.stringify({ op: 'component', value: { id: 'controls', type: 'Card', title: '偏好调节', children: ['sBudget'] } }),
    JSON.stringify({ op: 'component', value: { id: 'sBudget', type: 'Slider', label: '单晚预算上限', bind: '/filters/maxBudget', min: 200, max: 1000, step: 50, unit: '元' } }),
    JSON.stringify({
      op: 'component',
      value: {
        id: 'tbl',
        type: 'Table',
        columns: [
          { key: 'name', label: '酒店' },
          { key: 'city', label: '城市' },
          { key: 'price', label: '价格' },
        ],
        rows: { path: '/derived/matched' },
      },
    }),
    JSON.stringify({ op: 'component', value: { id: 'actRow', type: 'Row', children: ['btnView', 'btnResearch'] } }),
    JSON.stringify({
      op: 'component',
      value: { id: 'btnView', type: 'Button', label: '切换紧凑视图', action: 'toggle_compact_view', scope: 'ui_only', variant: 'secondary' },
    }),
    JSON.stringify({
      op: 'component',
      value: {
        id: 'btnResearch',
        type: 'Button',
        label: '按预算补查更多酒店',
        action: 'find_more_hotels',
        scope: 'research',
        variant: 'primary',
        context: { maxBudget: { path: '/filters/maxBudget' }, matchedCount: { path: '/derived/count' } },
      },
    }),
    JSON.stringify({ op: 'data', path: '/filters', value: { maxBudget: 900 } }),
    JSON.stringify({
      op: 'data',
      path: '/hotels',
      value: [
        { name: '洱海松月', city: '大理', price: 420, tags: ['lake', 'family'] },
        { name: '古城云栖', city: '丽江', price: 320, tags: ['quiet'] },
        { name: '雪山观景', city: '丽江', price: 680, tags: ['family', 'quiet'] },
        { name: '泸沽秘境', city: '宁蒗', price: 850, tags: ['lake', 'quiet'] },
      ],
    }),
    JSON.stringify({
      op: 'compute',
      path: '/derived/matched',
      expr: {
        op: 'filter',
        input: { op: 'ref', path: '/hotels' },
        where: { op: 'lte', args: [{ op: 'item', key: 'price' }, { op: 'ref', path: '/filters/maxBudget' }] },
      },
    }),
    JSON.stringify({ op: 'compute', path: '/derived/count', expr: { op: 'count', input: { op: 'ref', path: '/derived/matched' } } }),
    JSON.stringify({ op: 'compute', path: '/derived/avgPrice', expr: { op: 'round', args: [{ op: 'avg', input: { op: 'ref', path: '/derived/matched' }, key: 'price' }] } }),
    JSON.stringify({ op: 'done' }),
  ];
}

test('extractUiBrief & buildGuiSystemPrompt：正确剥离围栏、容错坏 JSON 并尊重 allowScripts', () => {
  const ok = extractUiBrief(sampleBriefFence());
  assert.ok(ok && ok.brief);
  assert.equal(ok.content, '已完成云南热门区域酒店调研，共整理 4 家高分备选。');
  assert.equal(ok.brief.title, '云南 5 日酒店筛选');
  assert.equal(ok.brief.ambiguities.length, 2);
  assert.equal(ok.brief.preferredActions[0].scope, 'ui_only');
  assert.equal(ok.brief.preferredActions[1].scope, 'research');

  const bad = extractUiBrief('结论。\n```ui-brief\n{bad\n```');
  assert.ok(bad && !bad.brief && bad.error);
  assert.equal(bad.content, '结论。');

  assert.equal(extractUiBrief('纯文字回答，无围栏'), null);

  const pNoScript = buildGuiSystemPrompt({ mode: 'create', allowScripts: false });
  assert.match(pNoScript, /本轮禁用 Script/);
  assert.doesNotMatch(pNoScript, /"type":"Script"/);
  const pWithScript = buildGuiSystemPrompt({ mode: 'create', allowScripts: true });
  assert.match(pWithScript, /"type":"Script"/);
});

test('双 Agent GENUI-Harness + L1/L2 动作分流：Hermes 瘦身提示词、静默剥离 ui-brief、L1 零 Hermes 唤醒、L2 带偏好 Diff', async (t) => {
  const hermes = await startFakeHermes(t, (_entry, idx, res) => {
    if (idx === 0) return streamText(res, sampleBriefFence());
    // L2 动作轮：Hermes 返回增量 ui-brief，交由 GUI Synthesizer 流式补丁
    const patchBrief = {
      patchMode: true,
      title: '云南 5 日酒店筛选',
      goal: '在 450 元以内追加 1 家新查到的苍山民宿',
      data: {
        addedHotel: { name: '苍山溪舍', city: '大理', price: 390, tags: ['quiet'] },
      },
    };
    return streamText(res, `已为你补查到 1 家 450 元以内的高性价比民宿。\n\n\`\`\`ui-brief\n${JSON.stringify(patchBrief)}\n\`\`\``);
  });

  const gui = await startFakeGuiAgent(t, (_body, idx, res) => {
    if (idx === 0) return streamGuiOps(res, sampleCreateOps());
    if (idx === 1) {
      // L1 纯视图动作：直接给卡片加一条视图徽章
      return streamGuiOps(res, [
        JSON.stringify({ op: 'step', label: '切换为紧凑卡片展示' }),
        JSON.stringify({ op: 'component', value: { id: 'viewTag', type: 'Badge', text: '紧凑对比视图', tone: 'info' } }),
        JSON.stringify({ op: 'component', value: { id: 'root', type: 'Column', children: ['viewTag', 'kpiRow', 'controls', 'tbl', 'actRow'] } }),
        JSON.stringify({ op: 'done' }),
      ]);
    }
    // L2 动作补丁：把 Hermes 查到的新酒店追加进 /hotels
    return streamGuiOps(res, [
      JSON.stringify({ op: 'step', label: '合并新查到的苍山溪舍' }),
      JSON.stringify({
        op: 'data_append',
        path: '/hotels',
        items: [{ name: '苍山溪舍', city: '大理', price: 390, tags: ['quiet'] }],
      }),
      JSON.stringify({ op: 'done' }),
    ]);
  });

  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: {
      GUI_AGENT_BASE_URL: gui.baseUrl,
      GUI_AGENT_MODEL: 'deepseek-flash',
    },
  });

  // 1. 首轮双 Agent 协作
  const chatEvts = await sseEvents(await bot.chat({ message: '帮我查云南 5 日酒店', deep: true }));
  assert.equal(hermes.requests.length, 1);
  assert.equal(gui.requests.length, 1);
  // Hermes 收到的必须是瘦身后的 ui-brief 契约，而不是 3500 字组件协议
  assert.match(hermes.requests[0].text, /```ui-brief/);
  assert.doesNotMatch(hermes.requests[0].text, /wb\.onState/);
  assert.ok(hermes.requests[0].text.length < 700, `Hermes 提示词应大幅瘦身，实得 ${hermes.requests[0].text.length} 字`);

  // 流式推送的 content 中不能泄露出原始 ui-brief JSON
  const streamedText = chatEvts.filter((e) => e.type === 'content').map((e) => e.text).join('');
  assert.ok(streamedText.includes('共整理 4 家高分备选'));
  assert.ok(!streamedText.includes('ui-brief') && !streamedText.includes('preferredActions'));

  // GUI Synthesizer 应使用 deepseek-flash 且不开启 tools / thinking
  assert.equal(gui.requests[0].body.model, 'deepseek-flash');
  assert.equal(gui.requests[0].body.thinking?.type, 'disabled');
  assert.equal(gui.requests[0].body.tools, undefined);

  const sEnd = chatEvts.find((e) => e.type === 'surface_end');
  assert.equal(sEnd.ok, true);
  const surfaceId = sEnd.surfaceId;
  assert.ok(surfaceId);

  // 2. L1 纯视图动作（scope=ui_only）：直达 GUI Agent，绝不唤醒 Hermes
  const l1Evts = await sseEvents(await bot.action(surfaceId, {
    eventId: 'evt-l1-compact',
    baseRevision: 1,
    action: 'toggle_compact_view',
    sourceComponentId: 'btnView',
    context: {},
    drafts: [],
  }));
  assert.equal(hermes.requests.length, 1, 'L1 纯视图动作绝不能唤醒 Hermes');
  assert.equal(gui.requests.length, 2, 'L1 纯视图动作应直达 GUI Agent');
  const l1End = l1Evts.find((e) => e.type === 'action_end');
  assert.equal(l1End.state, 'done');
  assert.equal(l1End.surface.revision, 2);
  assert.ok(l1End.surface.components.some((c) => c.id === 'viewTag'));

  // 3. L2 调研动作（scope=research）：带偏好 Diff（900 → 450）回流 Hermes → 再由 GUI Agent 打补丁
  const l2Evts = await sseEvents(await bot.action(surfaceId, {
    eventId: 'evt-l2-more',
    baseRevision: 2,
    action: 'find_more_hotels',
    sourceComponentId: 'btnResearch',
    context: { maxBudget: 450, matchedCount: 2 },
    drafts: [{ path: '/filters/maxBudget', value: 450, baseRev: 0 }],
  }));
  assert.equal(hermes.requests.length, 2, 'L2 调研动作应唤醒 Hermes');
  assert.equal(gui.requests.length, 3, 'L2 返回 ui-brief 后应交由 GUI Agent 增量编译');
  assert.match(hermes.requests[1].text, /450（原值：900）/, 'L2 提示词应包含用户偏好变动 Diff');
  assert.match(hermes.requests[1].text, /"matchedCount":2/, 'L2 提示词应包含派生计算摘要');
  const l2End = l2Evts.find((e) => e.type === 'action_end');
  assert.equal(l2End.state, 'done');
  assert.equal(l2End.surface.revision, 3);
  assert.equal(l2End.surface.data.hotels.length, 5);
  assert.equal(l2End.surface.data.hotels[4].name, '苍山溪舍');
});

test('Playwright E2E：GUI Agent 失败隔离保留 Hermes 正文，点「重新生成工作台」零 Hermes 重跑成功装配', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('Playwright 不可用（设置 PLAYWRIGHT_MODULE 以运行浏览器回归）');
    return;
  }

  const shotsDir = process.env.GENUI_SHOTS_DIR || '';
  if (shotsDir) await mkdir(shotsDir, { recursive: true });
  const shot = async (page, name) => {
    if (!shotsDir) return;
    await page.waitForTimeout(320);
    await page.screenshot({ path: join(shotsDir, name), fullPage: false });
  };

  const hermes = await startFakeHermes(t, (_entry, _idx, res) => streamText(res, sampleBriefFence()));
  const gui = await startFakeGuiAgent(t, (_body, idx, res) => {
    if (idx === 0) {
      // 首次合成故意返回 502，验证故障隔离
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream temporary overload' } }));
      return;
    }
    streamGuiOps(res, sampleCreateOps());
  });

  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { GUI_AGENT_BASE_URL: gui.baseUrl },
  });

  const browser = await pw.chromium.launch();
  t.after(async () => { await browser.close(); });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript((tok) => { localStorage.setItem('ds.token', tok); }, TOKEN);
  const page = await context.newPage();
  await page.goto(bot.base);
  await page.waitForSelector('.welcome');
  await page.click('#btnDeep');
  await page.fill('#input', '帮我查云南 5 日酒店');
  await page.click('#btnSend');

  // 等待本轮完全结束（含 refreshSession 重绘）后，工作台失败状态与重试按钮依然稳固存在
  await page.waitForFunction(() =>
    !document.querySelector('#btnSend.stop')
    && !!document.querySelector('.surface .surface-retry-btn'),
  null, { timeout: 8000 });
  const failedState = await page.evaluate(() => {
    const bar = document.querySelector('.surface .surface-retry-bar');
    return {
      prose: document.querySelector('.msg.assistant .prose')?.textContent || '',
      statusText: document.querySelector('.surface .surface-status-text')?.textContent || '',
      retryVisible: !!bar && !bar.hidden,
    };
  });
  assert.ok(failedState.prose.includes('共整理 4 家高分备选'), 'GUI 失败绝不能丢失 Hermes 正文');
  assert.ok(failedState.statusText.includes('502'), `预期错误状态含 502，实得：${failedState.statusText}`);
  assert.equal(failedState.retryVisible, true);
  assert.equal(hermes.requests.length, 1);
  assert.equal(gui.requests.length, 1);
  await shot(page, 'm3-retry-bar-desktop.png');

  // 刷新整个页面：待重试的 ui-brief 应从服务端持久恢复
  await page.reload();
  await page.waitForSelector('.surface .surface-retry-btn', { timeout: 8000 });

  // 点击「重新生成工作台」：不重跑 Hermes，仅调用 GUI Agent 完成实时装配
  await page.click('.surface-retry-btn');
  await page.waitForFunction(() => {
    const s = document.querySelector('.surface.is-expanded');
    return !!s && !s.classList.contains('is-building')
      && s.querySelectorAll('.s-table tbody tr').length === 4
      && s.querySelector('.surface-retry-bar')?.hidden === true;
  }, null, { timeout: 8000 });

  assert.equal(hermes.requests.length, 1, '重试工作台绝不能重跑 Hermes');
  assert.equal(gui.requests.length, 2, '重试工作台应只再调用一次 GUI Synthesizer');

  // 验证重试后工作台 Reactive DAG 完全正常（拖动滑块到 450 → 0 网络请求，匹配数 4 → 2）
  let apiCalls = 0;
  page.on('request', (r) => { if (r.url().includes('/api/')) apiCalls += 1; });
  await page.evaluate(() => {
    const slider = document.querySelector('.surface.is-expanded input[type="range"]');
    slider.value = '450';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const afterSlide = await page.evaluate(() => ({
    count: document.querySelectorAll('.surface.is-expanded .s-metric-val')[0]?.textContent || '',
    avg: document.querySelectorAll('.surface.is-expanded .s-metric-val')[1]?.textContent || '',
    rows: document.querySelectorAll('.surface.is-expanded .s-table tbody tr').length,
  }));
  assert.equal(afterSlide.count, '2');
  assert.equal(afterSlide.avg, '370');
  assert.equal(afterSlide.rows, 2);
  assert.equal(apiCalls, 0);
  await shot(page, 'm3-retried-live-desktop.png');
  await context.close();
});
