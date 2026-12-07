/**
 * 跨会话主动 RAG 召回（Retrieval v2：显式日期标注 + 邻块扩展 + 校准拒答门控）。
 *
 * 原则：
 *   1. 严格排除当前会话自身（excludeSessionId），避免重复回声当前上下文；
 *   2. 混合检索（FTS5 + 可选 Int8 向量池 + 可选 Cross-Encoder Reranker）并优先纳入工作记忆；
 *   3. 严格拒答控噪：启用 Reranker 时卡绝对相关性分 `>= 0.20`（经 37k 真库帕累托实测校准）；未启用时按词法覆盖率/语义置信度过滤假前提；
 *   4. 时间中立排序 + 每条注入片段强制标注精确日期 `[YYYY-MM-DD]`，由大模型自主比对新旧日期消解知识变更；
 *   5. 超长消息多块命中时懒加载 `[chunkIndex - 1, chunkIndex + 1]` 邻块拼补上下文，防止跨块丢操作步骤；
 *   6. 向前端发射透明的 `recall` SSE 事件（含日期与精排标记），所有引用均可点击跳回原会话核对。
 */
import { getDb } from './orm/index.js';
import { hybridSearchChunks, type SearchChunkHit } from './search.js';
import { getSession, pathOf } from './sessions.js';
import { formatDateYmd } from './tokenizer.js';
import type { StoredSearchChunk } from './search-index.js';
import type { RecallItem } from './types.js';

const DEFAULT_LIMIT = 3;
const AGGREGATION_LIMIT = 7;
const DEFAULT_MAX_CHARS = 2800;
const AGGREGATION_MAX_CHARS = 3800;
const MIN_RRF_SCORE = 0.012;
/**
 * 经真模型实测校准（BAAI/bge-reranker-v2-m3）：
 *   中文假前提 8/8 均 ≤ 0.0055，LongMemEval 近义假前提 5/5 均 ≤ 0.0847；
 *   0.20 在保留 ≥ 2.3× 假前提安全边际的同时不误杀多跳/语义改写正例。
 */
const MIN_RERANK_SCORE = 0.20;

const AGGREGATION_RE =
  /(?:一共|总共|合计|总计|累计|多少次|几次|多少天|几天|多少个|几个|几种|多少种|多少钱|花[了过]多少|盘点|汇总|列举|统计|有哪些|都有哪些|所有.*(?:记录|历史|之前|过去|买过|去过|做过))|\b(?:how many|how much|total|combined|in total|altogether|count of|list all|all the .* i )\b/i;

const MULTI_HOP_RE =
  /(?:前一天|后一天|那天之前|那天之后|相比之前|对比之前|两次.*对比|分别.*哪个先|先.*还是先|哪次更|先后顺序|时间顺序|时间线|按时间|最早|最晚|从早到晚|从晚到早|排[个一下]*序|依次|哪[个次件]更[早晚先后])|\b(?:day before|day after|before i had|after i |which .* first|compare .* previous|between .* and |order\s+of|chronological|timeline|earliest|latest|first\s+to\s+last|last\s+to\s+first|in\s+order)\b/i;

export interface RecallDiagnostics {
  rawHitCount: number;
  rawTopVecSim: number;
  strongVecSessions: number;
  maxRerankScore: number;
  usedVector: boolean;
  usedRerank: boolean;
}

/**
 * 信号驱动的自适应放缩判断（零额外查询）：
 * 当单轮 Stage 0 被 QA Reranker 0.20 绝对门槛挡空（items=0），但粗排分布呈现出明显的强语义候选或跨会话分散信号时，
 * 自动升级到 Agentic 多步核查，彻底消除手写正则漏判导致的检索断崖，同时保持低相关假前提零多余开销。
 */
export function shouldEscalateFromStage0(diag?: RecallDiagnostics | null): boolean {
  if (!diag || !diag.usedVector || !diag.usedRerank || diag.rawHitCount === 0) return false;
  if (diag.maxRerankScore >= 0.10) return true;
  if (diag.rawTopVecSim >= 0.62 && diag.maxRerankScore >= 0.005) return true;
  if (diag.strongVecSessions >= 3 && diag.maxRerankScore >= 0.002) return true;
  return false;
}

/** 检测是否为跨会话计数/盘点/聚合类问句（需更大 Top-K 与局部线索门控放宽） */
export function isAggregationQuery(query: string): boolean {
  return AGGREGATION_RE.test(String(query || ''));
}

/** 检测是否需要多步 Agentic 深度检索（跨会话聚合盘点或两跳链式推理） */
export function isComplexHistoryQuery(query: string): boolean {
  const q = String(query || '').trim();
  if (q.length < 4) return false;
  return AGGREGATION_RE.test(q) || MULTI_HOP_RE.test(q);
}

/** 零 LLM 中英相对时间窗解析（对起始日期默认给 +7 天宽松缓冲防边界漏召回） */
export function parseTemporalWindow(query: string, nowMs = Date.now()): { dateFrom: string; dateTo: string } {
  const q = String(query || '').toLowerCase();
  const dayMs = 86_400_000;
  let lookbackDays = 0;

  if (/(?:最近|过去|近)(?:两|2)周|\b(?:past|last)\s+(?:two|2)\s+weeks?\b/.test(q)) lookbackDays = 21;
  else if (/(?:上周|最近一周|过去一周|近一周)|\b(?:past|last)\s+week\b/.test(q)) lookbackDays = 14;
  else if (/(?:最近|过去|近)(?:三|3)周|\b(?:past|last)\s+(?:three|3)\s+weeks?\b/.test(q)) lookbackDays = 28;
  else if (/(?:上个月|最近一个月|过去一个月|近一个月|上月)|\b(?:past|last)\s+month\b/.test(q)) lookbackDays = 40;
  else if (/(?:最近|过去|近)(?:两|2)个月|\b(?:past|last)\s+(?:two|2)\s+months?\b/.test(q)) lookbackDays = 70;
  else if (/(?:最近|过去|近)(?:几|三|3)个月|\b(?:past|last)\s+(?:few|several|three|3)\s+months?\b/.test(q)) lookbackDays = 105;
  else if (/(?:今年以来|今年内|今年|去年至今)|\b(?:this|past|last)\s+year\b|\bsince\s+the\s+start\s+of\s+the\s+year\b/.test(q)) lookbackDays = 380;

  const zhDays = q.match(/(?:最近|过去|近)\s*(\d+)\s*天/);
  const enDays = q.match(/\b(?:past|last)\s+(\d+)\s+days?\b/);
  const zhMonths = q.match(/(?:最近|过去|近)\s*(\d+)\s*个月/);
  const enMonths = q.match(/\b(?:past|last)\s+(\d+)\s+months?\b/);
  if (zhDays) lookbackDays = Math.min(400, Number(zhDays[1]) + 7);
  else if (enDays) lookbackDays = Math.min(400, Number(enDays[1]) + 7);
  else if (zhMonths) lookbackDays = Math.min(400, Number(zhMonths[1]) * 31 + 7);
  else if (enMonths) lookbackDays = Math.min(400, Number(enMonths[1]) * 31 + 7);

  if (!lookbackDays || !Number.isFinite(nowMs) || nowMs <= 0) return { dateFrom: '', dateTo: '' };
  return {
    dateFrom: formatDateYmd(nowMs - lookbackDays * dayMs),
    dateTo: formatDateYmd(nowMs + 2 * dayMs),
  };
}

/** 判断单条候选是否跨过「防假前提误注入」的绝对置信门槛 */
function passesRecallGate(
  h: SearchChunkHit,
  ctx: { usedVector: boolean; usedRerank: boolean; contentTermCount: number; aggregation?: boolean },
): boolean {
  if (ctx.usedRerank) {
    const rr = h.rerankScore ?? 0;
    if (rr >= MIN_RERANK_SCORE) return true;
    // 37k 实测证明：聚合盘点类问句的局部碎片线索在 QA Reranker 下的绝对分中位数仅 ~0.007（相对排序准确，绝对分偏低），
    // 故对聚合类问句补一条强语义向量底线放行，避免 0.20 一刀切误杀 89% 的跨会话计数证据
    if (ctx.aggregation && ctx.usedVector && h.vecSim >= 0.48 && rr >= 0.0005) return true;
    return false;
  }
  if (h.score < MIN_RRF_SCORE) return false;

  if (ctx.usedVector) {
    // 语义通道（无 Reranker 时）：经真 bge-m3 实测，无关中文句子基线余弦在 0.39~0.49，
    // 正例 p50=0.665；卡 0.58 强向量或 0.45+词法佐证，既保零重合语义又不被假前提穿透
    if (h.vecSim >= 0.58) return true;
    if (h.vecSim >= 0.45 && h.lexCoverage >= 0.25) return true;
    if (ctx.aggregation && h.vecSim >= 0.50) return true;
    if (h.strictHit || h.titleDirectMatch) return true;
    if (h.lexCoverage >= 0.38) return true;
    return false;
  }

  // 零配置 FTS5 通道：严格 AND 或标题直中直接放行；长问句宽松 OR 用规模无关的词法覆盖率门控（不依赖随库大小漂移的 BM25 绝对值）
  if (h.strictHit || h.titleDirectMatch) return true;
  if (ctx.contentTermCount <= 1) return h.lexCoverage > 0;
  return h.lexCoverage >= 0.25;
}

/** 懒加载同消息相邻分块（[idx-1, idx+1]）并附带跨节点「问答对」上下文（user ↔ paired assistant） */
function stitchAdjacentChunks(hit: SearchChunkHit, maxTotalChars: number): string {
  const base = String(hit.content || '').trim();
  if (hit.kind !== 'message' || !hit.nodeId || maxTotalChars <= base.length + 60) {
    return base;
  }

  const db = getDb();
  const prevIdx = hit.chunkIndex - 1;
  const nextIdx = hit.chunkIndex + 1;
  let neighbors: Array<{ chunkIndex: number; content: string }> = [];

  if (db.kind === 'sqlite' && db.queryRaw) {
    // 刻意不在 WHERE 中写 kind = 'message'：避免无 ANALYZE 统计的 SQLite 误选低基数索引 searchChunks_kind 触发全表扫描，
    // 强制走 searchChunks_nodeId 索引并在内存中过滤最多 2 条邻块
    const rows = db.queryRaw(
      `SELECT chunkIndex, kind, content FROM searchChunks
       WHERE nodeId = ? AND chunkIndex IN (?, ?)`,
      hit.nodeId,
      prevIdx,
      nextIdx,
    ) as Array<{ chunkIndex: number; kind: string; content: string }>;
    neighbors = rows
      .filter((r) => r.kind === 'message')
      .map((r) => ({ chunkIndex: Number(r.chunkIndex), content: String(r.content || '') }))
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
  } else {
    const rows = (db.all('searchChunks', { nodeId: hit.nodeId }) as StoredSearchChunk[])
      .filter((r) => r.kind === 'message' && (r.chunkIndex === prevIdx || r.chunkIndex === nextIdx))
      .sort((a, b) => Number(a.chunkIndex ?? 0) - Number(b.chunkIndex ?? 0));
    neighbors = rows.map((r) => ({ chunkIndex: Number(r.chunkIndex ?? 0), content: String(r.content || '') }));
  }

  let stitched = base;
  const nextChunk = neighbors.find((n) => n.chunkIndex === nextIdx)?.content.trim();
  if (nextChunk) {
    // 优先向后延展（触发条件常在块尾，结论/步骤在下一块开头）
    const room = Math.min(320, maxTotalChars - stitched.length - 2);
    if (room > 40) {
      // 去掉重叠加接的头部重复片段（最长查 80 字）
      let cleanedNext = nextChunk;
      const probeLen = Math.min(40, stitched.length, cleanedNext.length);
      if (probeLen >= 12) {
        const tailProbe = stitched.slice(-80);
        const dupAt = tailProbe.indexOf(cleanedNext.slice(0, probeLen));
        if (dupAt >= 0) {
          const overlapLen = tailProbe.length - dupAt;
          if (overlapLen < cleanedNext.length) cleanedNext = cleanedNext.slice(overlapLen).trim();
        }
      }
      if (cleanedNext) {
        const ext = cleanedNext.length > room ? `${cleanedNext.slice(0, room - 1)}…` : cleanedNext;
        stitched = `${stitched}\n${ext}`;
      }
    }
  }

  // 跨节点问答对拼补：真实人机对话以 user → assistant 成对展开，
  // 命中提问节点时补紧邻助手回复（防“只看见当年提问却丢失答案”），命中助手回复时补触发它的提问前提
  const sess = getSession(hit.sessionId);
  if (sess) {
    const nodes = pathOf(sess);
    const nodeIdx = nodes.findIndex((n) => n.id === hit.nodeId);
    if (nodeIdx >= 0) {
      if (hit.role === 'user') {
        const replyNode = nodes[nodeIdx + 1];
        const replyText = replyNode && replyNode.role === 'assistant' ? String(replyNode.content || '').trim() : '';
        const room = maxTotalChars - stitched.length - 10;
        if (replyText && room >= 80) {
          const clippedReply = replyText.length > room ? `${replyText.slice(0, room - 1)}…` : replyText;
          stitched = `${stitched}\n[助手回复] ${clippedReply}`;
        }
      } else if (hit.role === 'assistant') {
        const askNode = nodes[nodeIdx - 1];
        const askText = askNode && askNode.role === 'user' ? String(askNode.content || '').trim() : '';
        const askBudget = Math.min(240, Math.floor(maxTotalChars * 0.28), maxTotalChars - stitched.length - 16);
        if (askText && askBudget >= 40) {
          const clippedAsk = askText.length > askBudget ? `${askText.slice(0, askBudget - 1)}…` : askText;
          stitched = `[用户提问] ${clippedAsk}\n[助手回复] ${stitched}`;
        }
      }
    }
  }

  return stitched;
}

function buildRecallDiagnostics(res: Awaited<ReturnType<typeof hybridSearchChunks>>): RecallDiagnostics {
  let rawTopVecSim = 0;
  let maxRerankScore = 0;
  const strongSess = new Set<string>();
  for (const h of res.hits) {
    if (h.vecSim > rawTopVecSim) rawTopVecSim = h.vecSim;
    if (h.vecSim >= 0.56) strongSess.add(h.sessionId);
    if ((h.rerankScore ?? 0) > maxRerankScore) maxRerankScore = h.rerankScore ?? 0;
  }
  return {
    rawHitCount: res.hits.length,
    rawTopVecSim: Number(rawTopVecSim.toFixed(4)),
    strongVecSessions: strongSess.size,
    maxRerankScore: Number(maxRerankScore.toFixed(4)),
    usedVector: res.usedVector,
    usedRerank: res.usedRerank,
  };
}

export async function recallCrossSessionMemory(opts: {
  query: string;
  excludeSessionId?: string | null;
  limit?: number;
  maxChars?: number;
  useRerank?: boolean;
  dateFrom?: string | null;
  dateTo?: string | null;
  nowMs?: number;
}): Promise<{ items: RecallItem[]; promptBlock: string; stats?: RecallDiagnostics }> {
  const q = String(opts.query || '').trim();
  if (q.length < 2) return { items: [], promptBlock: '' };

  const aggregation = isAggregationQuery(q);
  const defaultLim = aggregation ? AGGREGATION_LIMIT : DEFAULT_LIMIT;
  const limit = Math.max(1, Math.min(10, opts.limit || defaultLim));
  const defaultMaxChars = aggregation ? AGGREGATION_MAX_CHARS : DEFAULT_MAX_CHARS;
  const maxChars = Math.max(400, Math.min(5400, opts.maxChars || defaultMaxChars));

  const autoWindow = !opts.dateFrom && !opts.dateTo ? parseTemporalWindow(q, opts.nowMs) : { dateFrom: '', dateTo: '' };
  const dateFrom = opts.dateFrom || autoWindow.dateFrom || null;
  const dateTo = opts.dateTo || autoWindow.dateTo || null;

  const runSearch = (df: string | null, dt: string | null) =>
    hybridSearchChunks(q, {
      limit: Math.max(limit * 5, 24),
      excludeSessionId: opts.excludeSessionId || null,
      useRerank: opts.useRerank,
      dateFrom: df,
      dateTo: dt,
    });

  const collectPicked = (res: Awaited<ReturnType<typeof hybridSearchChunks>>) => {
    const out: Array<{ item: RecallItem; hit: SearchChunkHit; extraHit?: SearchChunkHit }> = [];
    const seenSessions = new Set<string>();
    let top1NodesOrder: Map<string, number> | null = null;
    for (const h of res.hits) {
      if (!passesRecallGate(h, {
        usedVector: res.usedVector,
        usedRerank: res.usedRerank,
        contentTermCount: res.contentTermCount,
        aggregation,
      })) continue;

      if (seenSessions.has(h.sessionId)) {
        // 信号驱动的同会话高分多块合并：Top-1 会话若存在第二条独立高置信命中（如同一场对话里的初稿→修订终版），
        // 在不挤占跨会话多样性名额的前提下并入同一条目，避免硬去重丢失会话内演进
        if (
          out.length > 0 &&
          out[0].hit.sessionId === h.sessionId &&
          !out[0].extraHit &&
          h.kind === 'message' &&
          h.nodeId &&
          h.nodeId !== out[0].hit.nodeId
        ) {
          const strongExtra = res.usedRerank
            ? (h.rerankScore ?? 0) >= 0.45
            : (h.strictHit || h.vecSim >= 0.65);
          if (strongExtra) {
            if (!top1NodesOrder) {
              top1NodesOrder = new Map();
              const s = getSession(h.sessionId);
              if (s) pathOf(s).forEach((n, idx) => top1NodesOrder!.set(n.id, idx));
            }
            const idxA = out[0].hit.nodeId ? top1NodesOrder.get(out[0].hit.nodeId) : undefined;
            const idxB = top1NodesOrder.get(h.nodeId);
            const alreadyPaired = idxA !== undefined && idxB !== undefined && Math.abs(idxA - idxB) === 1;
            if (!alreadyPaired) out[0].extraHit = h;
          }
        }
        continue;
      }

      if (out.length >= limit) continue;
      seenSessions.add(h.sessionId);
      const sourceDate = h.sourceDate || formatDateYmd(h.sourceCreatedAt || h.updatedAt);
      out.push({
        item: {
          chunkId: h.chunkId,
          sessionId: h.sessionId,
          sessionTitle: h.sessionTitle,
          nodeId: h.nodeId,
          kind: h.kind,
          snippet: h.snippet,
          score: h.reranked && h.rerankScore !== undefined ? h.rerankScore : h.score,
          matchType: h.matchType,
          sourceDate: sourceDate || undefined,
          section: h.section || undefined,
          reranked: h.reranked || undefined,
          rerankScore: h.rerankScore,
        },
        hit: h,
      });
    }
    return out;
  };

  const firstRes = await runSearch(dateFrom, dateTo);
  let stats = buildRecallDiagnostics(firstRes);
  let picked = collectPicked(firstRes);
  // 若自动时间窗过滤过严导致召回不足 2 条，自动回退无时间窗补全（严防边界日期误漏）
  if ((dateFrom || dateTo) && !opts.dateFrom && !opts.dateTo && picked.length < Math.min(2, limit)) {
    const broadRes = await runSearch(null, null);
    const broadStats = buildRecallDiagnostics(broadRes);
    stats = {
      rawHitCount: Math.max(stats.rawHitCount, broadStats.rawHitCount),
      rawTopVecSim: Math.max(stats.rawTopVecSim, broadStats.rawTopVecSim),
      strongVecSessions: Math.max(stats.strongVecSessions, broadStats.strongVecSessions),
      maxRerankScore: Math.max(stats.maxRerankScore, broadStats.maxRerankScore),
      usedVector: stats.usedVector || broadStats.usedVector,
      usedRerank: stats.usedRerank || broadStats.usedRerank,
    };
    const broadPicked = collectPicked(broadRes);
    const seen = new Set(picked.map((p) => p.item.sessionId));
    for (const bp of broadPicked) {
      if (seen.has(bp.item.sessionId)) continue;
      seen.add(bp.item.sessionId);
      picked.push(bp);
      if (picked.length >= limit) break;
    }
  }

  if (!picked.length) return { items: [], promptBlock: '', stats };

  const lines: string[] = [
    '【跨会话历史参考】以下是用户此前在其他对话中留下的高相关历史片段或工作记忆（每条均标明记录日期；若不同日期的记录存在偏好、预算或方案变更，请优先采信较新日期的决定；若与当前对话的最新要求冲突，一律以当前对话为准）：',
  ];
  let budget = maxChars;
  const accepted: RecallItem[] = [];

  for (let i = 0; i < picked.length; i += 1) {
    const { item, hit, extraHit } = picked[i];
    const kindLabel = item.kind === 'memory' ? '工作记忆' : '历史消息';
    const dateTag = item.sourceDate ? `[${item.sourceDate}] ` : '';
    const secTag = item.section && item.section !== '工作记忆' ? ` · ${item.section}` : '';
    const header = `\n[历史${i + 1} · ${dateTag}《${item.sessionTitle}》${secTag} · ${kindLabel}]\n`;
    const room = budget - header.length;
    if (room < 60) break;

    let body = '';
    if (extraHit) {
      const s = getSession(hit.sessionId);
      const orderMap = new Map<string, number>();
      if (s) pathOf(s).forEach((n, idx) => orderMap.set(n.id, idx));
      const pair = [hit, extraHit].sort((a, b) => {
        const ia = a.nodeId ? (orderMap.get(a.nodeId) ?? 0) : 0;
        const ib = b.nodeId ? (orderMap.get(b.nodeId) ?? 0) : 0;
        return ia - ib;
      });
      const halfBudget = Math.min(Math.floor((room - 8) / 2), 900);
      const p1 = stitchAdjacentChunks(pair[0], halfBudget).trim();
      const p2 = stitchAdjacentChunks(pair[1], Math.min(room - p1.length - 6, 950)).trim();
      body = [p1, p2].filter(Boolean).join('\n---\n');
    } else {
      body = String(stitchAdjacentChunks(hit, Math.min(room, 1200)) || item.snippet || '').trim();
    }

    const clipped = body.length > room ? `${body.slice(0, room - 1)}…` : body;
    lines.push(`${header}${clipped}`);
    budget -= header.length + clipped.length;
    accepted.push(item);
  }

  return {
    items: accepted,
    promptBlock: accepted.length ? lines.join('') : '',
    stats,
  };
}
