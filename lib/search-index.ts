/**
 * 写穿透搜索索引维护（SQLite FTS5 + searchChunks 向量表 + 后台限流向量化）。
 *
 * 不变式：
 *   - 文本/FTS5 索引同步实时更新（毫秒级），新发的消息立即可搜；
 *   - 向量化走后台限流队列（每批 <= 16 块），绝不阻塞聊天流或服务启动；
 *   - 按 contentHash 去重：内容未变的块保留原向量，不重复花 Embedding 费用。
 */
import crypto from 'node:crypto';
import { getDb } from './orm/index.js';
import { errorMessage } from './errors.js';
import { chunkText, tokenizeForIndex } from './tokenizer.js';
import { activeEmbeddingKey, embeddingConfigured, embedTexts, encodeVector } from './embeddings.js';
import { formatWorkingMemoryForPrompt, hasMemoryContent, listSessionCheckpoints, onMemoryChange } from './memory.js';
import { exportSessions, getSession, onSessionChange } from './sessions.js';
import type { ChatNode, MemoryCheckpoint, SessionTree } from './types.js';

export interface StoredSearchChunk {
  id: string;
  sessionId: string;
  nodeId: string | null;
  kind: 'message' | 'memory' | 'surface';
  role: string | null;
  title: string;
  content: string;
  tokens: string;
  contentHash: string;
  vecModel: string | null;
  vecDim: number | null;
  vec: Uint8Array | null;
  updatedAt: number;
}

function hashOf(title: string, content: string): string {
  return crypto.createHash('sha256').update(`${title}\n${content}`).digest('hex').slice(0, 16);
}

function syncFtsRow(chunkId: string, sessionId: string, titleTok: string, contentTok: string): void {
  const db = getDb();
  if (db.kind !== 'sqlite' || !db.runRaw) return;
  try {
    db.runRaw('DELETE FROM search_fts WHERE chunk_id = ?', chunkId);
    db.runRaw(
      'INSERT INTO search_fts (chunk_id, session_id, title_tok, content_tok) VALUES (?, ?, ?, ?)',
      chunkId,
      sessionId,
      titleTok,
      contentTok,
    );
  } catch (err) {
    console.warn('[search-index] 同步 FTS5 行失败：', errorMessage(err));
  }
}

function deleteFtsByChunkId(chunkId: string): void {
  const db = getDb();
  if (db.kind !== 'sqlite' || !db.runRaw) return;
  try {
    db.runRaw('DELETE FROM search_fts WHERE chunk_id = ?', chunkId);
  } catch { /* ignore */ }
}

function deleteFtsBySessionId(sessionId: string): void {
  const db = getDb();
  if (db.kind !== 'sqlite' || !db.runRaw) return;
  try {
    db.runRaw('DELETE FROM search_fts WHERE session_id = ?', sessionId);
  } catch { /* ignore */ }
}

function upsertChunk(rec: {
  id: string;
  sessionId: string;
  nodeId: string | null;
  kind: 'message' | 'memory' | 'surface';
  role: string | null;
  title: string;
  content: string;
}): boolean {
  const db = getDb();
  const contentHash = hashOf(rec.title, rec.content);
  const existing = db.get('searchChunks', { id: rec.id }) as StoredSearchChunk | null;
  if (existing && existing.contentHash === contentHash && existing.tokens) {
    return false;
  }
  const titleTok = tokenizeForIndex(rec.title, 120);
  const contentTok = tokenizeForIndex(rec.content, 720);
  const tokens = titleTok ? `${titleTok} ${contentTok}` : contentTok;
  const preserveVec = existing && existing.contentHash === contentHash;
  db.upsert('searchChunks', {
    id: rec.id,
    sessionId: rec.sessionId,
    nodeId: rec.nodeId,
    kind: rec.kind,
    role: rec.role,
    title: rec.title,
    content: rec.content,
    tokens,
    contentHash,
    vecModel: preserveVec ? existing.vecModel : null,
    vecDim: preserveVec ? existing.vecDim : null,
    vec: preserveVec ? existing.vec : null,
    updatedAt: Date.now(),
  });
  syncFtsRow(rec.id, rec.sessionId, titleTok, contentTok);
  return true;
}

export function indexNode(sessionId: string, sessionTitle: string, node: ChatNode): number {
  const db = getDb();
  const text = String(node.content || '').trim();
  const parts = chunkText(text);
  const keepIds = new Set<string>();
  let changed = 0;

  for (let idx = 0; idx < parts.length; idx += 1) {
    const id = `${sessionId}:${node.id}:${idx}`;
    keepIds.add(id);
    if (upsertChunk({
      id,
      sessionId,
      nodeId: node.id,
      kind: 'message',
      role: node.role,
      title: sessionTitle || '新对话',
      content: parts[idx],
    })) {
      changed += 1;
    }
  }

  // 清理该节点因文本变短而多出来的旧分块
  const oldRows = db.all('searchChunks', { nodeId: node.id }) as StoredSearchChunk[];
  for (const r of oldRows) {
    if (r.kind === 'message' && !keepIds.has(r.id)) {
      db.delete('searchChunks', { id: r.id });
      deleteFtsByChunkId(r.id);
    }
  }

  if (changed > 0) scheduleVectorBackfill();
  return changed;
}

export function removeNodeChunks(nodeId: string): void {
  const db = getDb();
  const rows = db.all('searchChunks', { nodeId }) as StoredSearchChunk[];
  for (const r of rows) {
    db.delete('searchChunks', { id: r.id });
    deleteFtsByChunkId(r.id);
  }
}

export function removeSessionChunks(sessionId: string): void {
  const db = getDb();
  db.delete('searchChunks', { sessionId });
  deleteFtsBySessionId(sessionId);
}

export function indexMemoryCheckpoint(cp: MemoryCheckpoint, sessionTitle?: string): number {
  const db = getDb();
  const title = sessionTitle || getSession(cp.sessionId)?.title || '新对话';
  // 先清掉该会话旧的 memory chunk，确保始终只检索最新工作记忆
  const old = (db.all('searchChunks', { sessionId: cp.sessionId }) as StoredSearchChunk[])
    .filter((r) => r.kind === 'memory' && r.id !== `${cp.sessionId}:memory:${cp.id}`);
  for (const r of old) {
    db.delete('searchChunks', { id: r.id });
    deleteFtsByChunkId(r.id);
  }
  if (!hasMemoryContent(cp.memory)) {
    const cid = `${cp.sessionId}:memory:${cp.id}`;
    db.delete('searchChunks', { id: cid });
    deleteFtsByChunkId(cid);
    return 0;
  }
  const text = formatWorkingMemoryForPrompt(cp.memory, { title: '工作记忆' });
  const changed = upsertChunk({
    id: `${cp.sessionId}:memory:${cp.id}`,
    sessionId: cp.sessionId,
    nodeId: cp.watermarkNodeId || null,
    kind: 'memory',
    role: 'memory',
    title,
    content: text.slice(0, 2400),
  }) ? 1 : 0;
  if (changed > 0) scheduleVectorBackfill();
  return changed;
}

export function updateSessionTitleChunks(sessionId: string, newTitle: string): void {
  const db = getDb();
  const rows = db.all('searchChunks', { sessionId }) as StoredSearchChunk[];
  if (!rows.length) return;
  const titleTok = tokenizeForIndex(newTitle || '新对话', 120);
  db.transaction(() => {
    for (const r of rows) {
      if (r.title === newTitle) continue;
      const contentTok = tokenizeForIndex(r.content, 720);
      const tokens = titleTok ? `${titleTok} ${contentTok}` : contentTok;
      db.update('searchChunks', { id: r.id }, {
        title: newTitle,
        tokens,
        contentHash: hashOf(newTitle, r.content),
        updatedAt: Date.now(),
      });
      syncFtsRow(r.id, sessionId, titleTok, contentTok);
    }
  });
}

/** 启动补建或手动重建全部搜索索引（同步完成 FTS5，向量异步队列补全） */
export function backfillSearchIndex({ forceRebuild = false }: { forceRebuild?: boolean } = {}) {
  const db = getDb();
  const sessions = exportSessions() as SessionTree[];
  const liveSessionIds = new Set(sessions.map((s) => s.id));
  let indexedChunks = 0;

  db.transaction(() => {
    if (forceRebuild) {
      db.deleteAll('searchChunks');
      if (db.kind === 'sqlite' && db.runRaw) {
        try { db.runRaw('DELETE FROM search_fts'); } catch { /* ignore */ }
      }
    } else {
      // 清理已不存在会话的孤儿块
      const allExisting = db.all('searchChunks') as StoredSearchChunk[];
      for (const r of allExisting) {
        if (!liveSessionIds.has(r.sessionId)) {
          db.delete('searchChunks', { id: r.id });
          deleteFtsByChunkId(r.id);
        }
      }
    }

    for (const s of sessions) {
      for (const n of s.nodes || []) {
        if (!n.content || !n.content.trim()) continue;
        indexedChunks += indexNode(s.id, s.title || '新对话', n);
      }
      const cps = listSessionCheckpoints(s.id);
      if (cps.length) {
        indexedChunks += indexMemoryCheckpoint(cps[0], s.title || '新对话');
      }
    }
  });

  if (embeddingConfigured()) scheduleVectorBackfill();
  return {
    indexedChunks,
    ...getSearchIndexStatus(),
  };
}

/* ---------------- 后台限流向量化队列 ---------------- */

let vectorTimer: ReturnType<typeof setTimeout> | null = null;
let vectorInFlight: Promise<{ embedded: number; failed: number }> | null = null;

export function scheduleVectorBackfill(delayMs = 120): void {
  if (!embeddingConfigured()) return;
  if (vectorTimer) return;
  vectorTimer = setTimeout(() => {
    vectorTimer = null;
    void runVectorBackfillPass();
  }, delayMs);
  vectorTimer.unref?.();
}

/** 主动跑完一轮（或全部）待向量化分块；若后台已有在途批次，drainAll=true 会先等待其落盘再继续抽干 */
export async function runVectorBackfillPass({ drainAll = false }: { drainAll?: boolean } = {}): Promise<{ embedded: number; failed: number }> {
  if (!embeddingConfigured()) return { embedded: 0, failed: 0 };
  if (vectorInFlight) {
    const first = await vectorInFlight;
    if (!drainAll) return first;
  }
  const modelKey = activeEmbeddingKey();
  if (!modelKey) return { embedded: 0, failed: 0 };

  const task = (async () => {
    let embedded = 0;
    let failed = 0;
    for (;;) {
      const db = getDb();
      const rows = (db.all('searchChunks') as StoredSearchChunk[])
        .filter((r) => r.vecModel !== modelKey || !r.vec)
        .slice(0, 16);
      if (!rows.length) break;
      try {
        const inputs = rows.map((r) => `${r.title}\n${r.content}`.slice(0, 4000));
        const res = await embedTexts(inputs);
        db.transaction(() => {
          for (let i = 0; i < rows.length; i += 1) {
            db.update('searchChunks', { id: rows[i].id }, {
              vecModel: modelKey,
              vecDim: res.dim,
              vec: encodeVector(res.vectors[i]),
              updatedAt: Date.now(),
            });
          }
        });
        embedded += rows.length;
      } catch (err) {
        failed += rows.length;
        console.warn('[search-index] 后台向量化暂停：', errorMessage(err));
        break;
      }
      if (!drainAll) {
        // 检查是否还有剩余，让出事件循环后再排下一批
        const more = (getDb().all('searchChunks') as StoredSearchChunk[]).some((r) => r.vecModel !== modelKey || !r.vec);
        if (more) scheduleVectorBackfill(350);
        break;
      }
    }
    return { embedded, failed };
  })();

  vectorInFlight = task;
  try {
    return await task;
  } finally {
    if (vectorInFlight === task) vectorInFlight = null;
  }
}

export function getSearchIndexStatus() {
  const db = getDb();
  const rows = db.all('searchChunks') as StoredSearchChunk[];
  const modelKey = activeEmbeddingKey();
  const vectorized = modelKey
    ? rows.filter((r) => r.vecModel === modelKey && !!r.vec).length
    : 0;
  return {
    engine: db.kind === 'sqlite' ? 'sqlite-fts5' : 'file-bm25',
    totalChunks: rows.length,
    vectorizedChunks: vectorized,
    pendingVectors: modelKey ? Math.max(0, rows.length - vectorized) : 0,
    embeddingConfigured: embeddingConfigured(),
    embeddingModel: modelKey ? modelKey.split('|').slice(1).join('|') : '',
    indexing: !!vectorInFlight,
  };
}

let hooksInstalled = false;

/** 挂接 sessions / memory 写穿透钩子并执行启动增量补建 */
export function initSearchIndex(): void {
  if (!hooksInstalled) {
    hooksInstalled = true;
    onSessionChange((evt) => {
      try {
        if (evt.type === 'node_upsert') {
          indexNode(evt.sessionId, evt.title, evt.node);
        } else if (evt.type === 'nodes_removed') {
          for (const id of evt.nodeIds) removeNodeChunks(id);
        } else if (evt.type === 'session_deleted') {
          removeSessionChunks(evt.sessionId);
        } else if (evt.type === 'title_updated') {
          updateSessionTitleChunks(evt.sessionId, evt.title);
        } else if (evt.type === 'sessions_imported') {
          backfillSearchIndex({ forceRebuild: false });
        }
      } catch (err) {
        console.warn('[search-index] 写穿透更新失败：', errorMessage(err));
      }
    });
    onMemoryChange((cp) => {
      try {
        indexMemoryCheckpoint(cp);
      } catch (err) {
        console.warn('[search-index] 工作记忆索引失败：', errorMessage(err));
      }
    });
  }
  try {
    backfillSearchIndex({ forceRebuild: false });
  } catch (err) {
    console.warn('[search-index] 启动补建索引失败：', errorMessage(err));
  }
}
