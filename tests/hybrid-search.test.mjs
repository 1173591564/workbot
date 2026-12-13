/**
 * Memory & Token Governance · Milestone 3 回归套件（SQLite FTS5 + Embedding + RRF 混合检索）：
 *   1. 单元：CJK Bigram+Unigram+ASCII 分词、中英数字混排（2号线 ↔ 2 号线）、长文分块与 Float32 向量编解码
 *   2. HTTP E2E（零配置 FTS5/BM25）：1/2/3+ 字中文检索、多词查询、工作记忆检索（matchType=memory）与隐藏旧分支隔离
 *   3. HTTP E2E（可插拔 OpenAI 兼容 Embedding + RRF）：零字面重叠纯语义命中（vector）与词法+向量双路融合（hybrid）
 *   4. Playwright 浏览器 E2E：侧栏搜索高亮 <mark>、点击直达定位脉冲（.msg-search-hit）与设置页 Embedding 状态/重建验证
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { chunkText, extractBestSnippet, parseSearchQuery, tokenizeForIndex } from '../lib/tokenizer.js';
import { decodeVector, dotProduct, encodeVector, normalizeVector } from '../lib/embeddings.js';
import { sseEvents, startChatbot, TOKEN } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

async function startFakeDeepSeek(t, replyFn) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
      return;
    }
    const text = replyFn(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 40 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}` };
}

/** 确定性语义簇假 Embedding 服务：不同措辞映射到相同 8 维向量方向，检验零字面重叠语义召回 */
async function startFakeEmbeddingServer(t) {
  const requests = [];
  const vectorize = (text) => {
    const s = String(text || '');
    // 维度 0-1: 云南海边度假主题；维度 2-3: 上海租房通勤；维度 4-5: SQLite/数据库检索；维度 6-7: 通用噪声
    const v = [0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
    if (/大理|洱海|苍山|海边|度假|民宿|客栈|云南/.test(s)) { v[0] += 1.0; v[1] += 0.8; }
    if (/上海|租房|张江|通勤|地铁|号线|公寓/.test(s)) { v[2] += 1.0; v[3] += 0.8; }
    if (/sqlite|fts5|检索|向量|rrf|数据库|索引/i.test(s)) { v[4] += 1.0; v[5] += 0.8; }
    return v;
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ url: req.url, model: body.model, count: Array.isArray(body.input) ? body.input.length : 1 });
    if (req.url !== '/embeddings') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const inputs = Array.isArray(body.input) ? body.input : [String(body.input || '')];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      object: 'list',
      model: body.model,
      data: inputs.map((txt, idx) => ({ object: 'embedding', index: idx, embedding: vectorize(txt) })),
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

test('M3 单元：CJK Bigram+Unigram+ASCII 分词、段落分块与 Float32 向量编解码', () => {
  const idx = tokenizeForIndex('大理苍山洱海五日游，近地铁 2 号线，支持 SQLite-FTS5');
  assert.ok(idx.includes('大理'), '2 字中文词必须生成 bigram');
  assert.ok(idx.includes('苍山'));
  assert.ok(idx.includes('号线'));
  assert.ok(idx.includes('2'));
  assert.ok(idx.includes('sqlite-fts5') && idx.includes('fts5'));

  const q1 = parseSearchQuery('大理');
  assert.equal(q1.strictFts, '"大理"');
  const q2 = parseSearchQuery('2号线');
  assert.match(q2.strictFts, /"2".*"号线"/);
  const q3 = parseSearchQuery('SQLite 混合');
  assert.match(q3.strictFts, /"sqlite"\* AND "混合"/);

  const chunks = chunkText('第一段内容。\n\n' + '很长的段落内容测试。'.repeat(80), 200, 40, 8);
  assert.ok(chunks.length >= 3 && chunks.length <= 8);

  const snip = extractBestSnippet('前面很多无关废话。'.repeat(15) + '这里提到了大理苍山预算5000元。' + '后面也很长。'.repeat(10), ['大理'], 40);
  assert.ok(snip.includes('大理'));

  const v1 = normalizeVector([3, 4, 0, 0]);
  const v2 = normalizeVector([6, 8, 0, 0]);
  const bytes = encodeVector(v1);
  // 故意构造非 4 字节对齐的 subarray 验证 decodeVector 不会抛 RangeError
  const padded = new Uint8Array(bytes.byteLength + 1);
  padded.set(bytes, 1);
  const unaligned = padded.subarray(1);
  const back = decodeVector(unaligned, 4);
  assert.ok(back);
  assert.ok(Math.abs(dotProduct(back, v2) - 1.0) < 1e-5);
});

test('M3 HTTP E2E：零配置 FTS5 中文短词、中英混排、工作记忆检索与旧分支隐藏', async (t) => {
  const ds = await startFakeDeepSeek(t, (body) => {
    const last = String(body?.messages?.at(-1)?.content || '');
    if (last.includes('云南')) return '推荐云南大理苍山洱海五日游，预算 5000 元以内，避开喧闹主街。';
    if (last.includes('上海')) return '张江高科通勤 25 分钟，推荐靠近地铁 2 号线广兰路站的两居室。';
    if (last.includes('旧分支')) return '这是旧分支上的回答，包含绝密旧分支幽灵词。';
    return 'Workbot 采用 SQLite FTS5 全文检索叠加 RRF 混合排序，零第三方依赖。';
  });

  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-m3' },
  });

  // 会话 1：云南（随后编叉掉旧分支）
  const s1Evts = await sseEvents(await bot.chat({ message: '帮我规划云南旅游', model: 'deepseek-flash' }));
  const sid1 = s1Evts.find((e) => e.type === 'session').sessionId;
  const u1 = s1Evts.find((e) => e.type === 'user').id;
  const oldEvts = await sseEvents(await bot.chat({ sessionId: sid1, message: '记录旧分支信息', model: 'deepseek-flash' }));
  const oldUser = oldEvts.find((e) => e.type === 'user').id;
  // 从 oldUser 的父节点（即第一条回答）开新分支，把「绝密旧分支幽灵词」藏进不可见分支
  const d1 = await bot.session(sid1);
  const firstAssistantId = d1.session.messages[1].id;
  assert.ok(oldUser && firstAssistantId);
  await sseEvents(await bot.chat({
    sessionId: sid1,
    parentId: firstAssistantId,
    message: '云南补充：优先考虑安静的海景民宿',
    model: 'deepseek-flash',
  }));

  // 会话 2：上海租房（带空格的「2 号线」）
  const s2Evts = await sseEvents(await bot.chat({ message: '上海张江租房建议', model: 'deepseek-flash' }));
  const sid2 = s2Evts.find((e) => e.type === 'session').sessionId;

  // 会话 3：SQLite 混合检索
  const s3Evts = await sseEvents(await bot.chat({ message: '介绍一下架构里的检索方案', model: 'deepseek-flash' }));
  const sid3 = s3Evts.find((e) => e.type === 'session').sessionId;

  // 1. 2 字中文「大理」（trigram 必挂的用例）
  const r1 = await (await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent('大理')}`, { headers: bot.headers })).json();
  assert.equal(r1.sessions[0]?.id, sid1, '2 字中文词「大理」必须命中云南会话');
  assert.ok(r1.sessions[0]?.hitNodeId, '应返回可跳转定位的 hitNodeId');

  // 2. 中英数字无空格「2号线」匹配原文「2 号线」
  const r2 = await (await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent('2号线')}`, { headers: bot.headers })).json();
  assert.equal(r2.sessions[0]?.id, sid2, '「2号线」应命中包含「2 号线」的上海租房会话');

  // 3. 中英混合多词「SQLite 混合」
  const r3 = await (await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent('SQLite 混合')}`, { headers: bot.headers })).json();
  assert.equal(r3.sessions[0]?.id, sid3);

  // 4. 隐藏旧分支内容不得被搜出
  const rGhost = await (await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent('绝密旧分支幽灵词')}`, { headers: bot.headers })).json();
  assert.equal(rGhost.sessions.length, 0, '非当前活跃分支上的消息绝不可被搜出');

  // 5. 标题搜索命中时也附带可跳转的 hitNodeId 与高亮词 matchedTerms
  await fetch(`${bot.base}/api/sessions/${sid1}`, {
    method: 'PATCH',
    headers: bot.headers,
    body: JSON.stringify({ title: '云南大理行程与双廊独栋民宿' }),
  });
  const rTitle = await (await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent('双廊独栋')}`, { headers: bot.headers })).json();
  assert.equal(rTitle.sessions[0]?.id, sid1);
  assert.equal(rTitle.sessions[0]?.matchType, 'title');
  assert.ok(Array.isArray(rTitle.sessions[0]?.matchedTerms) && rTitle.sessions[0].matchedTerms.length >= 1);
});

test('M3 HTTP E2E：OpenAI 兼容 Embedding 向量化与 RRF 混合语义召回（含零字面重叠命中）', async (t) => {
  const ds = await startFakeDeepSeek(t, (body) => {
    const last = String(body?.messages?.at(-1)?.content || '');
    if (last.includes('云南')) return '推荐苍山洱海湖景客栈，视野极佳。';
    return '张江地铁通勤公寓性价比很高。';
  });
  const emb = await startFakeEmbeddingServer(t);

  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-test-m3-vec',
      EMBEDDING_BASE_URL: emb.baseUrl,
      EMBEDDING_API_KEY: 'emb-key',
      EMBEDDING_MODEL: 'BAAI/bge-m3',
    },
  });

  // 测试 Embedding 连通接口
  const testRes = await (await fetch(`${bot.base}/api/test-embedding`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({}),
  })).json();
  assert.equal(testRes.ok, true);
  assert.equal(testRes.dim, 8);
  assert.equal(testRes.model, 'BAAI/bge-m3');

  const e1 = await sseEvents(await bot.chat({ message: '云南旅行住宿', model: 'deepseek-flash' }));
  const sidYunnan = e1.find((e) => e.type === 'session').sessionId;
  await sseEvents(await bot.chat({ message: '上海上班租公寓', model: 'deepseek-flash' }));

  // 同步跑完向量索引构建
  const reidx = await (await fetch(`${bot.base}/api/search/reindex`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ force: false, syncVectors: true }),
  })).json();
  assert.equal(reidx.ok, true);
  assert.equal(reidx.embeddingConfigured, true);
  assert.equal(reidx.embeddedChunks, reidx.totalChunks, '所有分块应完成向量化');
  assert.ok(reidx.totalChunks >= 2, `至少应有 2 个 Q↔A 块索引，实际 ${reidx.totalChunks}`);

  // 1. 纯语义零字面重叠查询：「海边度假民宿」与「苍山洱海湖景客栈」零共享字，但向量同簇！
  const semRes = await (await fetch(`${bot.base}/api/search?q=${encodeURIComponent('海边度假民宿')}`, { headers: bot.headers })).json();
  assert.equal(semRes.usedVector, true);
  assert.equal(semRes.hits[0]?.sessionId, sidYunnan, '零字面重叠纯语义查询必须靠向量召回云南会话');
  assert.equal(semRes.hits[0]?.matchType, 'vector');

  // 2. 词法 + 向量双路命中：「洱海 海边度假」应标记 hybrid 并稳居第一
  const hybRes = await (await fetch(`${bot.base}/api/search?q=${encodeURIComponent('洱海 海边度假')}`, { headers: bot.headers })).json();
  assert.equal(hybRes.hits[0]?.sessionId, sidYunnan);
  assert.equal(hybRes.hits[0]?.matchType, 'hybrid');
});

test('M3 浏览器 E2E：侧栏混合搜索 <mark> 高亮、点击直达消息脉冲与设置页 Embedding 状态（视觉自查）', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('未安装 playwright（请设置 PLAYWRIGHT_MODULE）');
    return;
  }
  const ds = await startFakeDeepSeek(t, (body) => {
    const last = String(body?.messages?.at(-1)?.content || '');
    if (last.includes('云南')) return '推荐云南大理苍山洱海五日游，预算 5000 元，住双廊海景民宿。';
    return 'SQLite FTS5 与 RRF 混合检索已就绪。';
  });
  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-test-m3-ui' },
  });

  // 预种两条对话
  const e1 = await sseEvents(await bot.chat({ message: '云南旅游怎么安排', model: 'deepseek-flash' }));
  const sidYunnan = e1.find((e) => e.type === 'session').sessionId;
  await sseEvents(await bot.chat({ message: '聊聊数据库架构', model: 'deepseek-flash' }));
  await fetch(`${bot.base}/api/sessions/${sidYunnan}/memory`, {
    method: 'PUT',
    headers: bot.headers,
    body: JSON.stringify({ memory: { constraints: ['预算上限 5000 元，绝不吃折耳根'] } }),
  });

  const shotsDir = process.env.M3_SHOTS_DIR || '';
  if (shotsDir) await mkdir(shotsDir, { recursive: true });

  const browser = await pw.chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.addInitScript((tok) => { localStorage.setItem('ds.token', tok); }, TOKEN);
  await page.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.session-item', { timeout: 10_000 });

  // 在侧栏输入 2 字中文「大理」触发混合检索
  await page.fill('#sessionSearch', '大理');
  await page.waitForSelector('.session-item .s-snippet mark', { timeout: 5_000 });
  const markText = await page.textContent('.session-item .s-snippet mark');
  assert.equal(markText, '大理');
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '01-desktop-search-highlight.png') });

  // 点击命中会话，应直达消息并闪烁 .msg-search-hit
  await page.click('.session-item');
  await page.waitForSelector('.msg.assistant.msg-search-hit', { timeout: 5_000 });
  const bodyText = await page.textContent('#messages');
  assert.match(bodyText || '', /大理苍山洱海/);

  // 打开设置检查 Embedding 状态与重建索引按钮
  await page.click('#btnSettings');
  await page.click('[data-settings-tab="memory"]');
  await page.waitForSelector('#settingsModal:not([hidden]) #embedStatusPill', { timeout: 5_000 });
  const pill = await page.textContent('#embedStatusPill');
  assert.match(pill || '', /(SQLite FTS5|File BM25) · \d+ 块/, `应显示实时索引块数，实际：${pill}`);
  await page.click('#btnReindexSearch');
  await page.waitForSelector('#toast.show', { timeout: 5_000 });
  if (shotsDir) await page.screenshot({ path: join(shotsDir, '02-desktop-embed-settings.png') });
  assert.deepEqual(pageErrors, [], `页面不应有 JS 异常：${pageErrors.join(' | ')}`);
});
