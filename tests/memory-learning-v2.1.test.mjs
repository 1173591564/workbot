/**
 * Workbot v2.1 Full-Stack Integration & Playwright UI E2E:
 *   1. ORM v9 `memoryFeedback` table + `/api/memory/feedback` + `/api/memory/learner` (`/train`, `/reset`)
 *   2. Tool-Rescue FN Probe (`memory_search` tool call -> `recall_rescue` SSE -> persisted in `GET /api/sessions/:id`)
 *   3. Playwright Desktop (1280x800 light & dark) & Mobile (360x780) E2E:
 *        - Refined Ink & Paper `.recall-card` inspector: expand, inline full-block preview, 👍/👎, sliding「标为已过时」& undo
 *        - Full page reload persistence of recalled cards & feedback ratings
 *        - Settings modal Qwen3-VL multimodal presets + Memory Learner Studio (3-stage stepper, 4 KPIs, 2x2 confusion matrix)
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { sseEvents, startChatbot, TOKEN } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

async function startFakeDeepSeekWithMemoryRescue(t) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ url: req.url, body });

    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
      return;
    }

    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const last = msgs[msgs.length - 1];
    const lastText = String(last?.content || '');

    // If user asks the rescue probe query and no tool result yet, invoke `memory_search` to pull an un-injected block!
    const hasToolRole = msgs.some((m) => m.role === 'tool');
    if (lastText.includes('触发工具补捞') && !hasToolRole && Array.isArray(body?.tools) && body.tools.length) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_rescue_1',
              type: 'function',
              function: { name: 'memory_search', arguments: JSON.stringify({ query: 'PostgreSQL 连接池' }) },
            }],
          },
        }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
      })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }

    let reply = '好的，已记录。';
    if (hasToolRole) {
      reply = '我通过记忆搜索补捞到了之前关于 PostgreSQL 连接池上限 20 的配置记录。';
    } else if (lastText.includes('Nginx')) {
      reply = '已参考你的历史记录：proxy_read_timeout 设为 120s，并关闭 proxy_buffering。';
    } else if (lastText.includes('PostgreSQL')) {
      reply = '已记下 PostgreSQL 连接池上限配置为 20，空闲回收 30 秒。';
    } else if (lastText.includes('Redis')) {
      reply = '已记下 Redis 缓存过期策略为 allkeys-lru，最大内存 512MB。';
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 300, completion_tokens: 60 },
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

test('v2.1 HTTP 闭环：曝光落库 → 👍/👎/已过时/撤销 → 工具补捞 FN 探针 → 重开会话还原 → Learner 面板接口', async (t) => {
  const ds = await startFakeDeepSeekWithMemoryRescue(t);
  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-v21' },
  });

  // 1. Seed two historical sessions
  const s1Evts = await sseEvents(await bot.chat({
    message: 'Nginx SSE 502 排查：proxy_read_timeout 改成 120s，关闭 proxy_buffering',
    model: 'deepseek-flash',
  }));
  const sid1 = s1Evts.find((e) => e.type === 'session').sessionId;
  await fetch(`${bot.base}/api/sessions/${sid1}`, {
    method: 'PATCH',
    headers: bot.headers,
    body: JSON.stringify({ title: 'Nginx 502 排查笔记' }),
  });

  const s2Evts = await sseEvents(await bot.chat({
    message: 'PostgreSQL 连接池配置上限 20，空闲连接 30 秒回收',
    model: 'deepseek-flash',
  }));
  const sid2 = s2Evts.find((e) => e.type === 'session').sessionId;
  await fetch(`${bot.base}/api/sessions/${sid2}`, {
    method: 'PATCH',
    headers: bot.headers,
    body: JSON.stringify({ title: 'PostgreSQL 连接池规范' }),
  });

  // 2. Turn 1 in new session triggers auto recall of Nginx session
  const chatEvts = await sseEvents(await bot.chat({
    message: '帮我复习一下 Nginx 502 和 proxy_buffering 的配置',
    model: 'deepseek-flash',
  }));
  const sidLive = chatEvts.find((e) => e.type === 'session').sessionId;
  const recallEvt = chatEvts.find((e) => e.type === 'recall');
  const endEvt = chatEvts.find((e) => e.type === 'end');
  assert.ok(recallEvt && recallEvt.userNodeId && recallEvt.items.length >= 1, 'should emit recall SSE with userNodeId');
  const firstBlockId = recallEvt.items[0].blockId;

  // 3. Submit explicit 👍 feedback
  const fbUp = await (await fetch(`${bot.base}/api/memory/feedback`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({
      userNodeId: recallEvt.userNodeId,
      sessionId: sidLive,
      blockId: firstBlockId,
      label: 1,
    }),
  })).json();
  assert.equal(fbUp.ok, true);
  assert.equal(fbUp.feedback.label, 1);
  assert.equal(fbUp.triggerAdded, true, 'first 👍 when trigger missed should add bounded trigger');
  assert.equal(fbUp.learner.posCount, 1);

  // 4. Reload session detail -> persisted recalls + feedback state must survive reload!
  const detail = await (await fetch(`${bot.base}/api/sessions/${sidLive}`, { headers: bot.headers })).json();
  assert.ok(detail.recalls && detail.recalls[endEvt.assistantId], 'GET /api/sessions/:id must return persisted recalls');
  const restoredItem = detail.recalls[endEvt.assistantId].items.find((x) => x.blockId === firstBlockId);
  assert.equal(restoredItem?.feedback, 1, 'persisted 👍 rating must survive session reload');

  // 5. Mark outdated -> block deactivated; Undo -> reactivated
  const fbOut = await (await fetch(`${bot.base}/api/memory/feedback`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({
      userNodeId: recallEvt.userNodeId,
      sessionId: sidLive,
      blockId: firstBlockId,
      label: -1,
      reason: 'outdated',
    }),
  })).json();
  assert.equal(fbOut.blockDeactivated, true);

  const fbUndo = await (await fetch(`${bot.base}/api/memory/feedback`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({
      userNodeId: recallEvt.userNodeId,
      sessionId: sidLive,
      blockId: firstBlockId,
      label: 0,
    }),
  })).json();
  assert.equal(fbUndo.blockReactivated, true);

  // 6. Tool-Rescue FN Probe: ask an unrelated phrasing with thinking=true so MEMORY_TOOLS fire and pull sid2!
  const rescueEvts = await sseEvents(await bot.chat({
    sessionId: sidLive,
    message: '请帮我触发工具补捞一次',
    model: 'deepseek-flash',
    thinking: true,
  }));
  const rescueEvt = rescueEvts.find((e) => e.type === 'recall_rescue');
  assert.ok(rescueEvt && rescueEvt.item?.wasMissed === true, 'MEMORY_TOOLS discovery must emit recall_rescue FN event');
  assert.equal(rescueEvt.item.sessionId, sid2);

  // 7. Learner endpoints (`/api/memory/learner`, `/train`, `/reset`)
  const st = await (await fetch(`${bot.base}/api/memory/learner`, { headers: bot.headers })).json();
  assert.equal(st.ok, true);
  assert.ok(st.toolRescueCount >= 1);
  const tr = await (await fetch(`${bot.base}/api/memory/learner/train`, { method: 'POST', headers: bot.headers, body: '{}' })).json();
  assert.equal(tr.ok, true);
  const rs = await (await fetch(`${bot.base}/api/memory/learner/reset`, { method: 'POST', headers: bot.headers, body: '{}' })).json();
  assert.equal(rs.ok, true);
  assert.equal(rs.activeModel, 'baseline');
});

test('v2.1 Playwright E2E：纸墨记忆反馈卡片（展开全文/👍/👎/滑出已过时/重载持久）+ 设置页 Qwen3-VL 预设与自学习工作台（桌面 + 360px 移动端）', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('未安装 playwright（请设置 PLAYWRIGHT_MODULE）');
    return;
  }
  const ds = await startFakeDeepSeekWithMemoryRescue(t);
  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-v21-ui' },
  });

  // Seed historical sessions so recall produces rich cards
  const s1Evts = await sseEvents(await bot.chat({
    message: 'Nginx SSE 502 排查：proxy_read_timeout 改成 120s，关闭 proxy_buffering',
    model: 'deepseek-flash',
  }));
  const sid1 = s1Evts.find((e) => e.type === 'session').sessionId;
  await fetch(`${bot.base}/api/sessions/${sid1}`, {
    method: 'PATCH',
    headers: bot.headers,
    body: JSON.stringify({ title: 'Nginx 502 排查实战' }),
  });

  const s2Evts = await sseEvents(await bot.chat({
    message: 'Redis 缓存策略：Nginx 网关后面接 Redis allkeys-lru，最大内存 512MB',
    model: 'deepseek-flash',
  }));
  const sid2 = s2Evts.find((e) => e.type === 'session').sessionId;
  await fetch(`${bot.base}/api/sessions/${sid2}`, {
    method: 'PATCH',
    headers: bot.headers,
    body: JSON.stringify({ title: 'Redis 缓存与网关调优' }),
  });

  const shotsDir = process.env.V21_SHOTS_DIR || '';
  if (shotsDir) await mkdir(shotsDir, { recursive: true });

  const browser = await pw.chromium.launch();
  t.after(() => browser.close());

  // Desktop Light + Dark E2E
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.addInitScript((tok) => {
    localStorage.setItem('ds.token', tok);
    localStorage.setItem('ds.theme', JSON.stringify('light'));
  }, TOKEN);
  await page.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#input', { timeout: 10_000 });

  await page.fill('#input', '排查 Nginx 502 和 proxy_buffering 的超时配置');
  await page.click('#btnSend');

  await page.waitForSelector('.recall-box .recall-head', { timeout: 10_000 });
  await page.click('.recall-box .recall-head');
  await page.waitForSelector('.recall-box.open .recall-card', { timeout: 5_000 });

  // 1. Expand inline full Q/A preview
  await page.click('.recall-card .rc-expand-btn');
  await page.waitForSelector('.recall-card .rc-preview:not([hidden]) .rc-qa-row', { timeout: 5_000 });

  // 2. Click 👍 (有用) on first card -> header tally updates to 👍 1
  await page.click('.recall-card:first-child .rc-fb-btn.is-up');
  await page.waitForSelector('.recall-card:first-child.is-rated-up', { timeout: 5_000 });
  const tallyUp = await page.textContent('.recall-box .recall-tally');
  assert.match(tallyUp || '', /👍 1/);

  // Click 👎 (无用) on second card (if present) or test slide-in outdated flow
  const cardCount = await page.locator('.recall-card').count();
  if (cardCount >= 2) {
    await page.click('.recall-card:nth-child(2) .rc-fb-btn.is-down');
    await page.waitForSelector('.recall-card:nth-child(2) .rc-outdated-btn.is-visible', { timeout: 5_000 });
  }
  await page.waitForTimeout(260);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-desktop-light-recall-cards.png') });

  // 3. Reload page -> verify persisted 👍 rating & card restored!
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.recall-box .recall-head', { timeout: 10_000 });
  const tallyAfterReload = await page.textContent('.recall-box .recall-tally');
  assert.match(tallyAfterReload || '', /👍 1/, '👍 rating tally must survive full page reload');

  // Expand and test 👎 -> 标为已过时 -> 撤销过时 flow
  await page.click('.recall-box .recall-head');
  await page.waitForSelector('.recall-box.open .recall-card', { timeout: 5_000 });
  await page.click('.recall-card:first-child .rc-fb-btn.is-down');
  await page.waitForSelector('.recall-card:first-child .rc-outdated-btn.is-visible', { timeout: 5_000 });
  await page.click('.recall-card:first-child .rc-outdated-btn');
  await page.waitForSelector('.recall-card:first-child.is-outdated', { timeout: 5_000 });
  await page.click('.recall-card:first-child .rc-undo-outdated');
  await page.waitForFunction(() => !document.querySelector('.recall-card:first-child')?.classList.contains('is-outdated'), { timeout: 5_000 });

  // 4. Open Settings -> verify Qwen3-VL presets (memory tab) & Memory Learner Studio (learner tab)
  await page.click('#btnSettings');
  await page.click('[data-settings-tab="memory"]');
  await page.waitForSelector('[data-preset="sf-qwen3-vl"]', { state: 'visible', timeout: 5_000 });
  await page.click('[data-preset="sf-qwen3-vl"]');
  assert.equal(await page.inputValue('#embedModelInput'), 'Qwen/Qwen3-VL-Embedding-8B');
  assert.equal(await page.inputValue('#rerankModelInput'), 'Qwen/Qwen3-VL-Reranker-8B');
  assert.equal(await page.inputValue('#embedDimSelect'), '1024');
  await page.click('[data-settings-tab="learner"]');
  await page.waitForSelector('#learnerStudioBox .learner-stepper', { state: 'visible', timeout: 5_000 });
  await page.locator('#learnerStudioBox').scrollIntoViewIfNeeded();
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-desktop-light-learner-studio.png') });

  // Dark theme visual check
  await page.click('#btnCloseSettings');
  await page.click('#btnTheme');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', { timeout: 3_000 });
  await page.waitForTimeout(240);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '03-desktop-dark-recall-cards.png') });
  const liveSid = await page.evaluate(() => JSON.parse(localStorage.getItem('ds.sessionId') || 'null'));
  await ctx.close();

  // Mobile 360x780 visual check (no horizontal overflow!)
  const mCtx = await browser.newContext({ viewport: { width: 360, height: 780 } });
  const mPage = await mCtx.newPage();
  mPage.on('pageerror', (e) => pageErrors.push(String(e)));
  await mPage.addInitScript(({ tok, sid }) => {
    localStorage.setItem('ds.token', tok);
    localStorage.setItem('ds.theme', JSON.stringify('light'));
    if (sid) localStorage.setItem('ds.sessionId', JSON.stringify(sid));
  }, { tok: TOKEN, sid: liveSid });
  await mPage.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await mPage.waitForSelector('.recall-box .recall-head', { timeout: 10_000 });
  await mPage.click('.recall-box .recall-head');
  await mPage.waitForSelector('.recall-box.open .recall-card', { timeout: 5_000 });
  await mPage.waitForTimeout(240);
  const overflow = await mPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow, false, '360px mobile view with expanded recall feedback cards must have zero horizontal overflow');
  if (shotsDir) await mPage.screenshot({ path: join(shotsDir, '04-mobile-360-recall-cards.png') });
  await mCtx.close();

  assert.deepEqual(pageErrors, [], `页面不应有 JS 异常：${pageErrors.join(' | ')}`);
});
