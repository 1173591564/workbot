/**
 * 跨会话主动 RAG 召回（默认关闭，用户点亮输入框「跨会话召回」开关后按轮生效）。
 *
 * 原则：
 *   1. 严格排除当前会话自身（excludeSessionId），避免重复回声当前上下文；
 *   2. 混合检索（FTS5 + 可选 Embedding + RRF）并优先纳入历史会话的结构化工作记忆；
 *   3. 严格控制注入预算（最多 3 条、总计 ≤ 1,800 字）并带最低相关度门槛，防无关历史污染；
 *   4. 向前端发射透明的 `recall` SSE 事件，所有引用均可点击跳回原会话核对。
 */
import { hybridSearchChunks } from './search.js';
import type { RecallItem } from './types.js';

const DEFAULT_LIMIT = 3;
const DEFAULT_MAX_CHARS = 1800;
const MIN_RRF_SCORE = 0.012;

export async function recallCrossSessionMemory(opts: {
  query: string;
  excludeSessionId?: string | null;
  limit?: number;
  maxChars?: number;
}): Promise<{ items: RecallItem[]; promptBlock: string }> {
  const q = String(opts.query || '').trim();
  if (q.length < 2) return { items: [], promptBlock: '' };

  const limit = Math.max(1, Math.min(6, opts.limit || DEFAULT_LIMIT));
  const maxChars = Math.max(400, Math.min(4000, opts.maxChars || DEFAULT_MAX_CHARS));

  const { hits } = await hybridSearchChunks(q, {
    limit: limit * 4,
    excludeSessionId: opts.excludeSessionId || null,
  });

  const picked: Array<{ item: RecallItem; rawContent: string }> = [];
  const seenSessions = new Set<string>();

  for (const h of hits) {
    if (h.score < MIN_RRF_SCORE) continue;
    // 每个历史会话优先取最高分 1 条，确保跨会话多样性
    if (seenSessions.has(h.sessionId)) continue;
    seenSessions.add(h.sessionId);
    picked.push({
      item: {
        chunkId: h.chunkId,
        sessionId: h.sessionId,
        sessionTitle: h.sessionTitle,
        nodeId: h.nodeId,
        kind: h.kind,
        snippet: h.snippet,
        score: h.score,
        matchType: h.matchType,
      },
      rawContent: h.content,
    });
    if (picked.length >= limit) break;
  }

  if (!picked.length) return { items: [], promptBlock: '' };

  const lines: string[] = [
    '【跨会话历史参考】以下是用户此前在其他对话中留下的高相关历史片段或工作记忆（仅供按需参考；若与当前对话的最新要求冲突，一律以当前对话为准）：',
  ];
  let budget = maxChars;
  const accepted: RecallItem[] = [];

  for (let i = 0; i < picked.length; i += 1) {
    const { item, rawContent } = picked[i];
    const kindLabel = item.kind === 'memory' ? '工作记忆' : '历史消息';
    const header = `\n[历史${i + 1} · 《${item.sessionTitle}》 · ${kindLabel}]\n`;
    const body = String(rawContent || item.snippet || '').trim();
    const room = budget - header.length;
    if (room < 60) break;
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
