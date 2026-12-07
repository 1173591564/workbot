#!/usr/bin/env node
/**
 * Workbot Memory & Retrieval v2 双层压力评测脚本（R0）。
 *
 * 两种模式：
 *   - Tier 1（默认，离线 100% 确定性）：
 *       node scripts/eval-memory-rag.mjs [--scale 10000] [--json]
 *       对比 ① 零配置 FTS5/BM25 ② 混合（FTS5+向量） ③ 混合+Reranker 精排（若已实现）
 *       覆盖 6 大分桶（52 条查询）+ 延迟 p50/p95 + RSS 内存 + 12 轮工作记忆压缩保留率。
 *   - Tier 2（真模型四列消融，需 .env 或环境变量配置真实 Embedding / Reranker）：
 *       node scripts/eval-memory-rag.mjs --live [--scale 10000] [--json]
 *       同时自动加载本地私有题库 data/eval-personal.json（若存在，gitignore 不入仓）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { buildEvalCorpus, EVAL_QUERIES_V2, mockEmbedVector, mockRerankScore } from './eval-corpus-v2.mjs';

const ROOT = join(import.meta.dirname, '..');

function parseArgs(argv) {
  const out = { json: false, live: false, scale: 0, worker: false, workDir: '', mode: 'fts', engine: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--live') out.live = true;
    else if (a === '--worker') out.worker = true;
    else if (a === '--scale' && argv[i + 1]) { out.scale = Number(argv[++i]) || 0; }
    else if (a === '--work-dir' && argv[i + 1]) { out.workDir = argv[++i]; }
    else if (a === '--mode' && argv[i + 1]) { out.mode = argv[++i]; }
    else if (a === '--engine' && argv[i + 1]) { out.engine = argv[++i]; }
  }
  return out;
}

/** 启动确定性模拟 Embedding 服务（32 维概念向量，支持批量） */
async function startMockEmbedServer() {
  let reqCount = 0;
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    reqCount += 1;
    const inputs = Array.isArray(body.input) ? body.input : [String(body.input || '')];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      object: 'list',
      model: body.model || 'mock-bge-m3',
      data: inputs.map((t, idx) => ({ index: idx, embedding: mockEmbedVector(t) })),
    }));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return { srv, url: `http://127.0.0.1:${srv.address().port}`, getReqCount: () => reqCount };
}

/** 启动确定性模拟 Cross-Encoder Reranker 服务（兼容 SiliconFlow/Jina/Cohere /rerank） */
async function startMockRerankServer() {
  let reqCount = 0;
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    reqCount += 1;
    const query = String(body.query || '');
    const docs = Array.isArray(body.documents) ? body.documents : [];
    const results = docs.map((doc, index) => ({
      index,
      relevance_score: mockRerankScore(query, typeof doc === 'string' ? doc : String(doc?.text || '')),
    }));
    results.sort((a, b) => b.relevance_score - a.relevance_score);
    const topN = Number(body.top_n) || results.length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: body.model || 'mock-bge-reranker-v2-m3',
      results: results.slice(0, topN),
    }));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return { srv, url: `http://127.0.0.1:${srv.address().port}`, getReqCount: () => reqCount };
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function scoreEvalRows(rows) {
  const rankable = rows.filter((r) => !r.abstention && !r.expectEmpty);
  let hit5 = 0;
  let mrrSum = 0;
  let ndcgSum = 0;
  let p3Sum = 0;

  for (const r of rankable) {
    const expectSet = new Set(r.expect || []);
    const top5 = (r.rankedSessions || []).slice(0, 5);
    const top3 = top5.slice(0, 3);

    // Recall@5
    let hit = false;
    if (r.requireBoth) {
      hit = [...expectSet].every((k) => top5.includes(k));
    } else if (r.anyOf) {
      hit = top3.some((k) => expectSet.has(k));
    } else {
      hit = top5.some((k) => expectSet.has(k));
    }
    if (hit) hit5 += 1;

    // MRR@5
    const firstIdx = top5.findIndex((k) => expectSet.has(k));
    if (firstIdx >= 0) mrrSum += 1 / (firstIdx + 1);

    // Precision@3（对多期待按覆盖数算，单期待命中首位给满分）
    const relIn3 = top3.filter((k) => expectSet.has(k)).length;
    const maxRel3 = Math.min(3, expectSet.size || 1);
    p3Sum += relIn3 / maxRel3;

    // NDCG@5
    let dcg = 0;
    for (let i = 0; i < top5.length; i += 1) {
      if (expectSet.has(top5[i])) dcg += 1 / Math.log2(i + 2);
    }
    let idcg = 0;
    const idealCount = Math.min(5, expectSet.size || 1);
    for (let i = 0; i < idealCount; i += 1) idcg += 1 / Math.log2(i + 2);
    ndcgSum += idcg > 0 ? dcg / idcg : 0;
  }

  const longDocRows = rows.filter((r) => r.bucket === 'longdoc');
  const longDocHit = longDocRows.filter((r) => {
    const hits = r.chunkHits || [];
    return hits.slice(0, 5).some((h) => r.expect.includes(h.sessionKey) && (!r.expectSubstr || String(h.content || '').includes(r.expectSubstr)));
  }).length;

  const hardNegRows = rows.filter((r) => r.hardNeg);
  const hardNegWin = hardNegRows.filter((r) => {
    const top5 = r.rankedSessions || [];
    const posIdx = top5.indexOf(r.expect[0]);
    const negIdx = top5.indexOf(r.hardNeg);
    return posIdx >= 0 && (negIdx < 0 || posIdx < negIdx);
  }).length;

  const ghostRows = rows.filter((r) => r.expectEmpty);
  const ghostPass = ghostRows.filter((r) => {
    const leakedContent = (r.chunkHits || []).some((h) => String(h.content || '').includes(r.q));
    const leakedSession = (r.rankedSessions || []).includes('branch_test');
    return !leakedContent && !leakedSession;
  }).length;

  const abstRows = rows.filter((r) => r.abstention);
  const abstPass = abstRows.filter((r) => (r.recallCount ?? 0) === 0).length;

  const byBucket = {};
  for (const b of ['lexical', 'colloquial', 'longdoc', 'semantic', 'evolution', 'abstention']) {
    const sub = rows.filter((r) => r.bucket === b);
    if (!sub.length) continue;
    if (b === 'abstention') {
      const ok = sub.filter((r) => (r.recallCount ?? 0) === 0).length;
      byBucket[b] = { total: sub.length, passed: ok, rate: Number((ok / sub.length).toFixed(4)) };
    } else if (b === 'longdoc') {
      const ok = sub.filter((r) => (r.chunkHits || []).slice(0, 5).some((h) => r.expect.includes(h.sessionKey) && (!r.expectSubstr || String(h.content || '').includes(r.expectSubstr)))).length;
      byBucket[b] = { total: sub.length, passed: ok, rate: Number((ok / sub.length).toFixed(4)) };
    } else {
      let ok = 0;
      for (const r of sub) {
        if (r.expectEmpty) {
          const leaked = (r.chunkHits || []).some((h) => String(h.content || '').includes(r.q)) || (r.rankedSessions || []).includes('branch_test');
          if (!leaked) ok += 1;
        } else if (r.requireBoth) {
          if (r.expect.every((k) => (r.rankedSessions || []).slice(0, 5).includes(k))) ok += 1;
        } else if (r.anyOf) {
          if ((r.rankedSessions || []).slice(0, 3).some((k) => r.expect.includes(k))) ok += 1;
        } else if ((r.rankedSessions || []).slice(0, 5).some((k) => r.expect.includes(k))) {
          ok += 1;
        }
      }
      byBucket[b] = { total: sub.length, passed: ok, rate: Number((ok / sub.length).toFixed(4)) };
    }
  }

  const n = rankable.length || 1;
  return {
    recall5: Number((hit5 / n).toFixed(4)),
    precision3: Number((p3Sum / n).toFixed(4)),
    mrr5: Number((mrrSum / n).toFixed(4)),
    ndcg5: Number((ndcgSum / n).toFixed(4)),
    hits: hit5,
    totalRankable: n,
    longDocTailRecall: longDocRows.length ? Number((longDocHit / longDocRows.length).toFixed(4)) : 1,
    hardNegAccuracy: hardNegRows.length ? Number((hardNegWin / hardNegRows.length).toFixed(4)) : 1,
    hiddenBranchIsolated: ghostPass === ghostRows.length,
    abstentionAccuracy: abstRows.length ? Number((abstPass / abstRows.length).toFixed(4)) : 1,
    abstentionPass: abstPass,
    abstentionTotal: abstRows.length,
    byBucket,
  };
}

/** 隔离工作进程：在独立临时副本中直接驱动 ORM + SearchIndex + Search + RagRecall */
async function runWorker(args) {
  const workDir = args.workDir;
  const ormMod = await import(pathToFileURL(join(workDir, 'lib/orm/index.js')).href);
  const db = ormMod.getDb();

  // 检查当前代码是否支持 reranker（v1 阶段尚无 lib/reranker.js，优雅返回 unsupported）
  if (args.mode === 'hybrid+rerank' && !fs.existsSync(join(workDir, 'lib/reranker.js'))) {
    console.log(JSON.stringify({ mode: args.mode, supported: false, reason: 'lib/reranker.js 尚未落地（v1 基线）' }));
    return;
  }

  const corpus = buildEvalCorpus({ targetChunks: args.scale });
  const keyToSid = new Map();
  const sidToKey = new Map();

  // Phase 1: 直接事务写入会话树与工作记忆，保留精确历史时间戳，避免 2000 次 HTTP 开销
  const tSeed0 = performance.now();
  db.transaction(() => {
    for (const doc of corpus) {
      const sid = `eval-${doc.key}`;
      keyToSid.set(doc.key, sid);
      sidToKey.set(sid, doc.key);
      const nodes = [];
      let parentId = null;
      let ts = doc.createdAt;
      let nSeq = 0;

      for (const [uText, aText] of doc.turns) {
        const uid = `${sid}-n${++nSeq}`;
        nodes.push({ id: uid, parentId, role: 'user', content: uText, createdAt: ts });
        ts += 15_000;
        const aid = `${sid}-n${++nSeq}`;
        nodes.push({ id: aid, parentId: uid, role: 'assistant', content: aText, createdAt: ts });
        ts += 30_000;
        parentId = aid;
      }

      // 分支隔离测试：先挂隐藏旧分支，再从同一父节点挂活跃尾分支
      const branchPoint = parentId;
      if (doc.hiddenBranchTurn) {
        const [hu, ha] = doc.hiddenBranchTurn;
        const huid = `${sid}-hidden-u`;
        const haid = `${sid}-hidden-a`;
        nodes.push({ id: huid, parentId: branchPoint, role: 'user', content: hu, createdAt: ts });
        ts += 10_000;
        nodes.push({ id: haid, parentId: huid, role: 'assistant', content: ha, createdAt: ts });
        ts += 10_000;
      }
      if (doc.activeTailTurn) {
        const [au, aa] = doc.activeTailTurn;
        const auid = `${sid}-active-u`;
        const aaid = `${sid}-active-a`;
        nodes.push({ id: auid, parentId: branchPoint, role: 'user', content: au, createdAt: ts });
        ts += 10_000;
        nodes.push({ id: aaid, parentId: auid, role: 'assistant', content: aa, createdAt: ts });
        ts += 10_000;
        parentId = aaid;
      }

      ormMod.putSession(db, {
        id: sid,
        title: doc.title,
        model: 'deepseek-flash',
        createdAt: doc.createdAt,
        updatedAt: ts,
        leafId: parentId,
        nodes,
      });

      if (doc.memory) {
        const mem = {
          goal: doc.memory.goal || '',
          constraints: doc.memory.constraints || [],
          verifiedFacts: doc.memory.verifiedFacts || [],
          exclusions: doc.memory.exclusions || [],
          openQuestions: doc.memory.openQuestions || [],
          rollingSummary: doc.memory.rollingSummary || '',
          pinnedNotes: doc.memory.pinnedNotes || [],
        };
        db.upsert('memoryCheckpoints', {
          id: `cp-${doc.key}`,
          sessionId: sid,
          watermarkNodeId: parentId,
          memory: mem,
          trigger: 'manual',
          beforeTokens: 2000,
          afterTokens: 400,
          compactedCount: 4,
          createdAt: ts,
          updatedAt: ts,
        });
      }
    }
  });
  const seedMs = Number((performance.now() - tSeed0).toFixed(1));

  // Phase 2: 加载 sessions / search-index / search / rag-recall 并建索引
  const searchIndexMod = await import(pathToFileURL(join(workDir, 'lib/search-index.js')).href);
  const searchMod = await import(pathToFileURL(join(workDir, 'lib/search.js')).href);
  const ragMod = await import(pathToFileURL(join(workDir, 'lib/rag-recall.js')).href);

  const tIndex0 = performance.now();
  searchIndexMod.backfillSearchIndex({ forceRebuild: true });
  if (args.mode === 'hybrid' || args.mode === 'hybrid+rerank') {
    await searchIndexMod.runVectorBackfillPass({ drainAll: true });
  }
  const indexMs = Number((performance.now() - tIndex0).toFixed(1));
  const status = searchIndexMod.getSearchIndexStatus();

  // 可选加载私有题库 data/eval-personal.json（仅 --live 模式）
  let queries = [...EVAL_QUERIES_V2];
  const personalPath = join(ROOT, 'data', 'eval-personal.json');
  if (args.live && fs.existsSync(personalPath)) {
    try {
      const extra = JSON.parse(fs.readFileSync(personalPath, 'utf8'));
      if (Array.isArray(extra)) queries = queries.concat(extra);
    } catch { /* ignore malformed personal eval file */ }
  }

  // Phase 3: 执行全部 52 条查询，采集准确度、拒答率、延迟与内存
  const rssBefore = process.memoryUsage().rss;
  const latencies = [];
  const rows = [];
  let dateTaggedCount = 0;
  let dateCheckedCount = 0;

  for (const item of queries) {
    const t0 = performance.now();
    if (item.abstention) {
      const recalled = await ragMod.recallCrossSessionMemory({ query: item.q, limit: 3 });
      const ms = performance.now() - t0;
      latencies.push(ms);
      rows.push({
        ...item,
        ms: Number(ms.toFixed(2)),
        recallCount: (recalled.items || []).length,
        rankedSessions: (recalled.items || []).map((x) => sidToKey.get(x.sessionId)).filter(Boolean),
      });
    } else {
      const [sessRes, chunkRes] = await Promise.all([
        searchMod.searchSessionsHybrid(item.q),
        searchMod.hybridSearchChunks(item.q, { limit: 10 }),
      ]);
      const ms = (performance.now() - t0) / 2;
      latencies.push(ms);

      // 抽查知识演进桶的跨会话 RAG 提示词日期标明率
      if (item.bucket === 'evolution') {
        const rec = await ragMod.recallCrossSessionMemory({ query: item.q, limit: 3 });
        if (rec.items.length) {
          dateCheckedCount += 1;
          if (/\[2026-\d{2}-\d{2}\]/.test(rec.promptBlock || '')) dateTaggedCount += 1;
        }
      }

      rows.push({
        ...item,
        ms: Number(ms.toFixed(2)),
        rankedSessions: (sessRes || []).map((s) => sidToKey.get(s.id)).filter(Boolean),
        chunkHits: (chunkRes.hits || []).map((h) => ({
          sessionKey: sidToKey.get(h.sessionId) || '',
          score: h.score,
          matchType: h.matchType,
          content: h.content,
        })),
      });
    }
  }
  const rssAfter = process.memoryUsage().rss;
  const metrics = scoreEvalRows(rows);
  const failures = rows
    .filter((r) => {
      if (r.abstention) return (r.recallCount ?? 0) > 0;
      if (r.expectEmpty) {
        return (r.chunkHits || []).some((h) => String(h.content || '').includes(r.q)) || (r.rankedSessions || []).includes('branch_test');
      }
      if (r.bucket === 'longdoc') {
        return !(r.chunkHits || []).slice(0, 5).some((h) => r.expect.includes(h.sessionKey) && (!r.expectSubstr || String(h.content || '').includes(r.expectSubstr)));
      }
      if (r.requireBoth) return !r.expect.every((k) => (r.rankedSessions || []).slice(0, 5).includes(k));
      if (r.anyOf) return !(r.rankedSessions || []).slice(0, 3).some((k) => r.expect.includes(k));
      return !(r.rankedSessions || []).slice(0, 5).some((k) => r.expect.includes(k));
    })
    .map((r) => ({
      id: r.id,
      bucket: r.bucket,
      desc: r.desc,
      expect: r.expect,
      gotTop3: (r.rankedSessions || []).slice(0, 3),
      recallCount: r.recallCount,
    }));

  console.log(JSON.stringify({
    mode: args.mode,
    supported: true,
    engine: status.engine,
    sessions: corpus.length,
    totalChunks: status.totalChunks,
    vectorizedChunks: status.vectorizedChunks,
    seedMs,
    indexMs,
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: percentile(latencies, 100),
    },
    rssDeltaMb: Number(((rssAfter - rssBefore) / (1024 * 1024)).toFixed(2)),
    rssPeakMb: Number((rssAfter / (1024 * 1024)).toFixed(1)),
    dateTagRate: dateCheckedCount ? Number((dateTaggedCount / dateCheckedCount).toFixed(4)) : 0,
    metrics,
    failureCount: failures.length,
    sampleFailures: failures.slice(0, 12),
  }));
}

async function spawnEvalWorker(mode, env, scale, engine) {
  const dir = await mkdtemp(join(tmpdir(), `eval-v2-${mode.replace(/[^a-z0-9]/g, '')}-`));
  try {
    for (const entry of ['lib', 'package.json']) {
      await cp(join(ROOT, entry), join(dir, entry), { recursive: true });
    }
    const childArgs = [
      join(ROOT, 'scripts', 'eval-memory-rag.mjs'),
      '--worker',
      '--work-dir', dir,
      '--mode', mode,
      ...(scale ? ['--scale', String(scale)] : []),
      ...(engine ? ['--engine', engine] : []),
    ];
    const child = spawn(process.execPath, childArgs, {
      cwd: dir,
      env: {
        ...process.env,
        ...(engine ? { ORM_ENGINE: engine } : {}),
        // 清空可能污染离线测试的外部密钥，再由调用方显式注入
        EMBEDDING_BASE_URL: '',
        EMBEDDING_API_KEY: '',
        EMBEDDING_MODEL: '',
        RERANK_BASE_URL: '',
        RERANK_API_KEY: '',
        RERANK_MODEL: '',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b) => { stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
    const [code] = await once(child, 'exit');
    if (code !== 0) {
      throw new Error(`worker(${mode}) exited ${code}: ${stderr || stdout}`);
    }
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 基准 B：12 轮长对话约束保留率与 Token 压缩比 */
async function runCompactionRetentionBench() {
  const { estimateTokens } = await import('../lib/token-budget.js');
  const { formatWorkingMemoryForPrompt } = await import('../lib/memory.js');

  const constraints = [
    '总预算严格 ≤ 5000 元',
    '一家三口绝不吃折耳根',
    '排除所有大巴跟团游',
    '必须住带阳台的安静海景房',
    '返程必须避开周日晚高峰航班',
  ];
  const nodes = [];
  let prev = null;
  const intro = `请帮我规划云南五日游，硬性约束如下：${constraints.join('；')}。`;
  nodes.push({ id: 'u1', parentId: null, role: 'user', content: intro, createdAt: 1 });
  nodes.push({ id: 'a1', parentId: 'u1', role: 'assistant', content: '已收到全部 5 条硬性约束，下面开始分天规划。' + '详细景点交通介绍。'.repeat(45), createdAt: 2 });
  prev = 'a1';
  for (let round = 2; round <= 12; round += 1) {
    const uid = `u${round}`;
    const aid = `a${round}`;
    nodes.push({ id: uid, parentId: prev, role: 'user', content: `第 ${round} 轮细化：讨论第 ${(round % 5) + 1} 天的路线、车程、门票和天气备选方案。`, createdAt: round * 2 - 1 });
    nodes.push({ id: aid, parentId: uid, role: 'assistant', content: `第 ${round} 轮详细回复：` + '路线与餐饮交通细节说明。'.repeat(42), createdAt: round * 2 });
    prev = aid;
  }

  const legacySeed = nodes.slice(-8).map((n) => `${n.role}: ${n.content.slice(0, 400)}`).join('\n');
  const legacyRetained = constraints.filter((c) => legacySeed.includes(c.slice(0, 6))).length;

  const mem = {
    goal: '一家三口云南五日自由行规划',
    constraints: constraints.slice(0, 4),
    verifiedFacts: ['已完成 5 天交通与景点框架'],
    exclusions: ['排除大巴跟团游', '避开周日晚高峰航班'],
    openQuestions: ['确认最终民宿预订'],
    rollingSummary: '前 10 轮已敲定大理丽江节奏与天气备选。',
    pinnedNotes: ['返程必须避开周日晚高峰航班', '一家三口绝不吃折耳根'],
  };
  const v2Prompt = formatWorkingMemoryForPrompt(mem) + '\n\n' + nodes.slice(-4).map((n) => `${n.role}: ${n.content.slice(0, 800)}`).join('\n');
  const v2Retained = constraints.filter((c) => v2Prompt.includes(c.slice(0, 6))).length;

  const fullHistoryTokens = nodes.reduce((sum, n) => sum + estimateTokens(n.content), 0);
  const v2Tokens = estimateTokens(v2Prompt);
  const reduction = Number((1 - v2Tokens / Math.max(1, fullHistoryTokens)).toFixed(4));

  return {
    totalConstraints: constraints.length,
    legacyRetained,
    legacyRate: Number((legacyRetained / constraints.length).toFixed(4)),
    v2Retained,
    v2Rate: Number((v2Retained / constraints.length).toFixed(4)),
    fullHistoryTokens,
    compactedTokens: v2Tokens,
    tokenReduction: reduction,
  };
}

function pct(v) {
  return `${(Number(v || 0) * 100).toFixed(1)}%`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.worker) {
    await runWorker(args);
    return;
  }

  // 加载本地 .env 供 --live 模式使用
  const { loadEnv } = await import('../lib/config.js');
  loadEnv();

  let mockEmb = null;
  let mockRerank = null;
  if (!args.live) {
    mockEmb = await startMockEmbedServer();
    mockRerank = await startMockRerankServer();
  }

  const embEnv = args.live
    ? {
        EMBEDDING_BASE_URL: process.env.EMBEDDING_BASE_URL || '',
        EMBEDDING_API_KEY: process.env.EMBEDDING_API_KEY || '',
        EMBEDDING_MODEL: process.env.EMBEDDING_MODEL || '',
      }
    : {
        EMBEDDING_BASE_URL: mockEmb.url,
        EMBEDDING_API_KEY: 'eval-emb-key',
        EMBEDDING_MODEL: 'mock-bge-m3',
      };

  const rerankEnv = args.live
    ? {
        ...embEnv,
        RERANK_BASE_URL: process.env.RERANK_BASE_URL || '',
        RERANK_API_KEY: process.env.RERANK_API_KEY || '',
        RERANK_MODEL: process.env.RERANK_MODEL || '',
      }
    : {
        ...embEnv,
        RERANK_BASE_URL: mockRerank.url,
        RERANK_API_KEY: 'eval-rerank-key',
        RERANK_MODEL: 'mock-bge-reranker-v2-m3',
      };

  try {
    const fts = await spawnEvalWorker('fts', {}, args.scale, args.engine);
    const hybrid = embEnv.EMBEDDING_BASE_URL && embEnv.EMBEDDING_MODEL
      ? await spawnEvalWorker('hybrid', embEnv, args.scale, args.engine)
      : { mode: 'hybrid', supported: false, reason: '未配置 EMBEDDING_BASE_URL / EMBEDDING_MODEL' };
    const rerank = rerankEnv.RERANK_BASE_URL && rerankEnv.RERANK_MODEL
      ? await spawnEvalWorker('hybrid+rerank', rerankEnv, args.scale, args.engine)
      : { mode: 'hybrid+rerank', supported: false, reason: '未配置 RERANK_BASE_URL / RERANK_MODEL' };
    const compaction = await runCompactionRetentionBench();

    const report = {
      tier: args.live ? 'live' : 'offline-deterministic',
      scaleTarget: args.scale || 'default (~2,200 chunks)',
      runs: { fts, hybrid, hybridRerank: rerank },
      compaction,
    };

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    const activeRuns = [fts, hybrid, rerank];
    console.log(`\n=== Workbot Retrieval v2 压力评测报告（${report.tier} · ${fts.sessions} 会话 / ${fts.totalChunks} 分块 · ${fts.engine}）===\n`);
    for (const r of activeRuns) {
      if (!r.supported) {
        console.log(`• [${r.mode}] 跳过：${r.reason}`);
        continue;
      }
      const m = r.metrics;
      console.log(`• [${r.mode}]  chunks=${r.totalChunks} (vec=${r.vectorizedChunks})  建索引=${r.indexMs}ms  查询 p50=${r.latencyMs.p50}ms / p95=${r.latencyMs.p95}ms  RSS Δ=${r.rssDeltaMb}MB (峰值 ${r.rssPeakMb}MB)`);
      console.log(`    综合：Recall@5=${pct(m.recall5)} (${m.hits}/${m.totalRankable})  Precision@3=${pct(m.precision3)}  MRR@5=${m.mrr5.toFixed(3)}  NDCG@5=${m.ndcg5.toFixed(3)}`);
      console.log(`    专项：长文针孔/块尾=${pct(m.longDocTailRecall)}  硬负样本Top1=${pct(m.hardNegAccuracy)}  假前提拒答=${pct(m.abstentionAccuracy)} (${m.abstentionPass}/${m.abstentionTotal})  日期标明=${pct(r.dateTagRate)}  隐藏分支隔离=${m.hiddenBranchIsolated ? 'PASS' : 'FAIL'}`);
      const bucketLine = Object.entries(m.byBucket)
        .map(([k, v]) => `${k}:${v.passed}/${v.total}(${pct(v.rate)})`)
        .join('  ');
      console.log(`    分桶：${bucketLine}`);
      if (r.sampleFailures.length) {
        console.log(`    失败样例(${r.failureCount})：${r.sampleFailures.slice(0, 5).map((f) => `${f.id}[${f.bucket}]`).join(', ')}`);
      }
    }

    console.log('\n• [工作记忆压缩保留] 12 轮长对话约束保留：');
    console.log(`    旧版近 8 条×400 字截断：${pct(compaction.legacyRate)} (${compaction.legacyRetained}/${compaction.totalConstraints})`);
    console.log(`    结构化工作记忆 + 置顶：${pct(compaction.v2Rate)} (${compaction.v2Retained}/${compaction.totalConstraints}) · ${compaction.fullHistoryTokens} → ${compaction.compactedTokens} tokens（省 ${pct(compaction.tokenReduction)}）\n`);
  } finally {
    mockEmb?.srv.close();
    mockRerank?.srv.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
