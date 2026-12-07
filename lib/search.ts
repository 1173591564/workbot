/**
 * SQLite 原生 FTS5 + Float32 向量余弦 + RRF（k=60）混合检索引擎。
 *
 * 两条检索链路与退化策略：
 *   1. 词法路（Lexical）：SQLite 走 C 级 `search_fts` BM25（严格 AND 优先 + 宽松 OR 补位）；
 *      Node 20 文件引擎走同构内存 Okapi BM25（k1=1.5, b=0.75）。
 *   2. 向量/模糊路（Semantic / Fuzzy）：
 *      - 已配置 Embedding 端点时：对查询实时嵌入（带 64 条 LRU 缓存），对 `searchChunks.vec`
 *        做 Float32 L2 点积精确扫描；
 *      - 零配置时：走零依赖字符二元组余弦补位，捕获部分拼写/短语近似。
 *   3. 融合排序：标准 RRF `w_fts/(60+r_fts) + w_vec/(60+r_vec)` + 活跃分支过滤（绝不搜出隐藏旧分支）。
 */
import { getDb } from './orm/index.js';
import { charBigramCosine, extractBestSnippet, parseSearchQuery } from './tokenizer.js';
import { activeEmbeddingKey, decodeVector, dotProduct, embeddingConfigured, embedTexts } from './embeddings.js';
import { exportSessions, getSession, pathOf } from './sessions.js';
import type { StoredSearchChunk } from './search-index.js';
import type { SessionTree } from './types.js';

const RRF_K = 60;
const QUERY_VEC_CACHE_MAX = 64;
const queryVecCache = new Map<string, Float32Array>();

async function getQueryVector(query: string): Promise<Float32Array | null> {
  if (!embeddingConfigured()) return null;
  const modelKey = activeEmbeddingKey();
  const cacheKey = `${modelKey}::${query}`;
  const cached = queryVecCache.get(cacheKey);
  if (cached) return cached;
  try {
    const res = await embedTexts([query]);
    const vec = res.vectors[0] || null;
    if (vec) {
      if (queryVecCache.size >= QUERY_VEC_CACHE_MAX) {
        const oldest = queryVecCache.keys().next().value;
        if (oldest) queryVecCache.delete(oldest);
      }
      queryVecCache.set(cacheKey, vec);
    }
    return vec;
  } catch {
    return null;
  }
}

/** 构造「每会话当前活跃分支节点集合」：坚守不搜出隐藏分支幽灵消息的原则 */
function buildActiveBranchMap(): {
  bySession: Map<string, { session: SessionTree; activeNodes: Set<string> }>;
} {
  const bySession = new Map<string, { session: SessionTree; activeNodes: Set<string> }>();
  for (const s of exportSessions() as SessionTree[]) {
    const activeNodes = new Set(pathOf(s).map((n) => n.id));
    bySession.set(s.id, { session: s, activeNodes });
  }
  return { bySession };
}

function isChunkVisible(
  chunk: StoredSearchChunk,
  activeMap: Map<string, { session: SessionTree; activeNodes: Set<string> }>,
  excludeSessionId?: string | null,
  allowedKinds?: Set<string> | null,
): boolean {
  if (excludeSessionId && chunk.sessionId === excludeSessionId) return false;
  if (allowedKinds && !allowedKinds.has(chunk.kind)) return false;
  const entry = activeMap.get(chunk.sessionId);
  if (!entry) return false;
  if (chunk.kind === 'message') {
    return !!chunk.nodeId && entry.activeNodes.has(chunk.nodeId);
  }
  return true;
}

/** SQLite FTS5 BM25 通道（在 SQL 层就过滤 excludeSessionId，避免当前会话刚落库的提问挡住跨会话宽松回落） */
function runSqliteFts(
  strictFts: string,
  relaxedFts: string,
  limit = 80,
  excludeSessionId?: string | null,
): Array<{ chunkId: string; score: number }> {
  const db = getDb();
  if (db.kind !== 'sqlite' || !db.queryRaw) return [];
  const hits: Array<{ chunkId: string; score: number }> = [];
  const seen = new Set<string>();

  const runOne = (expr: string, weight: number) => {
    if (!expr) return;
    try {
      const rows = (excludeSessionId
        ? db.queryRaw(
            'SELECT chunk_id, bm25(search_fts, 0, 0, 2.5, 1.0) AS score FROM search_fts WHERE search_fts MATCH ? AND session_id != ? ORDER BY score LIMIT ?',
            expr,
            excludeSessionId,
            limit,
          )
        : db.queryRaw(
            'SELECT chunk_id, bm25(search_fts, 0, 0, 2.5, 1.0) AS score FROM search_fts WHERE search_fts MATCH ? ORDER BY score LIMIT ?',
            expr,
            limit,
          )) as Array<{ chunk_id: string; score: number }>;
      for (const r of rows) {
        if (!r.chunk_id || seen.has(r.chunk_id)) continue;
        seen.add(r.chunk_id);
        // SQLite bm25() 越小（越负）越相关；取反归一化为正分
        hits.push({ chunkId: r.chunk_id, score: Math.max(0.001, -Number(r.score || 0)) * weight });
      }
    } catch { /* 查询语法异常时静默退化 */ }
  };

  runOne(strictFts, 1.0);
  // 严格 AND 已经命中时不再用宽松 OR 稀释精度（如搜「回答 0」不应把「回答 1」也混进来）；
  // 仅当严格 AND 为 0 命中时（自然语言长问句/跨会话召回）才退回宽松 OR。
  if (hits.length === 0 && relaxedFts && relaxedFts !== strictFts) {
    runOne(relaxedFts, 0.55);
  }
  return hits;
}

/** Node 20 File 引擎同构内存 Okapi BM25 通道 */
function runMemoryBm25(
  chunks: StoredSearchChunk[],
  terms: string[],
  limit = 80,
): Array<{ chunkId: string; score: number }> {
  if (!chunks.length || !terms.length) return [];
  const k1 = 1.5;
  const b = 0.75;
  const N = chunks.length;
  const docs = chunks.map((c) => {
    const words = String(c.tokens || '').split(' ').filter(Boolean);
    const tf = new Map<string, number>();
    for (const w of words) tf.set(w, (tf.get(w) || 0) + 1);
    return { id: c.id, len: words.length || 1, tf };
  });
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const df = new Map<string, number>();
  for (const term of terms) {
    let count = 0;
    for (const d of docs) {
      for (const k of d.tf.keys()) {
        if (k === term || (term.length >= 2 && k.startsWith(term))) { count += 1; break; }
      }
    }
    df.set(term, count);
  }

  const scoreWith = (requireAll: boolean) => {
    const out: Array<{ chunkId: string; score: number }> = [];
    for (const d of docs) {
      let score = 0;
      let matched = 0;
      for (const term of terms) {
        let freq = d.tf.get(term) || 0;
        if (!freq && term.length >= 2) {
          for (const [k, v] of d.tf) {
            if (k.startsWith(term)) freq += v;
          }
        }
        if (!freq) continue;
        matched += 1;
        const nq = df.get(term) || 0;
        const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
        score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (d.len / avgLen))));
      }
      if (score > 0 && (!requireAll || matched === terms.length)) {
        out.push({ chunkId: d.id, score });
      }
    }
    out.sort((x, y) => y.score - x.score);
    return out.slice(0, limit);
  };
  const strict = terms.length > 1 ? scoreWith(true) : scoreWith(false);
  return strict.length ? strict : scoreWith(false);
}

export interface SearchChunkHit {
  chunkId: string;
  sessionId: string;
  sessionTitle: string;
  nodeId: string | null;
  kind: 'message' | 'memory' | 'surface';
  role: string | null;
  snippet: string;
  content: string;
  score: number;
  matchType: 'fts' | 'vector' | 'hybrid' | 'memory';
  matchedTerms: string[];
  updatedAt: number;
}

export async function hybridSearchChunks(
  query: string,
  opts?: {
    limit?: number;
    excludeSessionId?: string | null;
    kinds?: Array<'message' | 'memory' | 'surface'>;
    minVectorSim?: number;
  },
): Promise<{ hits: SearchChunkHit[]; usedVector: boolean; rawTerms: string[] }> {
  const q = String(query || '').trim();
  const limit = Math.max(1, Math.min(50, opts?.limit || 12));
  if (!q) return { hits: [], usedVector: false, rawTerms: [] };

  const parsed = parseSearchQuery(q);
  const db = getDb();
  const { bySession } = buildActiveBranchMap();
  const allowedKinds = opts?.kinds?.length ? new Set<string>(opts.kinds) : null;

  const allChunks = (db.all('searchChunks') as StoredSearchChunk[])
    .filter((c) => isChunkVisible(c, bySession, opts?.excludeSessionId, allowedKinds));
  if (!allChunks.length) return { hits: [], usedVector: false, rawTerms: parsed.rawTerms };

  const chunkById = new Map<string, StoredSearchChunk>();
  for (const c of allChunks) chunkById.set(c.id, c);

  // 1. 词法路（SQLite FTS5 或 File 内存 BM25）
  const rawLexical = db.kind === 'sqlite'
    ? runSqliteFts(parsed.strictFts, parsed.relaxedFts, 80, opts?.excludeSessionId)
    : runMemoryBm25(allChunks, parsed.bm25Terms, 80);
  const ftsRank = new Map<string, number>();
  let ftsIdx = 0;
  for (const h of rawLexical) {
    if (!chunkById.has(h.chunkId)) continue;
    ftsIdx += 1;
    ftsRank.set(h.chunkId, ftsIdx);
  }

  // 2. 向量语义路（已配 Embedding 时走 Float32 点积；未配时走字符二元组模糊补位）
  const vecRank = new Map<string, number>();
  const vecSimMap = new Map<string, number>();
  let usedVector = false;
  const modelKey = activeEmbeddingKey();
  const qVec = modelKey ? await getQueryVector(q) : null;
  if (qVec && modelKey) {
    const minSim = opts?.minVectorSim ?? 0.28;
    const scoredVec: Array<{ chunkId: string; sim: number }> = [];
    for (const c of allChunks) {
      if (c.vecModel !== modelKey || !c.vec) continue;
      const cv = decodeVector(c.vec, qVec.length);
      if (!cv) continue;
      const sim = dotProduct(qVec, cv);
      if (sim >= minSim) scoredVec.push({ chunkId: c.id, sim });
    }
    if (scoredVec.length) {
      usedVector = true;
      scoredVec.sort((a, b) => b.sim - a.sim);
      scoredVec.slice(0, 80).forEach((item, idx) => {
        vecRank.set(item.chunkId, idx + 1);
        vecSimMap.set(item.chunkId, item.sim);
      });
    }
  } else {
    // 零配置模糊补位：应对轻微拼写偏差或未完全命中的短语
    const fuzzy: Array<{ chunkId: string; sim: number }> = [];
    for (const c of allChunks) {
      const sim = Math.max(
        charBigramCosine(q, c.title) * 1.1,
        charBigramCosine(q, c.content.slice(0, 360)),
      );
      if (sim >= 0.2) fuzzy.push({ chunkId: c.id, sim });
    }
    fuzzy.sort((a, b) => b.sim - a.sim);
    fuzzy.slice(0, 40).forEach((item, idx) => {
      vecRank.set(item.chunkId, idx + 1);
      vecSimMap.set(item.chunkId, item.sim);
    });
  }

  // 3. RRF 融合排序 + 类型与标题加权
  const candidateIds = new Set<string>([...ftsRank.keys(), ...vecRank.keys()]);
  const lowerQ = q.toLowerCase();
  const wFts = 1.0;
  const wVec = usedVector ? 1.25 : 0.4;

  const merged: SearchChunkHit[] = [];
  for (const id of candidateIds) {
    const c = chunkById.get(id);
    if (!c) continue;
    const rFts = ftsRank.get(id);
    const rVec = vecRank.get(id);
    // 零配置模式下：若精确 FTS 已有命中，则不让未命中词法的模糊噪音混进来稀释精确过滤；
    // 仅当 FTS 为空或标题/原文直接子串命中或高分模糊 (>= 0.34) 时放行
    if (!usedVector && !rFts) {
      if (ftsRank.size > 0) continue;
      const directSub = c.title.toLowerCase().includes(lowerQ) || c.content.toLowerCase().includes(lowerQ);
      if (!directSub && (vecSimMap.get(id) || 0) < 0.34) continue;
    }

    let score = 0;
    if (rFts) score += wFts / (RRF_K + rFts);
    if (rVec) score += wVec / (RRF_K + rVec);
    if (c.kind === 'memory') score *= 1.15;
    if (c.title.toLowerCase().includes(lowerQ)) score *= 1.25;

    let matchType: SearchChunkHit['matchType'] = 'fts';
    if (c.kind === 'memory') matchType = 'memory';
    else if (usedVector && rFts && rVec) matchType = 'hybrid';
    else if (usedVector && rVec && !rFts) matchType = 'vector';

    const sess = bySession.get(c.sessionId)?.session;
    merged.push({
      chunkId: c.id,
      sessionId: c.sessionId,
      sessionTitle: sess?.title || c.title || '新对话',
      nodeId: c.nodeId,
      kind: c.kind,
      role: c.role,
      snippet: extractBestSnippet(c.content, parsed.rawTerms, 88),
      content: c.content,
      score: Number(score.toFixed(6)),
      matchType,
      matchedTerms: parsed.rawTerms,
      updatedAt: sess?.updatedAt || c.updatedAt || 0,
    });
  }

  merged.sort((a, b) => (b.score - a.score) || (b.updatedAt - a.updatedAt));
  return { hits: merged.slice(0, limit), usedVector, rawTerms: parsed.rawTerms };
}

/** 侧栏会话搜索：按 RRF 相关度归并到会话级（带标题命中、最佳摘要、matchType 与跳转 hitNodeId） */
export async function searchSessionsHybrid(query: string) {
  const q = String(query || '').trim();
  if (!q) return [];
  const lowerQ = q.toLowerCase();
  const { hits, rawTerms } = await hybridSearchChunks(q, { limit: 40 });

  const bestBySession = new Map<string, {
    score: number;
    snippet?: string;
    hit?: 'title' | 'content';
    matchType: 'fts' | 'vector' | 'hybrid' | 'memory';
    hitNodeId: string | null;
    matchedTerms: string[];
  }>();

  // 先把标题直接命中的会话放进来（保证搜标题永远排在前列，即使空会话还没消息）
  for (const s of exportSessions() as SessionTree[]) {
    if (String(s.title || '').toLowerCase().includes(lowerQ)) {
      bestBySession.set(s.id, {
        score: 0.05,
        hit: 'title',
        matchType: 'fts',
        hitNodeId: null,
        matchedTerms: rawTerms,
      });
    }
  }

  for (const h of hits) {
    const prev = bestBySession.get(h.sessionId);
    if (!prev) {
      bestBySession.set(h.sessionId, {
        score: h.score,
        snippet: h.snippet,
        hit: 'content',
        matchType: h.matchType,
        hitNodeId: h.nodeId,
        matchedTerms: h.matchedTerms,
      });
    } else if (prev.hit === 'title') {
      // 标题命中 + 内容也命中：加分并附带最相关摘要与跳转锚点
      prev.score = Math.max(prev.score, h.score * 1.35);
      if (!prev.snippet) prev.snippet = h.snippet;
      if (!prev.hitNodeId && h.nodeId) prev.hitNodeId = h.nodeId;
      if (h.matchType === 'hybrid' || h.matchType === 'memory') prev.matchType = h.matchType;
    } else if (h.score > prev.score) {
      bestBySession.set(h.sessionId, {
        score: h.score,
        snippet: h.snippet,
        hit: 'content',
        matchType: h.matchType,
        hitNodeId: h.nodeId,
        matchedTerms: h.matchedTerms,
      });
    }
  }

  const out: Array<Record<string, unknown>> = [];
  for (const [sid, info] of bestBySession.entries()) {
    const s = getSession(sid);
    if (!s) continue;
    const active = pathOf(s);
    out.push({
      id: s.id,
      title: s.title,
      model: s.model,
      updatedAt: s.updatedAt,
      count: active.filter((n) => n.role === 'user').length,
      hermesId: s.hermesId || null,
      hit: info.hit,
      snippet: info.snippet,
      matchType: info.matchType,
      hitNodeId: info.hitNodeId,
      matchedTerms: info.matchedTerms,
      score: info.score,
    });
  }
  out.sort((a, b) => (Number(b.score || 0) - Number(a.score || 0)) || (Number(b.updatedAt || 0) - Number(a.updatedAt || 0)));
  return out;
}
