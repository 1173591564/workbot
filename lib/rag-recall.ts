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
import { formatDateYmd } from './tokenizer.js';
import type { StoredSearchChunk } from './search-index.js';
import type { RecallItem } from './types.js';

const DEFAULT_LIMIT = 3;
const DEFAULT_MAX_CHARS = 2200;
const MIN_RRF_SCORE = 0.012;
/**
 * 经真模型实测校准（BAAI/bge-reranker-v2-m3）：
 *   中文假前提 8/8 均 ≤ 0.0055，LongMemEval 近义假前提 5/5 均 ≤ 0.0847；
 *   0.20 在保留 ≥ 2.3× 假前提安全边际的同时不误杀多跳/语义改写正例。
 */
const MIN_RERANK_SCORE = 0.20;

/** 判断单条候选是否跨过「防假前提误注入」的绝对置信门槛 */
function passesRecallGate(
  h: SearchChunkHit,
  ctx: { usedVector: boolean; usedRerank: boolean; contentTermCount: number },
): boolean {
  if (ctx.usedRerank) {
    return (h.rerankScore ?? 0) >= MIN_RERANK_SCORE;
  }
  if (h.score < MIN_RRF_SCORE) return false;

  if (ctx.usedVector) {
    // 语义通道（无 Reranker 时）：经真 bge-m3 实测，无关中文句子基线余弦在 0.39~0.49，
    // 正例 p50=0.665；卡 0.58 强向量或 0.45+词法佐证，既保零重合语义又不被假前提穿透
    if (h.vecSim >= 0.58) return true;
    if (h.vecSim >= 0.45 && h.lexCoverage >= 0.25) return true;
    if (h.strictHit || h.titleDirectMatch) return true;
    if (h.lexCoverage >= 0.38) return true;
    return false;
  }

  // 零配置 FTS5 通道：严格 AND 或标题直中直接放行；长问句宽松 OR 用规模无关的词法覆盖率门控（不依赖随库大小漂移的 BM25 绝对值）
  if (h.strictHit || h.titleDirectMatch) return true;
  if (ctx.contentTermCount <= 1) return h.lexCoverage > 0;
  return h.lexCoverage >= 0.25;
}

/** 懒加载同消息相邻分块（[idx-1, idx+1]），仅用于最终选中的 ≤ 3 条召回片段 */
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

  if (!neighbors.length) return base;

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
  return stitched;
}

export async function recallCrossSessionMemory(opts: {
  query: string;
  excludeSessionId?: string | null;
  limit?: number;
  maxChars?: number;
  useRerank?: boolean;
}): Promise<{ items: RecallItem[]; promptBlock: string }> {
  const q = String(opts.query || '').trim();
  if (q.length < 2) return { items: [], promptBlock: '' };

  const limit = Math.max(1, Math.min(6, opts.limit || DEFAULT_LIMIT));
  const maxChars = Math.max(400, Math.min(4000, opts.maxChars || DEFAULT_MAX_CHARS));

  const { hits, usedVector, usedRerank, contentTermCount } = await hybridSearchChunks(q, {
    limit: Math.max(limit * 5, 16),
    excludeSessionId: opts.excludeSessionId || null,
    useRerank: opts.useRerank,
  });

  const picked: Array<{ item: RecallItem; hit: SearchChunkHit }> = [];
  const seenSessions = new Set<string>();

  for (const h of hits) {
    if (!passesRecallGate(h, { usedVector, usedRerank, contentTermCount })) continue;
    // 每个历史会话优先取最高分 1 条，确保跨会话多样性（知识演进新旧两会话天然各自独立入选）
    if (seenSessions.has(h.sessionId)) continue;
    seenSessions.add(h.sessionId);
    const sourceDate = h.sourceDate || formatDateYmd(h.sourceCreatedAt || h.updatedAt);
    picked.push({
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
    if (picked.length >= limit) break;
  }

  if (!picked.length) return { items: [], promptBlock: '' };

  const lines: string[] = [
    '【跨会话历史参考】以下是用户此前在其他对话中留下的高相关历史片段或工作记忆（每条均标明记录日期；若不同日期的记录存在偏好、预算或方案变更，请优先采信较新日期的决定；若与当前对话的最新要求冲突，一律以当前对话为准）：',
  ];
  let budget = maxChars;
  const accepted: RecallItem[] = [];

  for (let i = 0; i < picked.length; i += 1) {
    const { item, hit } = picked[i];
    const kindLabel = item.kind === 'memory' ? '工作记忆' : '历史消息';
    const dateTag = item.sourceDate ? `[${item.sourceDate}] ` : '';
    const secTag = item.section && item.section !== '工作记忆' ? ` · ${item.section}` : '';
    const header = `\n[历史${i + 1} · ${dateTag}《${item.sessionTitle}》${secTag} · ${kindLabel}]\n`;
    const room = budget - header.length;
    if (room < 60) break;
    const stitched = stitchAdjacentChunks(hit, Math.min(room, 920));
    const body = String(stitched || item.snippet || '').trim();
    const clipped = body.length > room ? `${body.slice(0, room - 1)}…` : body;
    lines.push(`${header}${clipped}`);
    budget -= header.length + clipped.length;
    accepted.push(item);
  }

  return {
    items: accepted,
    promptBlock: accepted.length ? lines.join('') : '',
  };
}
