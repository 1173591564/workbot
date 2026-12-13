/** 领域对象 ↔ 表行。sessions.js / surfaces.js / 旧 JSON 迁入共用。 */
import type { Db } from './db.js';
import type { ChatNode, ChatSession, Surface, SurfaceAction } from '../types.js';

/** 版本轨迹的一行 */
export interface HistoryEntry { id?: string; revision: number; at?: string; origin?: string }

export function sessionRow(s: ChatSession) {
  return {
    id: s.id,
    title: s.title,
    model: s.model,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    leafId: s.leafId ?? null,
    hermesId: s.hermesId ?? null,
    hermesGen: s.hermesGen ?? null,
    deepSeedPending: s.deepSeedPending ? true : null,
  };
}

export function nodeRow(sessionId: string, n: ChatNode) {
  return {
    id: n.id,
    sessionId,
    parentId: n.parentId ?? null,
    role: n.role,
    content: n.content ?? '',
    reasoning: n.reasoning ?? null,
    model: n.model ?? null,
    createdAt: n.createdAt,
    deep: n.deep ? true : null,
    artifactHtml: n.artifactHtml ?? null,
    tools: n.tools ?? null,
    files: n.files ?? null,
    annotations: n.annotations ?? null,
    serverCalls: n.serverCalls ?? null,
    usage: n.usage ?? null,
  };
}

export function surfaceRow(s: Surface & { hermesGen?: number | null }) {
  return {
    id: s.id,
    sessionId: s.sessionId,
    anchorNodeId: s.anchorNodeId,
    hermesGen: s.hermesGen ?? null,
    title: s.title,
    revision: s.revision,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    status: s.status,
    archivedReason: s.archivedReason ?? null,
    archivedAt: s.archivedAt ?? null,
    components: s.components,
    data: s.data,
    computed: s.computed ?? null,
    buildTrace: s.buildTrace ?? null,
    fieldRev: s.fieldRev,
  };
}

export function actionRow(surfaceId: string, a: SurfaceAction) {
  return {
    id: a.id,
    surfaceId,
    eventId: a.eventId,
    name: a.name,
    sourceComponentId: a.sourceComponentId ?? null,
    context: a.context ?? null,
    payloadPreview: a.payloadPreview ?? null,
    drafts: a.drafts ?? null,
    baseRevision: a.baseRevision ?? null,
    state: a.state,
    createdAt: a.createdAt,
    startedAt: a.startedAt ?? null,
    finishedAt: a.finishedAt ?? null,
    error: a.error ?? null,
    userNodeId: a.userNodeId ?? null,
    assistantNodeId: a.assistantNodeId ?? null,
    resultingRevision: a.resultingRevision ?? null,
    patchSummary: a.patchSummary ?? null,
  };
}

export function historyRow(surfaceId: string, h: HistoryEntry) {
  return {
    id: h.id || `${surfaceId}:${h.revision}:${h.at || ''}`,
    surfaceId,
    revision: h.revision,
    at: h.at,
    origin: h.origin,
  };
}

export function persistSessionHead(db: Db, session: ChatSession): void {
  db.upsert('sessions', sessionRow(session));
}

export function persistNode(db: Db, sessionId: string, node: ChatNode): void {
  db.insert('nodes', nodeRow(sessionId, node));
}

export function upsertNode(db: Db, sessionId: string, node: ChatNode): void {
  db.upsert('nodes', nodeRow(sessionId, node));
}

export function dropNodes(db: Db, ids: Iterable<string>): void {
  for (const id of ids) db.delete('nodes', { id });
}

export function dropSessionRows(db: Db, sessionId: string): void {
  db.delete('turnRecalls', { sessionId });
  db.delete('blockAttachments', { sessionId });
  db.delete('memoryIndex', { sessionId });
  db.delete('blocks', { sessionId });
  db.delete('memoryCheckpoints', { sessionId });
  if (db.kind === 'sqlite' && db.runRaw) {
    try { db.runRaw('DELETE FROM memory_fts WHERE session_id = ?', sessionId); } catch { /* ignore */ }
    try { db.runRaw('DELETE FROM attachment_fts WHERE session_id = ?', sessionId); } catch { /* ignore */ }
  }
  db.delete('nodes', { sessionId });
  db.delete('sessions', { id: sessionId });
}
