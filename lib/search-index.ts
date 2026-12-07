/**
 * 写穿透搜索索引维护（SQLite FTS5 + Int8 向量池 + 活跃分支列 + 后台 O(N) 限流向量化）。
 *
 * Retrieval v2 不变式：
 *   - 文本/FTS5 索引同步实时更新（毫秒级），每块拼装 Contextual Prefix（标题·日期·章节）并
 *     使用 1600 两阶段分词与 128 块章节分块，彻底消除长文尾段与块尾失明；
 *   - `isActive` 与 `vectorSlab` 随会话 `branch_changed` 同步写穿透，隐藏旧分支永不泄出；
 *   - 向量化按对称 Int8 量化落盘（体积 -75%）并同步更新内存连续向量池，SQLite 下走索引分批查询
 *     彻底消除旧版每 16 块全表扫描的 O(N²) 瓶颈。
 */
import crypto from 'node:crypto';
import { getDb } from './orm/index.js';
import { errorMessage } from './errors.js';
import { buildContextualPrefix, chunkTextWithMeta, tokenizeForIndex } from './tokenizer.js';
import { activeEmbeddingKey, embeddingConfigured, embedTexts, quantizeInt8 } from './embeddings.js';
import { getRerankConfig, rerankConfigured } from './reranker.js';
import { vectorSlab } from './vector-slab.js';
import { formatWorkingMemoryForPrompt, hasMemoryContent, listSessionCheckpoints, onMemoryChange } from './memory.js';
import { exportSessions, getSession, onSessionChange, pathOf } from './sessions.js';
import type { ChatNode, MemoryCheckpoint, SessionTree } from './types.js';

const INDEX_FORMAT_VERSION = 'v2';

export interface StoredSearchChunk {
  id: string;
  sessionId: string;
  nodeId: string | null;
  kind: 'message' | 'memory' | 'surface';
  role: string | null;
  title: string;
  section?: string | null;
  chunkIndex?: number | null;
  sourceCreatedAt?: number | null;
  isActive?: boolean | number | null;
  content: string;
  tokens: string;
  contentHash: string;
  vecModel: string | null;
  vecDim: number | null;
  vecCodec?: string | null;
  vecScale?: number | null;
  vec: Uint8Array | null;
  updatedAt: number;
}

function hashOf(title: string, section: string, content: string): string {
  return crypto
    .createHash('sha256')
    .update(`${INDEX_FORMAT_VERSION}\n${title}\n${section}\n${content}`)
    .digest('hex')
    .slice(0, 16);
}

function getChunkRowId(chunkId: string): number | null {
  const db = getDb();
  if (db.kind !== 'sqlite' || !db.queryRaw) return null;
  const rows = db.queryRaw('SELECT rowid FROM searchChunks WHERE id = ? LIMIT 1', chunkId) as Array<{ rowid: number }>;
  return rows.length && typeof rows[0].rowid === 'number' ? rows[0].rowid : null;
}

function syncFtsRow(
  chunkId: string,
  sessionId: string,
  titleTok: string,
  contentTok: string,
  opts?: { isNew?: boolean },
): void {
  const db = getDb();
  if (db.kind !== 'sqlite' || !db.runRaw || !db.queryRaw) return;
  try {
    const rowid = getChunkRowId(chunkId);
    if (!opts?.isNew) {
      if (rowid !== null) {
        const aligned = db.queryRaw('SELECT 1 FROM search_fts WHERE rowid = ? AND chunk_id = ? LIMIT 1', rowid, chunkId) as unknown[];
        if (aligned.length) db.runRaw('DELETE FROM search_fts WHERE rowid = ?', rowid);
        else db.runRaw('DELETE FROM search_fts WHERE chunk_id = ?', chunkId);
      } else {
        db.runRaw('DELETE FROM search_fts WHERE chunk_id = ?', chunkId);
      }
    }
    if (rowid !== null) {
      // 若老 v3 库中该 rowid 已被错位行占用，退回自增 rowid 避免主键冲突
      const occupied = db.queryRaw('SELECT 1 FROM search_fts WHERE rowid = ? LIMIT 1', rowid) as unknown[];
      if (!occupied.length) {
        db.runRaw(
          'INSERT INTO search_fts (rowid, chunk_id, session_id, title_tok, content_tok) VALUES (?, ?, ?, ?, ?)',
          rowid,
          chunkId,
          sessionId,
          titleTok,
          contentTok,
        );
        return;
      }
    }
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

function deleteFtsByChunkId(chunkId: string, knownRowId?: number | null): void {
  const db = getDb();
  if (db.kind !== 'sqlite' || !db.runRaw || !db.queryRaw) return;
  try {
    const rowid = knownRowId !== undefined ? knownRowId : getChunkRowId(chunkId);
    if (rowid !== null) {
      const aligned = db.queryRaw('SELECT 1 FROM search_fts WHERE rowid = ? AND chunk_id = ? LIMIT 1', rowid, chunkId) as unknown[];
      if (aligned.length) {
        db.runRaw('DELETE FROM search_fts WHERE rowid = ?', rowid);
        return;
      }
    }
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
  section: string;
  chunkIndex: number;
  sourceCreatedAt: number;
  isActive: boolean;
  content: string;
  skipLookup?: boolean;
}): boolean {
  const db = getDb();
  const contentHash = hashOf(rec.title, rec.section, rec.content);
  const existing = rec.skipLookup ? null : (db.get('searchChunks', { id: rec.id }) as StoredSearchChunk | null);
  if (existing && existing.contentHash === contentHash && existing.tokens) {
    const prevActive = existing.isActive !== false && existing.isActive !== 0;
    const prevSourceTs = Number(existing.sourceCreatedAt || 0);
    if (prevActive !== rec.isActive || (rec.sourceCreatedAt > 0 && prevSourceTs !== rec.sourceCreatedAt)) {
      db.update('searchChunks', { id: rec.id }, {
        isActive: rec.isActive,
        sourceCreatedAt: rec.sourceCreatedAt,
      });
    }
    return false;
  }

  const ctxPrefix = buildContextualPrefix({
    title: rec.title,
    section: rec.section,
    sourceCreatedAt: rec.sourceCreatedAt,
  });
  const textForTokens = ctxPrefix ? `${ctxPrefix}\n${rec.content}` : rec.content;
  const titleTok = tokenizeForIndex(rec.title, 160);
  const contentTok = tokenizeForIndex(textForTokens, 1600);
  const tokens = titleTok ? `${titleTok} ${contentTok}` : contentTok;
  const preserveVec = !!(existing && existing.contentHash === contentHash && existing.vec);

  db.upsert('searchChunks', {
    id: rec.id,
    sessionId: rec.sessionId,
    nodeId: rec.nodeId,
    kind: rec.kind,
    role: rec.role,
    title: rec.title,
    section: rec.section || null,
    chunkIndex: rec.chunkIndex,
    sourceCreatedAt: rec.sourceCreatedAt,
    isActive: rec.isActive,
    content: rec.content,
    tokens,
    contentHash,
    vecModel: preserveVec ? existing.vecModel : null,
    vecDim: preserveVec ? existing.vecDim : null,
    vecCodec: preserveVec ? (existing.vecCodec || 'f32') : null,
    vecScale: preserveVec ? (existing.vecScale ?? null) : null,
    vec: preserveVec ? existing.vec : null,
    updatedAt: Date.now(),
  });
  syncFtsRow(rec.id, rec.sessionId, titleTok, contentTok, { isNew: !existing });
  if (!preserveVec) vectorSlab.removeSlot(rec.id);
  return true;
}

export function indexNode(
  sessionId: string,
  sessionTitle: string,
  node: ChatNode,
  opts?: { isActive?: boolean; skipLookup?: boolean },
): number {
  const db = getDb();
  const text = String(node.content || '').trim();
  const parts = chunkTextWithMeta(text, 560, 80, 128);
  const keepIds = new Set<string>();
  const isActive = opts?.isActive ?? true;
  const sourceCreatedAt = Number(node.createdAt || 0) || Date.now();
  let changed = 0;

  for (let idx = 0; idx < parts.length; idx += 1) {
    const part = parts[idx];
    const id = `${sessionId}:${node.id}:${part.chunkIndex}`;
    keepIds.add(id);
    if (upsertChunk({
      id,
      sessionId,
      nodeId: node.id,
      kind: 'message',
      role: node.role,
      title: sessionTitle || '新对话',
      section: part.section,
      chunkIndex: part.chunkIndex,
      sourceCreatedAt,
      isActive,
      content: part.content,
      skipLookup: opts?.skipLookup,
    })) {
      changed += 1;
    }
  }

  // 清理该节点因文本变短而多出来的旧分块（全量清空重建时跳过）
  if (!opts?.skipLookup) {
    const oldRows = db.all('searchChunks', { nodeId: node.id }) as StoredSearchChunk[];
    for (const r of oldRows) {
      if (r.kind === 'message' && !keepIds.has(r.id)) {
        deleteFtsByChunkId(r.id);
        db.delete('searchChunks', { id: r.id });
        vectorSlab.removeSlot(r.id);
      }
    }
  }

  if (changed > 0 && !opts?.skipLookup) scheduleVectorBackfill();
  return changed;
}

export function removeNodeChunks(nodeId: string): void {
  const db = getDb();
  const rows = db.all('searchChunks', { nodeId }) as StoredSearchChunk[];
  for (const r of rows) {
    deleteFtsByChunkId(r.id);
    db.delete('searchChunks', { id: r.id });
    vectorSlab.removeSlot(r.id);
  }
}

export function removeSessionChunks(sessionId: string): void {
  const db = getDb();
  db.delete('searchChunks', { sessionId });
  deleteFtsBySessionId(sessionId);
  vectorSlab.removeSession(sessionId);
}

/** 同步某会话内全部消息分块的 isActive 列及内存向量池活跃掩码（分支切换 / 新分支落叶时触发） */
export function syncSessionBranchActive(sessionId: string): void {
  const s = getSession(sessionId);
  if (!s) return;
  const activeNodeIds = new Set(pathOf(s).map((n) => n.id));
  const db = getDb();
  if (db.kind === 'sqlite' && db.runRaw) {
    db.transaction(() => {
      // +kind 抑制低基数 searchChunks_kind 索引，强制走 searchChunks_sessionId
      db.runRaw("UPDATE searchChunks SET isActive = 0 WHERE sessionId = ? AND +kind = 'message'", sessionId);
      const ids = [...activeNodeIds];
      const batch = 200;
      for (let i = 0; i < ids.length; i += batch) {
        const slice = ids.slice(i, i + batch);
        const ph = slice.map(() => '?').join(', ');
        db.runRaw(
          `UPDATE searchChunks SET isActive = 1 WHERE sessionId = ? AND +kind = 'message' AND nodeId IN (${ph})`,
          sessionId,
          ...slice,
        );
      }
      db.runRaw("UPDATE searchChunks SET isActive = 1 WHERE sessionId = ? AND +kind != 'message'", sessionId);
    });
  } else {
    const rows = db.all('searchChunks', { sessionId }) as StoredSearchChunk[];
    db.transaction(() => {
      for (const r of rows) {
        const nextActive = r.kind !== 'message' || (!!r.nodeId && activeNodeIds.has(r.nodeId));
        const curActive = r.isActive !== false && r.isActive !== 0;
        if (nextActive !== curActive) {
          db.update('searchChunks', { id: r.id }, { isActive: nextActive });
        }
      }
    });
  }
  vectorSlab.setSessionActiveNodes(sessionId, activeNodeIds);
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
    vectorSlab.removeSlot(r.id);
  }
  if (!hasMemoryContent(cp.memory)) {
    const cid = `${cp.sessionId}:memory:${cp.id}`;
    db.delete('searchChunks', { id: cid });
    deleteFtsByChunkId(cid);
    vectorSlab.removeSlot(cid);
    return 0;
  }
  const text = formatWorkingMemoryForPrompt(cp.memory, { title: '工作记忆' });
  const sourceCreatedAt = Number(cp.updatedAt || cp.createdAt || 0) || Date.now();
  const changed = upsertChunk({
    id: `${cp.sessionId}:memory:${cp.id}`,
    sessionId: cp.sessionId,
    nodeId: cp.watermarkNodeId || null,
    kind: 'memory',
    role: 'memory',
    title,
    section: '工作记忆',
    chunkIndex: 0,
    sourceCreatedAt,
    isActive: true,
    content: text.slice(0, 3200),
  }) ? 1 : 0;
  if (changed > 0) scheduleVectorBackfill();
  return changed;
}

export function updateSessionTitleChunks(sessionId: string, newTitle: string): void {
  const db = getDb();
  const rows = db.all('searchChunks', { sessionId }) as StoredSearchChunk[];
  if (!rows.length) return;
  const titleTok = tokenizeForIndex(newTitle || '新对话', 160);
  db.transaction(() => {
    for (const r of rows) {
      if (r.title === newTitle) continue;
      const section = String(r.section || '');
      const ctxPrefix = buildContextualPrefix({
        title: newTitle,
        section,
        sourceCreatedAt: r.sourceCreatedAt || r.updatedAt,
      });
      const contentTok = tokenizeForIndex(ctxPrefix ? `${ctxPrefix}\n${r.content}` : r.content, 1600);
      const tokens = titleTok ? `${titleTok} ${contentTok}` : contentTok;
      db.update('searchChunks', { id: r.id }, {
        title: newTitle,
        tokens,
        contentHash: hashOf(newTitle, section, r.content),
        updatedAt: Date.now(),
      });
      syncFtsRow(r.id, sessionId, titleTok, contentTok);
    }
  });
}

/** 启动补建或手动重建全部搜索索引（同步完成 FTS5 + 活跃分支列，向量异步队列补全） */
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
      vectorSlab.reset();
    } else if (db.kind === 'sqlite' && db.queryRaw) {
      // 仅按 sessionId 去重扫孤儿，避免全表反序列化
      const existingSids = db.queryRaw('SELECT DISTINCT sessionId FROM searchChunks') as Array<{ sessionId: string }>;
      for (const row of existingSids) {
        if (!liveSessionIds.has(row.sessionId)) {
          db.delete('searchChunks', { sessionId: row.sessionId });
          deleteFtsBySessionId(row.sessionId);
          vectorSlab.removeSession(row.sessionId);
        }
      }
    } else {
      const allExisting = db.all('searchChunks') as StoredSearchChunk[];
      for (const r of allExisting) {
        if (!liveSessionIds.has(r.sessionId)) {
          db.delete('searchChunks', { id: r.id });
          deleteFtsByChunkId(r.id);
          vectorSlab.removeSlot(r.id);
        }
      }
    }

    for (const s of sessions) {
      const activeIds = new Set(pathOf(s).map((n) => n.id));
      for (const n of s.nodes || []) {
        if (!n.content || !n.content.trim()) continue;
        indexedChunks += indexNode(s.id, s.title || '新对话', n, { isActive: activeIds.has(n.id), skipLookup: forceRebuild });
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

/* ---------------- 后台 O(N) 限流向量化队列 ---------------- */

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

interface PendingVecRow {
  id: string;
  sessionId: string;
  kind: string;
  role: string | null;
  isActive: number | boolean | null;
  title: string;
  section: string | null;
  sourceCreatedAt: number | null;
  content: string;
}

function fetchPendingVectorBatch(modelKey: string, batchSize = 16): PendingVecRow[] {
  const db = getDb();
  if (db.kind === 'sqlite' && db.queryRaw) {
    // 优先走 vecModel IS NULL 索引路径（新建分块占绝大多数），再兜底切换模型后的旧向量
    const fresh = db.queryRaw(
      'SELECT id, sessionId, kind, role, isActive, title, section, sourceCreatedAt, content FROM searchChunks WHERE vecModel IS NULL LIMIT ?',
      batchSize,
    ) as PendingVecRow[];
    if (fresh.length >= batchSize) return fresh;
    const remain = batchSize - fresh.length;
    const stale = db.queryRaw(
      'SELECT id, sessionId, kind, role, isActive, title, section, sourceCreatedAt, content FROM searchChunks WHERE vecModel IS NOT NULL AND (vecModel != ? OR vec IS NULL) LIMIT ?',
      modelKey,
      remain,
    ) as PendingVecRow[];
    return fresh.concat(stale);
  }
  return (db.all('searchChunks') as StoredSearchChunk[])
    .filter((r) => r.vecModel !== modelKey || !r.vec)
    .slice(0, batchSize)
    .map((r) => ({
      id: r.id,
      sessionId: r.sessionId,
      kind: r.kind,
      role: r.role || null,
      isActive: r.isActive === false ? 0 : 1,
      title: r.title,
      section: r.section || null,
      sourceCreatedAt: r.sourceCreatedAt ?? null,
      content: r.content,
    }));
}

function hasPendingVectors(modelKey: string): boolean {
  const db = getDb();
  if (db.kind === 'sqlite' && db.queryRaw) {
    const fresh = db.queryRaw('SELECT 1 AS ok FROM searchChunks WHERE vecModel IS NULL LIMIT 1') as Array<{ ok: number }>;
    if (fresh.length > 0) return true;
    const stale = db.queryRaw(
      'SELECT 1 AS ok FROM searchChunks WHERE vecModel IS NOT NULL AND (vecModel != ? OR vec IS NULL) LIMIT 1',
      modelKey,
    ) as Array<{ ok: number }>;
    return stale.length > 0;
  }
  return (db.all('searchChunks') as StoredSearchChunk[]).some((r) => r.vecModel !== modelKey || !r.vec);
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

  const batchSize = drainAll ? 64 : 16;
  const task = (async () => {
    let embedded = 0;
    let failed = 0;
    for (;;) {
      const db = getDb();
      const rows = fetchPendingVectorBatch(modelKey, batchSize);
      if (!rows.length) break;
      try {
        const inputs = rows.map((r) => {
          const prefix = buildContextualPrefix({
            title: r.title,
            section: r.section,
            sourceCreatedAt: r.sourceCreatedAt,
          });
          return (prefix ? `${prefix}\n${r.content}` : r.content).slice(0, 4000);
        });
        const res = await embedTexts(inputs);
        db.transaction(() => {
          for (let i = 0; i < rows.length; i += 1) {
            const q = quantizeInt8(res.vectors[i]);
            db.update('searchChunks', { id: rows[i].id }, {
              vecModel: modelKey,
              vecDim: res.dim,
              vecCodec: 'i8',
              vecScale: q.scale,
              vec: q.bytes,
              updatedAt: Date.now(),
            });
            vectorSlab.upsertSlot({
              chunkId: rows[i].id,
              sessionId: rows[i].sessionId,
              kind: rows[i].kind || 'message',
              role: rows[i].role || null,
              sourceCreatedAt: rows[i].sourceCreatedAt ?? null,
              isActive: rows[i].isActive !== 0 && rows[i].isActive !== false,
              modelKey,
              i8: q.i8,
              scale: q.scale,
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
        if (hasPendingVectors(modelKey)) scheduleVectorBackfill(350);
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
  const modelKey = activeEmbeddingKey();
  let totalChunks = 0;
  let vectorized = 0;

  if (db.kind === 'sqlite' && db.queryRaw) {
    const tRow = db.queryRaw('SELECT COUNT(*) AS n FROM searchChunks') as Array<{ n: number }>;
    totalChunks = Number(tRow[0]?.n || 0);
    if (modelKey) {
      const vRow = db.queryRaw(
        'SELECT COUNT(*) AS n FROM searchChunks WHERE vecModel = ? AND vec IS NOT NULL',
        modelKey,
      ) as Array<{ n: number }>;
      vectorized = Number(vRow[0]?.n || 0);
    }
  } else {
    const rows = db.all('searchChunks') as StoredSearchChunk[];
    totalChunks = rows.length;
    vectorized = modelKey
      ? rows.filter((r) => r.vecModel === modelKey && !!r.vec).length
      : 0;
  }

  const rrCfg = getRerankConfig();
  const slab = vectorSlab.getStats();
  return {
    engine: db.kind === 'sqlite' ? 'sqlite-fts5' : 'file-bm25',
    totalChunks,
    vectorizedChunks: vectorized,
    pendingVectors: modelKey ? Math.max(0, totalChunks - vectorized) : 0,
    embeddingConfigured: embeddingConfigured(),
    embeddingModel: modelKey ? modelKey.split('|').slice(1).join('|') : '',
    rerankConfigured: rerankConfigured(),
    rerankModel: rerankConfigured() ? rrCfg.model : '',
    rerankKeyReused: !!rrCfg.keyReused,
    slabCount: slab.count,
    slabBytes: slab.bytesUsed,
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
        } else if (evt.type === 'branch_changed') {
          syncSessionBranchActive(evt.sessionId);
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
