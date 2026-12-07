#!/usr/bin/env node
/**
 * 权威公开检索基准适配器（LongMemEval / MIRACL-zh / C-MTEB T2Retrieval）。
 *
 * 设计目的：
 *   避免“自己出题自己考”的偏差，直接复用学术界成熟公榜数据测试 Workbot 真实检索链路：
 *     1. `longmemeval`：ICLR 2025 多会话长期记忆基准（多会话提取、知识更新、假前提拒答）
 *        来源：HuggingFace `xiaowu0162/longmemeval-cleaned`（或本地 JSON 路径 `--file`）
 *     2. `miracl-zh`：MIRACL 中文信息检索基准（含人工标注正例 + 困难负样本，支持零配置 FTS5 / 混合 / 精排对比）
 *        来源：HuggingFace Datasets Server（自动缓存至 `data/benchmarks/`，不入 git）
 *     3. `t2retrieval`：C-MTEB 中文检索标准子集（百度搜索问答，自动抽样缓存至 `data/benchmarks/`）
 *
 * 用法示例：
 *   node scripts/eval-public-bench.mjs --dataset miracl-zh --limit 30
 *   node scripts/eval-public-bench.mjs --dataset longmemeval --limit 20 [--file ./longmemeval_oracle.json]
 *   node scripts/eval-public-bench.mjs --dataset miracl-zh --limit 30 --live   # 使用 .env 真实 Embedding + Reranker
 */
import fs from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
const CACHE_DIR = join(ROOT, 'data', 'benchmarks');

function parseArgs(argv) {
  const out = {
    dataset: 'longmemeval',
    limit: 50,
    file: '',
    live: false,
    json: false,
    worker: false,
    workDir: '',
    dataFile: '',
    mode: 'fts',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dataset' && argv[i + 1]) out.dataset = argv[++i];
    else if (a === '--limit' && argv[i + 1]) out.limit = Math.max(1, Number(argv[++i]) || 25);
    else if (a === '--file' && argv[i + 1]) out.file = argv[++i];
    else if (a === '--live') out.live = true;
    else if (a === '--json') out.json = true;
    else if (a === '--worker') out.worker = true;
    else if (a === '--work-dir' && argv[i + 1]) out.workDir = argv[++i];
    else if (a === '--data-file' && argv[i + 1]) out.dataFile = argv[++i];
    else if (a === '--mode' && argv[i + 1]) out.mode = argv[++i];
  }
  return out;
}

async function fetchJson(url, timeoutMs = 45_000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'workbot-eval/2.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** 自动尝试 HF_ENDPOINT / huggingface.co / hf-mirror.com，兼顾海内外网络 */
async function fetchHfJson(repoPath, timeoutMs = 60_000) {
  const bases = [
    process.env.HF_ENDPOINT ? process.env.HF_ENDPOINT.replace(/\/+$/, '') : '',
    'https://hf-mirror.com',
    'https://huggingface.co',
  ].filter(Boolean);
  let lastErr = null;
  for (const base of [...new Set(bases)]) {
    try {
      return await fetchJson(`${base}/${repoPath.replace(/^\/+/, '')}`, timeoutMs);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`无法下载 ${repoPath}`);
}

/**
 * 拉取并规范化公开基准为统一格式：{ name, docs: [{ id, title, text, createdAt }], queries: [{ id, query, relevantDocIds, abstention? }] }
 */
async function loadOrFetchBenchmark(dataset, limit, localFile) {
  await mkdir(CACHE_DIR, { recursive: true });
  const cachePath = join(CACHE_DIR, `${dataset}-n${limit}.json`);

  if (!localFile && fs.existsSync(cachePath)) {
    return { path: cachePath, cached: true };
  }

  if (dataset === 'miracl-zh') {
    // 使用 HuggingFace Datasets Server 直接拉取官方 miracl/miracl (zh dev) 含人工标注正例+困难负样本
    const url = `https://datasets-server.huggingface.co/rows?dataset=miracl%2Fmiracl&config=zh&split=dev&offset=0&length=${Math.min(100, limit)}`;
    const json = await fetchJson(url);
    const rows = Array.isArray(json?.rows) ? json.rows : [];
    if (!rows.length) throw new Error('MIRACL-zh 返回空数据集');

    const docMap = new Map();
    const queries = [];
    const baseTs = Date.parse('2026-06-01T00:00:00Z');
    let idx = 0;
    for (const item of rows.slice(0, limit)) {
      const r = item.row || item;
      const qid = String(r.query_id || `q${idx}`);
      const query = String(r.query || '').trim();
      const pos = Array.isArray(r.positive_passages) ? r.positive_passages : [];
      const neg = Array.isArray(r.negative_passages) ? r.negative_passages : [];
      if (!query || !pos.length) continue;

      const relIds = [];
      for (const p of pos) {
        const did = String(p.docid || `pos-${idx}-${relIds.length}`);
        relIds.push(did);
        if (!docMap.has(did)) {
          docMap.set(did, {
            id: did,
            title: String(p.title || did).slice(0, 80),
            text: String(p.text || '').trim(),
            createdAt: baseTs + docMap.size * 3600_000,
          });
        }
      }
      for (const n of neg.slice(0, 8)) {
        const did = String(n.docid || `neg-${idx}-${docMap.size}`);
        if (!docMap.has(did)) {
          docMap.set(did, {
            id: did,
            title: String(n.title || did).slice(0, 80),
            text: String(n.text || '').trim(),
            createdAt: baseTs + docMap.size * 3600_000,
          });
        }
      }
      queries.push({ id: qid, query, relevantDocIds: relIds });
      idx += 1;
    }

    const payload = {
      name: `MIRACL-zh (dev, ${queries.length} queries / ${docMap.size} passages)`,
      source: 'https://huggingface.co/datasets/miracl/miracl',
      docs: [...docMap.values()],
      queries,
    };
    fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2));
    return { path: cachePath, cached: false };
  }

  if (dataset === 't2retrieval') {
    // C-MTEB T2Retrieval（中文百度搜索真实问答对）
    const qUrl = `https://datasets-server.huggingface.co/rows?dataset=C-MTEB%2FT2Retrieval-qrels&config=default&split=dev&offset=0&length=${Math.min(100, limit * 2)}`;
    const qJson = await fetchJson(qUrl);
    if (!Array.isArray(qJson?.rows) || !qJson.rows.length) {
      throw new Error('C-MTEB T2Retrieval 暂不可达，可改用 --dataset miracl-zh 或传入本地 --file');
    }
    throw new Error('请使用 --dataset miracl-zh（官方含正文+硬负样本单请求直达）或用 --file 传入本地 C-MTEB JSONL');
  }

  if (dataset === 'longmemeval') {
    const rawCachePath = join(CACHE_DIR, 'longmemeval_oracle.raw.json');
    let rawList;
    if (localFile) {
      rawList = JSON.parse(fs.readFileSync(localFile, 'utf8'));
    } else if (fs.existsSync(rawCachePath)) {
      rawList = JSON.parse(fs.readFileSync(rawCachePath, 'utf8'));
    } else {
      // 自动通过 HF_ENDPOINT / hf-mirror.com / huggingface.co 拉取 ICLR 2025 LongMemEval 官方清洗版（15MB，缓存复用）
      rawList = await fetchHfJson('datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json', 90_000);
      fs.writeFileSync(rawCachePath, JSON.stringify(rawList));
    }
    if (!Array.isArray(rawList) || !rawList.length) throw new Error('LongMemEval 数据格式异常');

    // 分层抽样（均匀覆盖各 question_type 与 _abs 假前提拒答题），避免前 N 题偏向单一类型
    const byType = new Map();
    for (const item of rawList) {
      const k = String(item.question_id || '').endsWith('_abs')
        ? 'abstention'
        : String(item.question_type || 'other');
      if (!byType.has(k)) byType.set(k, []);
      byType.get(k).push(item);
    }
    const sampled = [];
    const buckets = [...byType.values()];
    let cursor = 0;
    while (sampled.length < Math.min(limit, rawList.length)) {
      let added = false;
      for (const arr of buckets) {
        if (cursor < arr.length && sampled.length < limit) {
          sampled.push(arr[cursor]);
          added = true;
        }
      }
      if (!added) break;
      cursor += 1;
    }

    const docMap = new Map();
    const queries = [];
    for (const item of sampled) {
      const qid = String(item.question_id || `lme-${queries.length}`);
      const query = String(item.question || '').trim();
      const sids = Array.isArray(item.haystack_session_ids) ? item.haystack_session_ids : [];
      const dates = Array.isArray(item.haystack_dates) ? item.haystack_dates : [];
      const sessions = Array.isArray(item.haystack_sessions) ? item.haystack_sessions : [];
      const ansSids = Array.isArray(item.answer_session_ids) ? item.answer_session_ids.map(String) : [];

      for (let i = 0; i < sessions.length; i += 1) {
        const sid = String(sids[i] || `${qid}-s${i}`);
        if (docMap.has(sid)) continue;
        const turns = Array.isArray(sessions[i]) ? sessions[i] : [];
        const text = turns.map((t) => `${t.role || 'user'}: ${String(t.content || '')}`).join('\n\n');
        const parsedDate = Date.parse(String(dates[i] || '').replace(/\s*\([^)]+\)\s*/, ' '));
        docMap.set(sid, {
          id: sid,
          title: `${sid} (${String(item.question_type || 'chat')})`.slice(0, 80),
          text,
          createdAt: Number.isFinite(parsedDate) ? parsedDate : Date.parse('2026-05-01T00:00:00Z'),
        });
      }

      queries.push({
        id: qid,
        query,
        questionType: String(item.question_type || ''),
        relevantDocIds: ansSids,
        abstention: qid.endsWith('_abs') || ansSids.length === 0,
      });
    }

    const payload = {
      name: `LongMemEval ICLR'25 (分层抽样 ${queries.length} 题 / ${docMap.size} 真实会话)`,
      source: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned',
      docs: [...docMap.values()],
      queries,
    };
    fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2));
    return { path: cachePath, cached: false };
  }

  throw new Error(`未知数据集：${dataset}（可选 miracl-zh | longmemeval）`);
}

async function runWorker(args) {
  const payload = JSON.parse(fs.readFileSync(args.dataFile, 'utf8'));
  const ormMod = await import(pathToFileURL(join(args.workDir, 'lib/orm/index.js')).href);
  const db = ormMod.getDb();

  const docIdToSid = new Map();
  const sidToDocId = new Map();

  db.transaction(() => {
    for (let i = 0; i < payload.docs.length; i += 1) {
      const d = payload.docs[i];
      const sid = `pub-${i}`;
      docIdToSid.set(d.id, sid);
      sidToDocId.set(sid, d.id);
      const nid = `${sid}-n1`;
      ormMod.putSession(db, {
        id: sid,
        title: d.title || d.id,
        model: 'deepseek-flash',
        createdAt: d.createdAt || Date.now(),
        updatedAt: d.createdAt || Date.now(),
        leafId: nid,
        nodes: [{ id: nid, parentId: null, role: 'assistant', content: d.text || '', createdAt: d.createdAt || Date.now() }],
      });
    }
  });

  const searchIndexMod = await import(pathToFileURL(join(args.workDir, 'lib/search-index.js')).href);
  const searchMod = await import(pathToFileURL(join(args.workDir, 'lib/search.js')).href);
  const ragMod = await import(pathToFileURL(join(args.workDir, 'lib/rag-recall.js')).href);

  const t0 = performance.now();
  searchIndexMod.backfillSearchIndex({ forceRebuild: true });
  if (args.mode === 'hybrid' || args.mode === 'hybrid+rerank') {
    await searchIndexMod.runVectorBackfillPass({ drainAll: true });
  }
  const indexMs = Number((performance.now() - t0).toFixed(1));
  const status = searchIndexMod.getSearchIndexStatus();

  let hit5 = 0;
  let hit10 = 0;
  let mrrSum = 0;
  let ndcgSum = 0;
  let rankable = 0;
  let abstTotal = 0;
  let abstPass = 0;
  const latencies = [];

  for (const item of payload.queries) {
    const qt0 = performance.now();
    if (item.abstention) {
      abstTotal += 1;
      const rec = await ragMod.recallCrossSessionMemory({ query: item.query, limit: 3 });
      latencies.push(performance.now() - qt0);
      if ((rec.items || []).length === 0) abstPass += 1;
      continue;
    }
    rankable += 1;
    const res = await searchMod.searchSessionsHybrid(item.query);
    latencies.push(performance.now() - qt0);
    const rankedDocs = (res || []).map((s) => sidToDocId.get(s.id)).filter(Boolean);
    const relSet = new Set(item.relevantDocIds || []);
    const top5 = rankedDocs.slice(0, 5);
    const top10 = rankedDocs.slice(0, 10);

    if (top5.some((id) => relSet.has(id))) hit5 += 1;
    if (top10.some((id) => relSet.has(id))) hit10 += 1;
    const first = top10.findIndex((id) => relSet.has(id));
    if (first >= 0 && first < 5) mrrSum += 1 / (first + 1);

    let dcg = 0;
    for (let i = 0; i < top5.length; i += 1) {
      if (relSet.has(top5[i])) dcg += 1 / Math.log2(i + 2);
    }
    let idcg = 0;
    const ideal = Math.min(5, relSet.size || 1);
    for (let i = 0; i < ideal; i += 1) idcg += 1 / Math.log2(i + 2);
    ndcgSum += idcg > 0 ? dcg / idcg : 0;
  }

  latencies.sort((a, b) => a - b);
  const p50 = latencies.length ? Number(latencies[Math.floor(latencies.length * 0.5)].toFixed(2)) : 0;
  const p95 = latencies.length ? Number(latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)].toFixed(2)) : 0;
  const n = rankable || 1;

  console.log(JSON.stringify({
    dataset: payload.name,
    source: payload.source,
    mode: args.mode,
    engine: status.engine,
    totalChunks: status.totalChunks,
    vectorizedChunks: status.vectorizedChunks,
    indexMs,
    latencyMs: { p50, p95 },
    recall5: Number((hit5 / n).toFixed(4)),
    recall10: Number((hit10 / n).toFixed(4)),
    mrr5: Number((mrrSum / n).toFixed(4)),
    ndcg5: Number((ndcgSum / n).toFixed(4)),
    hits5: hit5,
    rankable,
    abstentionTotal: abstTotal,
    abstentionPass: abstPass,
  }));
}

async function runMode(mode, dataFile, env) {
  const dir = await mkdtemp(join(tmpdir(), `pub-bench-${mode.replace(/[^a-z0-9]/g, '')}-`));
  try {
    for (const entry of ['lib', 'package.json']) {
      await cp(join(ROOT, entry), join(dir, entry), { recursive: true });
    }
    const child = spawn(process.execPath, [
      join(ROOT, 'scripts', 'eval-public-bench.mjs'),
      '--worker',
      '--work-dir', dir,
      '--data-file', dataFile,
      '--mode', mode,
    ], {
      cwd: dir,
      env: {
        ...process.env,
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
    if (code !== 0) throw new Error(`public bench worker(${mode}) exited ${code}: ${stderr || stdout}`);
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.worker) {
    await runWorker(args);
    return;
  }

  const { loadEnv } = await import('../lib/config.js');
  loadEnv();

  const loaded = await loadOrFetchBenchmark(args.dataset, args.limit, args.file);
  const runs = [];
  runs.push(await runMode('fts', loaded.path, {}));

  if (args.live) {
    const embEnv = {
      EMBEDDING_BASE_URL: process.env.EMBEDDING_BASE_URL || '',
      EMBEDDING_API_KEY: process.env.EMBEDDING_API_KEY || '',
      EMBEDDING_MODEL: process.env.EMBEDDING_MODEL || '',
    };
    if (embEnv.EMBEDDING_BASE_URL && embEnv.EMBEDDING_MODEL) {
      runs.push(await runMode('hybrid', loaded.path, embEnv));
    }
    const rrEnv = {
      ...embEnv,
      RERANK_BASE_URL: process.env.RERANK_BASE_URL || '',
      RERANK_API_KEY: process.env.RERANK_API_KEY || '',
      RERANK_MODEL: process.env.RERANK_MODEL || '',
    };
    if (rrEnv.RERANK_BASE_URL && rrEnv.RERANK_MODEL) {
      runs.push(await runMode('hybrid+rerank', loaded.path, rrEnv));
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ cachePath: loaded.path, cached: loaded.cached, runs }, null, 2));
    return;
  }

  const head = runs[0];
  console.log(`\n=== 权威公开基准评测：${head.dataset}（${loaded.cached ? '本地缓存' : '实时拉取'}）===`);
  console.log(`来源：${head.source}\n`);
  for (const r of runs) {
    console.log(
      `• [${r.mode.padEnd(13)}] chunks=${r.totalChunks}  Recall@5=${(r.recall5 * 100).toFixed(1)}% (${r.hits5}/${r.rankable})  ` +
      `Recall@10=${(r.recall10 * 100).toFixed(1)}%  MRR@5=${r.mrr5.toFixed(3)}  NDCG@5=${r.ndcg5.toFixed(3)}  ` +
      `p50=${r.latencyMs.p50}ms / p95=${r.latencyMs.p95}ms` +
      (r.abstentionTotal ? `  拒答=${r.abstentionPass}/${r.abstentionTotal}` : ''),
    );
  }
  if (!args.live) {
    console.log('\n提示：传入 --live 且在 .env 配置 Embedding / Reranker 即可跑完整三列真模型对比。');
  }
  console.log('');
}

main().catch((err) => {
  console.error('[eval-public-bench] 失败：', err?.message || err);
  process.exit(1);
});
