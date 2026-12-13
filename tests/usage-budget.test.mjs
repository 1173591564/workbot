/**
 * Memory & Token Governance · Milestone 1 回归套件：
 *   1. ORM Migration v3（usageLogs / memoryCheckpoints / searchChunks blob / nodes.usage / FTS5）在 SQLite 与 File 双引擎下幂等对齐
 *   2. Token 估算、上游 usage 规范化（含缓存命中与思考细分）、1M 窗口 + 256K 默认阈值水位计算
 *   3. HTTP 端到端：快速对话 + 深度对话 + GUI Synthesizer 全部写入 usageLogs；删会话不丢全局账单；/api/usage/stats 聚合正确
 *   4. Playwright 桌面/移动双端 E2E：底栏上下文水位条、单条消息用量标尺、Token 用量统计弹窗与自动压缩阈值设置
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openFileEngine } from '../lib/orm/file-engine.js';
import { openSqliteEngine } from '../lib/orm/sqlite-engine.js';
import { runMigrations, currentSchemaVersion } from '../lib/orm/migrations.js';
import { SCHEMA_VERSION } from '../lib/orm/schema.js';
import { estimateTokens, normalizeUsage, contextWindowForModel } from '../lib/token-budget.js';
import { estimateCostCny } from '../lib/usage.js';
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

test('M1 单元：normalizeUsage / estimateTokens / estimateCostCny / 1M 默认窗口', () => {
  assert.equal(contextWindowForModel('deepseek-flash'), 1_000_000);
  assert.equal(contextWindowForModel('deepseek-v4-pro'), 1_000_000);

  const u1 = normalizeUsage({
    prompt_tokens: 1000,
    completion_tokens: 250,
    prompt_cache_hit_tokens: 800,
    prompt_cache_miss_tokens: 200,
    completion_tokens_details: { reasoning_tokens: 90 },
  });
  assert.equal(u1.prompt_tokens, 1000);
  assert.equal(u1.completion_tokens, 250);
  assert.equal(u1.total_tokens, 1250);
  assert.equal(u1.prompt_cache_hit_tokens, 800);
  assert.equal(u1.prompt_cache_miss_tokens, 200);
  assert.equal(u1.reasoning_tokens, 90);

  const u2 = normalizeUsage({
    prompt_tokens: 500,
    completion_tokens: 100,
    prompt_tokens_details: { cached_tokens: 300 },
  });
  assert.equal(u2.prompt_cache_hit_tokens, 300);
  assert.equal(u2.prompt_cache_miss_tokens, 200);

  assert.equal(normalizeUsage({}), null);
  assert.ok(estimateTokens('大理苍山洱海五日游预算5000元') >= 8);
  assert.ok(estimateTokens('function hello() { return 42; }') >= 6);

  const cost = estimateCostCny({
    model: 'deepseek-flash',
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    cacheHitTokens: 800_000,
    cacheMissTokens: 200_000,
  });
  // 0.8*0.2 + 0.2*2.0 + 1.0*3.0 = 0.16 + 0.4 + 3.0 = 3.56
  assert.ok(Math.abs(cost - 3.56) < 0.001, `期望约 3.56，实际 ${cost}`);
});

test('M1 单元：ORM v8 迁移与 memoryIndex blob 向量列在 File / SQLite 双引擎下完全同构', () => {
  const engines = [openFileEngine];
  let sqliteMod = null;
  try { sqliteMod = require('node:sqlite'); } catch { /* Node 20 无内置 sqlite */ }
  if (sqliteMod) engines.push((dir) => openSqliteEngine(dir, sqliteMod));

  for (const open of engines) {
    const dir = join(tmpdir(), `m1-orm-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const db = open(dir);
    try {
      assert.equal(runMigrations(db), SCHEMA_VERSION);
      assert.equal(currentSchemaVersion(db), SCHEMA_VERSION);
      assert.equal(runMigrations(db), SCHEMA_VERSION);

      db.insert('sessions', { id: 's1', title: '测试', model: 'deepseek-flash', createdAt: 1, updatedAt: 1 });
      const vec = new Float32Array([0.25, -0.5, 0.75, 0.125]);
      const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
      db.insert('memoryIndex', {
        id: 'cnt:b1:0',
        blockId: 'b1',
        sessionId: 's1',
        kind: 'content',
        text: '云南大理',
        isActive: 1,
        vec: bytes,
        createdAt: 100,
      });
      const row = db.get('memoryIndex', { id: 'cnt:b1:0' });
      assert.ok(row.vec instanceof Uint8Array, `${db.kind}: blob 应还原为 Uint8Array`);
      const back = new Float32Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength / 4);
      assert.deepEqual([...back], [0.25, -0.5, 0.75, 0.125]);

      if (db.kind === 'sqlite' && db.queryRaw && db.runRaw) {
        db.runRaw(
          'INSERT INTO memory_fts (index_id, block_id, session_id, kind, tokens) VALUES (?, ?, ?, ?, ?)',
          'cnt:b1:0',
          'b1',
          's1',
          'content',
          '云南 大理',
        );
        const hits = db.queryRaw('SELECT index_id FROM memory_fts WHERE memory_fts MATCH ?', '"大理"');
        assert.equal(hits.length, 1);
        assert.equal(hits[0].index_id, 'cnt:b1:0');
      }
    } finally {
      db.close();
    }
  }
});

test('M1 HTTP E2E：全通道（fast + deep + gui）记录 usageLogs，删会话不丢账单，支持 autoCompact 配置', async (t) => {
  const ds = await startFakeDeepSeek(t, async (body, _idx, res) => {
    const isGui = Array.isArray(body?.messages) && String(body.messages[0]?.content || '').includes('NDJSON');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (isGui) {
      assert.equal(body.stream_options?.include_usage, true, 'GUI Synthesizer 必须传 stream_options.include_usage');
      const lines = [
        JSON.stringify({ op: 'meta', title: '预算面板' }),
        JSON.stringify({ op: 'component', value: { id: 'root', type: 'Column', children: ['t1'] } }),
        JSON.stringify({ op: 'component', value: { id: 't1', type: 'Text', text: '面板就绪' } }),
        JSON.stringify({ op: 'done' }),
      ];
      for (const l of lines) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${l}\n` } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 400, completion_tokens: 180, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 300 },
      })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好！这是第一轮回答。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 300,
        total_tokens: 1500,
        prompt_cache_hit_tokens: 900,
        prompt_cache_miss_tokens: 300,
      },
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  const hermes = await startFakeHermes(t, async (_body, _idx, res) => {
    const reply = '已完成调研。\n\n```ui-brief\n{"title":"预算面板","goal":"展示结果","data":{"total":500}}\n```';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2400, completion_tokens: 600, prompt_cache_hit_tokens: 1200, prompt_cache_miss_tokens: 1200 },
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-test-m1',
      GUI_AGENT_BASE_URL: ds.baseUrl,
      GUI_AGENT_API_KEY: 'sk-test-m1',
    },
  });

  // 1. 验证默认配置（1M 窗口，256K 自动压缩阈值）与修改持久化
  const cfg0 = await (await fetch(`${bot.base}/api/config`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(cfg0.autoCompact, true);
  assert.equal(cfg0.autoCompactThreshold, 256_000);

  const cfg1 = await (await fetch(`${bot.base}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ autoCompactThreshold: 128_000 }),
  })).json();
  assert.equal(cfg1.autoCompact, true);
  assert.equal(cfg1.autoCompactThreshold, 128_000);

  // 2. 快速对话：返回 usage + contextBudget 并写入 usageLogs
  const fastRes = await fetch(`${bot.base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ message: '测试快速模式用量统计', model: 'deepseek-flash' }),
  });
  const fastEvts = await sseEvents(fastRes);
  const fastSid = fastEvts.find((e) => e.type === 'session')?.sessionId;
  const fastEnd = fastEvts.find((e) => e.type === 'end');
  assert.equal(fastEnd?.usage?.prompt_tokens, 1200);
  assert.equal(fastEnd?.usage?.prompt_cache_hit_tokens, 900);
  assert.equal(fastEnd?.contextBudget?.usedTokens, 1500);
  assert.equal(fastEnd?.contextBudget?.contextWindow, 1_000_000);
  assert.equal(fastEnd?.contextBudget?.thresholdTokens, 128_000);

  // 3. 深度对话 + GUI Synthesizer：同时计入 deep 与 gui 两个 source
  const deepRes = await fetch(`${bot.base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ message: '帮我调研并出预算工作台', model: 'deepseek-flash', deep: true }),
  });
  const deepEvts = await sseEvents(deepRes);
  const deepSid = deepEvts.find((e) => e.type === 'session')?.sessionId;
  assert.ok(deepEvts.some((e) => e.type === 'surface_end' && e.ok === true));

  // 4. 查询 /api/usage/stats 验证总量、缓存命中率、按 source 拆解
  const stats = await (await fetch(`${bot.base}/api/usage/stats?range=7d&sessionId=${fastSid}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  })).json();
  assert.equal(stats.totals.calls, 3);
  assert.equal(stats.totals.promptTokens, 1200 + 2400 + 400);
  assert.equal(stats.totals.completionTokens, 300 + 600 + 180);
  assert.equal(stats.totals.cacheHitTokens, 900 + 1200 + 100);
  const sources = new Set(stats.bySource.map((x) => x.source));
  assert.ok(sources.has('fast') && sources.has('deep') && sources.has('gui'), `应包含 fast/deep/gui，实际 ${[...sources]}`);
  assert.equal(stats.sessionSummary.totalTokens, 1500);

  // 5. 删除 fastSid 后，全局账单依然保留这 1500 tokens，且标记 alive: false
  const delRes = await fetch(`${bot.base}/api/sessions/${fastSid}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(delRes.status, 200);
  const statsAfter = await (await fetch(`${bot.base}/api/usage/stats?range=all`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  })).json();
  assert.equal(statsAfter.totals.calls, 3, '删除会话不应清空全局用量账单');
  const deletedRow = statsAfter.topSessions.find((s) => s.sessionId === fastSid);
  assert.equal(deletedRow?.alive, false);
  const aliveRow = statsAfter.topSessions.find((s) => s.sessionId === deepSid);
  assert.equal(aliveRow?.alive, true);
});

test('M1 浏览器 E2E：底栏上下文水位条、气泡用量标尺、用量弹窗与自动压缩设置（桌面+手机视觉自查）', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('未安装 playwright（请设置 PLAYWRIGHT_MODULE）');
    return;
  }

  const ds = await startFakeDeepSeek(t, async (_body, _idx, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '已为你整理好完整的上下文预算与缓存命中分析。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 18_400,
        completion_tokens: 1_200,
        total_tokens: 19_600,
        prompt_cache_hit_tokens: 14_200,
        prompt_cache_miss_tokens: 4_200,
      },
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-m1-ui' },
  });

  const shotsDir = process.env.M1_SHOTS_DIR || '';
  if (shotsDir) await mkdir(shotsDir, { recursive: true });

  const browser = await pw.chromium.launch();
  t.after(() => browser.close());

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.addInitScript((tok) => { localStorage.setItem('ds.token', tok); }, TOKEN);
  await page.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.welcome', { timeout: 10_000 });

  // 发送一轮对话
  await page.fill('#input', '分析一下本轮上下文与缓存命中率');
  await page.click('#btnSend');
  await page.waitForSelector('.msg.assistant .msg-usage-pill', { state: 'attached', timeout: 10_000 });
  assert.deepEqual(pageErrors, [], `页面不应有未捕获 JS 异常：${pageErrors.join(' | ')}`);
  await page.hover('.msg.assistant');

  const meterText = await page.textContent('#btnContextMeter .ctx-meter-label');
  assert.match(meterText || '', /19\.6k \/ 1M/, `底栏水位条应显示 19.6k / 1M，实际：${meterText}`);
  const pillText = await page.textContent('.msg.assistant .msg-usage-pill');
  assert.match(pillText || '', /缓存 77%/, `气泡用量应展示缓存命中率，实际：${pillText}`);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-desktop-meter.png') });

  // 点击底栏水位条打开用量弹窗
  await page.click('#btnContextMeter');
  await page.waitForSelector('#usageModal:not([hidden]) .usage-kpi-val', { timeout: 5_000 });
  const kpiVals = await page.locator('#usageModal .usage-kpi-val').allTextContents();
  assert.ok(kpiVals.some((v) => v.includes('19.6k')), `KPI 应包含 19.6k，实际：${kpiVals}`);
  assert.ok(kpiVals.some((v) => v.includes('77%')), `KPI 应包含 77% 缓存命中，实际：${kpiVals}`);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-desktop-usage-modal.png') });
  await page.click('#btnCloseUsage');

  // 检查设置页的自动压缩阈值下拉框
  await page.click('#btnSettings');
  await page.click('[data-settings-tab="memory"]');
  await page.waitForSelector('#settingsModal:not([hidden]) #autoCompactSelect');
  assert.equal(await page.inputValue('#autoCompactSelect'), '256000');
  await page.selectOption('#autoCompactSelect', '512000');
  await page.click('#btnSaveSettings');
  await page.waitForSelector('#settingsModal', { state: 'hidden' });

  // 手机视口检查用量弹窗自适应
  const mCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const mPage = await mCtx.newPage();
  await mPage.addInitScript((tok) => { localStorage.setItem('ds.token', tok); }, TOKEN);
  await mPage.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await mPage.waitForSelector('.welcome', { timeout: 10_000 });
  await mPage.click('#btnMenu');
  await mPage.click('#btnUsage');
  await mPage.waitForSelector('#usageModal:not([hidden]) .usage-kpi-val', { timeout: 5_000 });
  const overflow = await mPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow, false, '手机端用量弹窗不得横向溢出');
  if (shotsDir) await mPage.screenshot({ path: join(shotsDir, '03-mobile-usage-modal.png') });
  await mCtx.close();
});
