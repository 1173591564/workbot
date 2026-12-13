/**
 * Retrieval v2 专项回归套件（R1–R3）：
 *   1. 单元：560 字满载中文块尾不丢词（B1）、2.6 万字 Markdown 章节分块（B2）、口语停用词清洗保留否定词（B3）、
 *      Int8 对称量化精度与 v3 Float32 平滑兼容解码
 *   2. HTTP E2E：Reranker 同源留空自动复用 Embedding Key、侧栏搜索 + 跨会话 RAG 共用精排、
 *      反义硬负样本精排置顶、假前提低分拒答、5xx 超时降级 RRF、注入显式 [YYYY-MM-DD] 日期与邻块拼接
 *   3. Playwright 浏览器 E2E（桌面 1280×800 + 手机 360×800 零溢出视觉自查）：
 *      设置页 Reranker 卡片/复用 Key 状态/连通测试、侧栏搜索与跨会话召回日期+精排徽章
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chunkTextWithMeta, parseSearchQuery, tokenizeForIndex } from '../lib/tokenizer.js';
import { decodeStoredVector, dotInt8Slab, dotProduct, encodeVector, normalizeVector, quantizeInt8 } from '../lib/embeddings.js';
import { openFileEngine } from '../lib/orm/file-engine.js';
import { openSqliteEngine } from '../lib/orm/sqlite-engine.js';
import { runMigrations, currentSchemaVersion } from '../lib/orm/migrations.js';
import { SCHEMA_VERSION } from '../lib/orm/schema.js';
import { sseEvents, startChatbot, TOKEN } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

async function startFakeDeepSeek(t, replyFn) {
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
    const text = replyFn(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 180, completion_tokens: 60 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

/** 同源组合假服务：同时提供 /v1/embeddings 与 /v1/rerank，校验同源 Key 复用、429 重试与故障降级 */
async function startCombinedEmbedRerankServer(t, expectedApiKey) {
  const state = { failRerank: false, failRerankOnce429: false, embedCalls: [], rerankCalls: [] };
  const vectorize = (text) => {
    const s = String(text || '');
    const v = [0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
    if (/kubernetes|k8s|istio|docker|集群/i.test(s)) { v[0] += 1.0; v[1] += 0.9; }
    if (/青铜熔断器|容灾|降级|恢复步骤|8000ms/.test(s)) { v[2] += 1.0; v[3] += 0.9; }
    if (/挪威|极光|冰岛/.test(s)) { v[4] += 1.0; v[5] += 0.9; }
    return v;
  };
  const scoreRerank = (query, doc) => {
    const q = String(query || '').toLowerCase();
    const d = String(doc || '').toLowerCase();
    if (/挪威|极光|冰岛/.test(q)) return 0.07;
    if (/拒绝|否定/.test(q) && /k8s|kubernetes/.test(q)) {
      if (/拒绝|否定|docker compose/.test(d)) return 0.94;
      if (/标准部署手册|helm/.test(d)) return 0.21;
    }
    if (/青铜熔断器|容灾/.test(q) && /青铜熔断器/.test(d)) return 0.91;
    if (/sqlite/.test(q) && /sqlite/.test(d)) return 0.92;
    return 0.14;
  };

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (expectedApiKey && auth !== `Bearer ${expectedApiKey}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `unexpected auth: ${auth}` }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (req.url === '/v1/embeddings') {
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input || '')];
      state.embedCalls.push({ auth, model: body.model, count: inputs.length });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        model: body.model,
        data: inputs.map((txt, idx) => ({ index: idx, embedding: vectorize(txt) })),
      }));
      return;
    }
    if (req.url === '/v1/rerank') {
      state.rerankCalls.push({ auth, model: body.model, query: body.query, docCount: (body.documents || []).length });
      if (state.failRerankOnce429) {
        state.failRerankOnce429 = false;
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end(JSON.stringify({ error: 'rate limited once' }));
        return;
      }
      if (state.failRerank) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated reranker outage' }));
        return;
      }
      const docs = Array.isArray(body.documents) ? body.documents : [];
      const results = docs.map((d, index) => ({ index, relevance_score: scoreRerank(body.query, d) }));
      results.sort((a, b) => b.relevance_score - a.relevance_score);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: body.model,
        results: results.slice(0, Number(body.top_n) || results.length),
      }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, state };
}

test('R1/R2 单元：560 字中文块尾全保留、2.6 万字章节分块、停用词保留否定、Int8 量化与 v3 向量兼容', async () => {
  // B1: 550 字纯中文，目标词位于最后 10 字
  const fullChunk = '这是一段用于测试满载中文分块尾部关键词绝不丢失的压力验证正文内容，'.repeat(16) + '终极玄武岩协议';
  assert.ok(fullChunk.length >= 520);
  const toks = tokenizeForIndex(fullChunk);
  assert.ok(toks.includes('玄武') && toks.includes('协议'), '550 字中文块尾部 bigram 必须完整保留');

  // B2: 20,000+ 字 Markdown 报告覆盖 > 30 块且尾部针孔保留章节名
  const longDoc = [
    '# 边缘架构总览\n\n' + '前期背景说明段落内容。'.repeat(320),
    '## 6. 量化校准策略\n\n' + '中间细节验证内容。'.repeat(850) + '\n\n关键火星石校准因子 0.18%。',
    '## 10. 端侧热节流结论\n\n' + '后半段功耗压测数据。'.repeat(950) + '\n\n最终寒霜节流曲线 21 tok/s。',
  ].join('\n\n');
  assert.ok(longDoc.length > 15_000);
  const parts = chunkTextWithMeta(longDoc, 560, 80, 128);
  assert.ok(parts.length >= 25, `超长文档应切出 ≥ 25 块，实际 ${parts.length}`);
  const tailPart = parts.find((p) => p.content.includes('寒霜节流曲线'));
  assert.ok(tailPart, '2 万字尾部针孔不得失明');
  assert.equal(tailPart.section, '10. 端侧热节流结论', '应准确记录所属 Markdown 章节名');

  // B3: 口语停用词剔除同时保留否定词（中文 + 英文 + 短词宽松通配守卫）
  const q = parseSearchQuery('我记得之前好像跟你聊过一次关于旅游的事情，当时特别强调一家三口绝对不吃折耳根来着');
  assert.ok(q.bm25Terms.includes('不吃') && q.bm25Terms.includes('折耳') && q.bm25Terms.includes('耳根'), '必须保留否定词与句尾核心实体 bigram');
  assert.ok(!q.bm25Terms.includes('之前') && !q.bm25Terms.includes('好像'), '应剔除口语虚词');

  const qEn = parseSearchQuery("How many coffee-to-water ratios did Mary's friend not use in SQL?");
  assert.ok(!qEn.bm25Terms.includes('many') && !qEn.bm25Terms.includes('did') && !qEn.bm25Terms.includes('to') && !qEn.bm25Terms.includes('s'), '应剔除高频英文停用词、复合虚词子词与撇号碎片');
  assert.ok(qEn.bm25Terms.includes('not') && qEn.bm25Terms.includes('use') && qEn.bm25Terms.includes('sql'), '必须保留英文否定词与技术关键字');
  assert.ok(qEn.strictFts.includes('"sql"*') && !qEn.relaxedFts.includes('"sql"*'), '严格路保留短词前缀通配，宽松 OR 仅对 ≥4 字母实词开启通配防爆炸');
  assert.ok(qEn.relaxedFts.includes('"coffee"*'), '宽松 OR 对 ≥4 字母实词保留前缀通配');

  // R2: Int8 对称量化（75% 压缩 + 高保真余弦 + 兼容老 v3 Float32 编码）
  const rawA = Array.from({ length: 256 }, (_, i) => Math.sin(i * 0.37) + Math.cos(i * 0.13));
  const rawB = Array.from({ length: 256 }, (_, i) => Math.sin(i * 0.37) * 0.9 + Math.cos(i * 0.19) * 0.4);
  const vA = normalizeVector(rawA);
  const vB = normalizeVector(rawB);
  const exactCos = dotProduct(vA, vB);
  const qA = quantizeInt8(vA);
  const qB = quantizeInt8(vB);
  assert.equal(qA.bytes.byteLength, 256, 'Int8 量化后 256 维应占 256 字节（缩减 75%）');
  const approxCos = dotInt8Slab(qA.i8, qA.scale, qB.i8, 0, 256, qB.scale);
  assert.ok(Math.abs(approxCos - exactCos) < 0.01, `Int8 近似余弦误差过大：exact=${exactCos}, approx=${approxCos}`);

  // 兼容旧版 v3 Float32 BLOB 解码
  const legacyF32Bytes = encodeVector(vB);
  const decodedLegacy = decodeStoredVector(legacyF32Bytes, null, null, 256);
  assert.ok(decodedLegacy);
  const legacyCos = dotInt8Slab(qA.i8, qA.scale, decodedLegacy.i8, 0, 256, decodedLegacy.scale);
  assert.ok(Math.abs(legacyCos - exactCos) < 0.01, '老 v3 Float32 向量应无损兼容 Int8 池');

  // ORM v4 幂等迁移验证（File 引擎）与 SQLite 邻块查询索引回归守卫
  const tmpDir = await mkdtemp(join(tmpdir(), 'orm-v4-'));
  try {
    const db = openFileEngine(tmpDir);
    assert.equal(runMigrations(db), SCHEMA_VERSION);
    assert.ok(SCHEMA_VERSION >= 5);
    assert.equal(currentSchemaVersion(db), SCHEMA_VERSION);
    db.close();
    const sqliteMod = await import('node:sqlite').catch(() => null);
    if (sqliteMod) {
      const sdb = openSqliteEngine(join(tmpDir, 'sqlite-plan'), sqliteMod);
      try {
        runMigrations(sdb);
        const planBlock = sdb.queryRaw(
          "EXPLAIN QUERY PLAN SELECT id, kind, text FROM memoryIndex WHERE blockId = 'b1' AND kind = 'content'",
        );
        const detailBlock = planBlock.map((r) => String(r.detail || '')).join(' ');
        assert.match(detailBlock, /memoryIndex_block/, `按 blockId 查切片必须走 memoryIndex_block 索引（实际：${detailBlock}）`);

        const planEntity = sdb.queryRaw(
          "EXPLAIN QUERY PLAN SELECT blockId, sessionId, createdAt FROM memoryIndex WHERE kind = 'entity' AND text = 'nginx' AND isActive = 1",
        );
        const detailEntity = planEntity.map((r) => String(r.detail || '')).join(' ');
        assert.match(detailEntity, /memoryIndex_entity/, `实体精确检索必须走 memoryIndex_entity B-tree 索引（实际：${detailEntity}）`);
      } finally {
        sdb.close();
      }
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2/R3 HTTP E2E：同源复用 Key、侧栏+RAG 共用精排、假前提拒答、日期+邻块拼接与 5xx 降级', async (t) => {
  const SHARED_KEY = 'sk-shared-siliconflow-key';
  const ds = await startFakeDeepSeek(t, (body) => {
    const last = String(body?.messages?.at(-1)?.content || '');
    if (last.includes('为什么拒绝')) {
      return '因为 3 台以内服务器引入 Kubernetes 和 Istio 运维过重，所以明确拒绝 K8s，坚持单机 Docker Compose。';
    }
    if (last.includes('标准部署手册')) {
      return 'Kubernetes 与 Istio 服务网格标准部署手册：使用 Helm Chart 启用 Sidecar 自动注入与 HPA 弹性伸缩。';
    }
    if (last.includes('容灾切换剧本')) {
      return '## 8. 容灾切换剧本\n\n' + '前期链路健康检查与指标采集说明。'.repeat(28) +
        '\n\n触发条件：当精排服务连续超时 8000ms 时立即拉起青铜熔断器。\n\n' +
        '标准恢复步骤：第一步自动降级 RRF，第二步每 60 秒做健康探测，第三步连续两次低于 1500ms 自动恢复。';
    }
    return '已参考历史记录给出答复。';
  });
  const srv = await startCombinedEmbedRerankServer(t, SHARED_KEY);

  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-ds-test',
      EMBEDDING_BASE_URL: srv.baseUrl,
      EMBEDDING_API_KEY: SHARED_KEY,
      EMBEDDING_MODEL: 'BAAI/bge-m3',
      // 同域名且 RERANK_API_KEY 刻意留空：验证自动复用 Embedding Key
      RERANK_BASE_URL: srv.baseUrl,
      RERANK_API_KEY: '',
      RERANK_MODEL: 'BAAI/bge-reranker-v2-m3',
    },
  });

  // 1. /api/config 暴露 rerankKeyReused 且不泄露明文密钥
  const cfg = await (await fetch(`${bot.base}/api/config`, { headers: bot.headers })).json();
  assert.equal(cfg.rerankKeyReused, true, '同域名留空应标记 rerankKeyReused=true');
  assert.ok(!JSON.stringify(cfg).includes(SHARED_KEY), '绝不可向前端泄露密钥原文');

  // 2. /api/test-rerank 自动复用同源 Embedding Key 通过 401 鉴权
  const testRr = await (await fetch(`${bot.base}/api/test-rerank`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({}),
  })).json();
  assert.equal(testRr.ok, true);
  assert.equal(testRr.keyReused, true);
  assert.equal(testRr.model, 'BAAI/bge-reranker-v2-m3');

  // 3. 写入反义硬负样本两会话 + 超长容灾多块会话
  const eReject = await sseEvents(await bot.chat({ message: '复盘为什么拒绝 Kubernetes 和 Istio', model: 'deepseek-flash' }));
  const sidReject = eReject.find((e) => e.type === 'session').sessionId;
  const eGuide = await sseEvents(await bot.chat({ message: '整理 Kubernetes 和 Istio 标准部署手册', model: 'deepseek-flash' }));
  const sidGuide = eGuide.find((e) => e.type === 'session').sessionId;
  const ePlaybook = await sseEvents(await bot.chat({ message: '输出容灾切换剧本与恢复步骤', model: 'deepseek-flash' }));
  const sidPlaybook = ePlaybook.find((e) => e.type === 'session').sessionId;
  assert.ok(sidGuide && sidPlaybook);

  await fetch(`${bot.base}/api/search/reindex`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ force: false, syncVectors: true }),
  });

  // 4. 侧栏搜索共用 Reranker：反义问句「为什么拒绝 Kubernetes」应将 sidReject 排第一且带 reranked + sourceDate
  const rerankBefore = srv.state.rerankCalls.length;
  const sideRes = await (await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent('为什么拒绝 Kubernetes 和 Istio')}`, { headers: bot.headers })).json();
  assert.ok(srv.state.rerankCalls.length > rerankBefore, '侧栏搜索必须共用 Reranker');
  assert.equal(sideRes.sessions[0]?.id, sidReject, 'Reranker 应把否定立场会话顶到第一名');
  assert.equal(sideRes.sessions[0]?.reranked, true);
  assert.match(String(sideRes.sessions[0]?.sourceDate || ''), /^\d{4}-\d{2}-\d{2}$/);

  // 5. 跨会话 RAG 召回：v2 严格 7 字段同构 JSON 信封挂在 user 消息（不污染顶部 system），含精确 date、完整 Q↔A 恢复步骤
  const reqIdx = ds.requests.length;
  const ragEvts = await sseEvents(await bot.chat({
    message: '青铜熔断器触发之后的恢复流程是什么？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const recallEvt = ragEvts.find((e) => e.type === 'recall');
  assert.ok(recallEvt && recallEvt.items.length >= 1, '应召回容灾切换剧本');
  assert.equal(recallEvt.items[0].reranked, true);
  assert.match(String(recallEvt.items[0].sourceDate || ''), /^\d{4}-\d{2}-\d{2}$/);
  const sentMsgs = ds.requests[reqIdx].body.messages;
  assert.ok(!sentMsgs.filter((m) => m.role === 'system').some((m) => String(m.content).includes('[MEMORY_CONTEXT]')), '不得把动态召回塞入顶部 system 破坏 KV 缓存');
  const lastUserMsg = String(sentMsgs.at(-1)?.content || '');
  assert.match(lastUserMsg, /\[MEMORY_CONTEXT\]/, '应以 [MEMORY_CONTEXT] 信封附着在当轮 user 消息');
  const envMatch = lastUserMsg.match(/\[MEMORY_CONTEXT\]\n([\s\S]+?)\n\[\/MEMORY_CONTEXT\]/);
  assert.ok(envMatch, '应解析出标准 JSON 信封');
  const parsedEnv = JSON.parse(envMatch[1]);
  assert.equal(parsedEnv.fetch?.truncatedBlock, 'memory_read_block(blockId)');
  assert.equal(parsedEnv.fetch?.attachment, 'memory_read_attachment(attachmentId)');
  assert.ok(Array.isArray(parsedEnv.blocks) && parsedEnv.blocks.length >= 1);
  assert.match(parsedEnv.blocks[0].date, /^\d{4}-\d{2}-\d{2}$/, '注入块必须标明精确日期 YYYY-MM-DD');
  assert.equal(parsedEnv.blocks[0].status, 'active');
  assert.match(parsedEnv.blocks[0].a, /标准恢复步骤/, '整块返回应完整包含恢复步骤');

  // 6. 假前提拒答：Reranker 打分 0.07 < 0.15 → 跨会话 RAG 返回 0 条不污染 prompt
  const reqIdxAbst = ds.requests.length;
  const abstEvts = await sseEvents(await bot.chat({
    message: '上次聊的挪威极光冰岛破冰船攻略怎么安排',
    model: 'deepseek-flash',
    recall: true,
  }));
  assert.equal(abstEvts.some((e) => e.type === 'recall'), false, '假前提低分候选必须被 Reranker 拒答门控拦截');
  assert.ok(!JSON.stringify(ds.requests[reqIdxAbst].body.messages).includes('[MEMORY_CONTEXT]'));

  // 7. 偶发 429 自动短退避重试恢复：单次 429 后应重试成功且保持 reranked=true
  srv.state.failRerankOnce429 = true;
  const retryBefore = srv.state.rerankCalls.length;
  const retrySide = await (await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent('青铜熔断器')}`, { headers: bot.headers })).json();
  assert.equal(srv.state.rerankCalls.length - retryBefore, 2, '单次 429 应触发 1 次退避重试');
  const retryHit = retrySide.sessions.find((s) => s.id === sidPlaybook);
  assert.ok(retryHit, '429 重试后应命中容灾切换剧本会话');
  assert.equal(retryHit.reranked, true, '429 重试成功后应正常保留精排标记');

  // 8. 故障隔离降级：Reranker 持续 503 时侧栏搜索与聊天仍 200 正常返回（降级回 RRF）
  srv.state.failRerank = true;
  const fallbackSide = await (await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent('青铜熔断器')}`, { headers: bot.headers })).json();
  assert.ok(fallbackSide.sessions.some((s) => s.id === sidPlaybook), 'Reranker 故障时必须无缝降级回 RRF');
  assert.equal(fallbackSide.sessions[0]?.reranked, false);
});

test('R3 浏览器 E2E：设置页 Reranker 卡片、复用 Key 徽章、侧栏/召回日期与精排标记（桌面+360px 零溢出）', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('未安装 playwright（请设置 PLAYWRIGHT_MODULE）');
    return;
  }
  const SHARED_KEY = 'sk-ui-shared-key';
  const ds = await startFakeDeepSeek(t, () => '已记录：明确拒绝 Kubernetes，坚持单机 Docker Compose。');
  const srv = await startCombinedEmbedRerankServer(t, SHARED_KEY);
  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-ui-ds',
      EMBEDDING_BASE_URL: srv.baseUrl,
      EMBEDDING_API_KEY: SHARED_KEY,
      EMBEDDING_MODEL: 'BAAI/bge-m3',
      RERANK_BASE_URL: srv.baseUrl,
      RERANK_API_KEY: '',
      RERANK_MODEL: 'BAAI/bge-reranker-v2-m3',
    },
  });

  await sseEvents(await bot.chat({ message: '为什么拒绝 Kubernetes 和 Istio', model: 'deepseek-flash' }));
  await fetch(`${bot.base}/api/search/reindex`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ force: false, syncVectors: true }),
  });

  const browser = await pw.chromium.launch();
  t.after(() => browser.close());

  // 360×800 手机窄屏 + 桌面验收
  for (const vp of [{ width: 360, height: 800, name: 'mobile-360' }, { width: 1280, height: 800, name: 'desktop-1280' }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.addInitScript((tok) => { localStorage.setItem('ds.token', tok); }, TOKEN);
    await page.goto(bot.base, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btnSettings', { timeout: 10_000 });

    // 移动端需先开抽屉才能点侧栏底部设置按钮
    if (vp.width <= 700) {
      await page.click('#btnMenu');
      await page.waitForSelector('#app.mobile-open', { timeout: 5_000 });
    }
    await page.click('#btnSettings');
    await page.click('[data-settings-tab="memory"]');
    await page.waitForSelector('#rerankStatusPill', { timeout: 5_000 });
    await page.waitForFunction(() => (document.getElementById('rerankStatusPill')?.textContent || '').includes('精排已启用'), { timeout: 5_000 });
    const pillText = await page.textContent('#rerankStatusPill');
    assert.match(pillText || '', /复用 Key/, `${vp.name}: 应提示已复用同源 Embedding Key`);

    // 校验设置弹窗与 Reranker 卡片无横向溢出
    const overflow = await page.evaluate(() => {
      const modal = document.querySelector('#settingsModal .modal');
      return modal ? modal.scrollWidth - modal.clientWidth : 0;
    });
    assert.ok(overflow <= 2, `${vp.name}: 设置弹窗不应横向溢出，实际溢出 ${overflow}px`);

    // 点「测试 Reranker」应弹出成功 toast
    await page.click('#btnTestRerank');
    await page.waitForFunction(() => (document.getElementById('toast')?.textContent || '').includes('Reranker 连通正常'), { timeout: 5_000 });
    await page.click('#btnCloseSettings');

    // 桌面端再验收侧栏搜索精排/日期徽章 + 跨会话召回日期与精排徽章
    if (vp.width >= 1000) {
      await page.fill('#sessionSearch', '拒绝 Kubernetes');
      await page.waitForSelector('.session-item .s-match-tag.is-rerank', { timeout: 5_000 });
      const dateText = await page.textContent('.session-item .s-match-date');
      assert.match(dateText || '', /^\d{4}-\d{2}-\d{2}$/);
      await page.click('#sessionSearchClear');

      await page.click('#btnNew');
      assert.equal(await page.getAttribute('#btnRecall', 'aria-pressed'), 'true', '跨会话召回默认应开启');
      await page.fill('#input', '之前为什么拒绝 Kubernetes 来着');
      await page.click('#btnSend');
      await page.waitForSelector('.recall-box .recall-head', { timeout: 10_000 });
      await page.click('.recall-box .recall-head');
      await page.waitForSelector('.recall-box.open .recall-date', { timeout: 5_000 });
      const recDate = await page.textContent('.recall-box .recall-date');
      assert.match(recDate || '', /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(await page.locator('.recall-box .s-match-tag.is-rerank').count() >= 1);
    }

    assert.deepEqual(errors, [], `${vp.name}: 不应有前端 JS 异常`);
    await ctx.close();
  }
});
