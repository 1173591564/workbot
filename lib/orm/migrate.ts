import { errorMessage } from '../errors.js';
import type { ChatNode, ChatSession, SurfaceAction } from '../types.js';

/**
 * 把旧的 data/sessions.json + data/surfaces/*.json 迁进表引擎，只跑一次。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sessionRow, nodeRow, surfaceRow, actionRow, historyRow } from './rows.js';
import type { Db } from './db.js';

function readJson(file: string): any {
  // 解析失败必须抛出——吞掉返回 null 会让「损坏文件」与「合法空数据」无法区分,
  // 上游曾因此把损坏的 sessions.json 当空库迁移成功、改名 .migrated 后永不重试
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isolate(file: string, err: unknown): void {
  try {
    const to = file + '.corrupt-' + Date.now();
    fs.copyFileSync(file, to);
    console.warn('[orm] 迁移跳过损坏文件 ' + file + '：' + errorMessage(err) + ' → ' + to);
  } catch {
    console.warn('[orm] 迁移跳过损坏文件 ' + file + '：' + errorMessage(err));
  }
}

export function putSession(db: Db, session: ChatSession & { nodes?: ChatNode[] }): void {
  db.transaction(() => {
    db.upsert('sessions', sessionRow(session));
    db.delete('nodes', { sessionId: session.id });
    for (const n of session.nodes || []) db.insert('nodes', nodeRow(session.id, n));
  });
}

export function putSurface(db: Db, surface: any): void {
  db.transaction(() => {
    db.upsert('surfaces', surfaceRow(surface));
    db.delete('actions', { surfaceId: surface.id });
    db.delete('surfaceHistory', { surfaceId: surface.id });
    for (const a of surface.actions || []) db.insert('actions', actionRow(surface.id, a));
    for (const h of surface.history || []) db.insert('surfaceHistory', historyRow(surface.id, h));
  });
}

export function loadSessionsFromDb(db: Db): (ChatSession & { nodes: ChatNode[] })[] {
  // 必须显式排序：db.all 没有顺序契约，而 MAX_SESSIONS 淘汰假定内存是
  // 「新的在前」（createSession unshift + 切尾部）。顺序错了淘汰的就是最新会话。
  const sessions = db.all('sessions')
    .sort((a: any, b: any) => ((b.createdAt || 0) - (a.createdAt || 0)) || String(b.id).localeCompare(String(a.id)));
  const nodes = db.all('nodes');
  const bySession = new Map<string, any[]>();
  for (const n of nodes) {
    const list = bySession.get(n.sessionId) || [];
    list.push(n);
    bySession.set(n.sessionId, list);
  }
  return sessions.map((s: any) => {
    const session: ChatSession & { nodes: ChatNode[] } = {
      id: s.id,
      title: s.title,
      model: s.model,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      nodes: (bySession.get(s.id) || []).map(nodeFromRow),
      leafId: s.leafId ?? null,
    };
    if (s.hermesId) session.hermesId = s.hermesId;
    if (s.hermesGen != null) session.hermesGen = s.hermesGen;
    if (s.deepSeedPending) session.deepSeedPending = true;
    return session;
  });
}

function nodeFromRow(n: any): ChatNode {
  const node: ChatNode = {
    id: n.id,
    parentId: n.parentId ?? null,
    role: n.role,
    content: n.content || '',
    createdAt: n.createdAt,
  };
  if (n.reasoning) node.reasoning = n.reasoning;
  if (n.tools) node.tools = n.tools;
  if (n.model) node.model = n.model;
  if (n.files) node.files = n.files;
  if (n.annotations) node.annotations = n.annotations;
  if (n.serverCalls) node.serverCalls = n.serverCalls;
  if (n.artifactHtml) node.artifactHtml = n.artifactHtml;
  if (n.deep) node.deep = true;
  if (n.usage && typeof n.usage === 'object') node.usage = n.usage;
  return node;
}

export function loadSurfacesFromDb(db: Db): any[] {
  const surfaces = db.all('surfaces');
  const actions = db.all('actions');
  const history = db.all('surfaceHistory');
  const acts = new Map<string, SurfaceAction[]>();
  const hist = new Map<string, { revision: number; at?: string; origin?: string }[]>();
  for (const a of actions) {
    const list = acts.get(a.surfaceId) || [];
    list.push(actionFromRow(a));
    acts.set(a.surfaceId, list);
  }
  for (const h of history) {
    const list = hist.get(h.surfaceId) || [];
    list.push({ revision: h.revision, at: h.at, origin: h.origin });
    hist.set(h.surfaceId, list);
  }
  return surfaces.map((s: any) => ({
    id: s.id,
    sessionId: s.sessionId,
    anchorNodeId: s.anchorNodeId,
    ...(s.hermesGen != null ? { hermesGen: s.hermesGen } : {}),
    title: s.title,
    revision: s.revision,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    components: s.components || [],
    data: s.data || {},
    ...(s.computed ? { computed: s.computed } : {}),
    ...(s.buildTrace ? { buildTrace: s.buildTrace } : {}),
    fieldRev: s.fieldRev || {},
    history: (hist.get(s.id) || []).sort((a, b) => (a.revision || 0) - (b.revision || 0)),
    status: s.status || 'active',
    ...(s.archivedReason ? { archivedReason: s.archivedReason } : {}),
    ...(s.archivedAt ? { archivedAt: s.archivedAt } : {}),
    actions: acts.get(s.id) || [],
  }));
}

function actionFromRow(a: any): SurfaceAction {
  const out: SurfaceAction = {
    id: a.id,
    eventId: a.eventId,
    name: a.name,
    sourceComponentId: a.sourceComponentId,
    context: a.context,
    drafts: a.drafts || [],
    baseRevision: a.baseRevision,
    state: a.state,
    createdAt: a.createdAt,
  };
  if (a.payloadPreview != null) out.payloadPreview = a.payloadPreview;
  if (a.startedAt) out.startedAt = a.startedAt;
  if (a.finishedAt) out.finishedAt = a.finishedAt;
  if (a.error) out.error = a.error;
  if (a.userNodeId) out.userNodeId = a.userNodeId;
  if (a.assistantNodeId) out.assistantNodeId = a.assistantNodeId;
  if (a.resultingRevision != null) out.resultingRevision = a.resultingRevision;
  if (a.patchSummary) out.patchSummary = a.patchSummary;
  return out;
}

function migrateLegacySession(session: any): any {
  if (Array.isArray(session.nodes)) return session;
  const legacy = Array.isArray(session.messages) ? session.messages : [];
  const nodes = [];
  let parentId = null;
  for (const m of legacy) {
    if (!m || !m.role) continue;
    const node: ChatNode = {
      id: crypto.randomUUID(),
      parentId,
      role: m.role,
      content: m.content || '',
      createdAt: session.createdAt || Date.now(),
    };
    if (m.reasoning) node.reasoning = m.reasoning;
    if (m.tools) node.tools = m.tools;
    if (m.model) node.model = m.model;
    // files/annotations/serverCalls 同样是上下文契约：丢了它们,后续轮次
    // 附件失忆、引用错乱、模型重复搜索（旧安卓端转换器就保留这些字段）
    if (m.files) node.files = m.files;
    if (m.annotations) node.annotations = m.annotations;
    if (m.serverCalls) node.serverCalls = m.serverCalls;
    nodes.push(node);
    parentId = node.id;
  }
  session.nodes = nodes;
  session.leafId = parentId;
  delete session.messages;
  return session;
}

export function migrateLegacyJson(dataDir: string, db: Db): { sessions: number; surfaces: number; skipped?: boolean } {
  if (db.get('meta', { key: 'migrated_json' })) return { sessions: 0, surfaces: 0, skipped: true };

  const already = db.all('sessions').length + db.all('surfaces').length;
  if (already) {
    db.upsert('meta', { key: 'migrated_json', value: '1' });
    return { sessions: 0, surfaces: 0, skipped: true };
  }

  let nSessions = 0;
  let nSurfaces = 0;
  // 迁移完成标记：有任何失败都不写——putSession/putSurface 是替换式写入,
  // 重跑幂等,宁可下次启动重来也不能把失败永久埋掉
  let migrationClean = true;
  const sessionsFile = path.join(dataDir, 'sessions.json');
  if (fs.existsSync(sessionsFile)) {
    try {
      const data = readJson(sessionsFile);
      const list = Array.isArray(data?.sessions) ? data.sessions : null;
      if (!list) throw new Error('形状不符：顶层缺 sessions 数组');
      let allOk = true;
      // 逐会话事务：一条坏记录只影响自己,不回滚整批好好端端的会话
      for (const raw of list) {
        if (!raw || typeof raw.id !== 'string') continue;
        try {
          db.transaction(() => putSession(db, migrateLegacySession(raw)));
          nSessions += 1;
        } catch (err) {
          allOk = false;
          migrationClean = false;
          console.warn(`[orm] 会话 ${raw.id} 迁移失败：${errorMessage(err)}`);
        }
      }
      if (allOk) fs.renameSync(sessionsFile, sessionsFile + '.migrated');
      else console.warn('[orm] sessions.json 有部分会话迁移失败——文件保留,下次启动重试');
    } catch (err) {
      migrationClean = false;
      isolate(sessionsFile, err);
    }
  }

  const surfacesDir = path.join(dataDir, 'surfaces');
  if (fs.existsSync(surfacesDir)) {
    const names = fs.readdirSync(surfacesDir).filter((n) => n.endsWith('.json'));
    const done = [];
    // 逐文件事务：一个损坏文件只隔离自己，不拖垮整批
    // （包一层大事务反而会被内层失败毒化成全批回滚）
    for (const name of names) {
      const file = path.join(surfacesDir, name);
      try {
        const s = readJson(file);
        if (!s || typeof s.id !== 'string') continue;
        putSurface(db, s);
        nSurfaces += 1;
        done.push(file);
      } catch (err) {
        migrationClean = false;
        isolate(file, err);
      }
    }
    for (const file of done) {
      try { fs.renameSync(file, file + '.migrated'); } catch { /* 迁入库已成功 */ }
    }
  }

  // 只有干净的迁移才打完成标记——有失败时保留现场,下次启动重试（幂等）
  if (migrationClean) db.upsert('meta', { key: 'migrated_json', value: '1' });
  else console.warn('[orm] 迁移有失败项——完成标记未写入,下次启动将重试');
  if (nSessions || nSurfaces) {
    console.log(`[orm] 已从 JSON 迁入 ${nSessions} 个会话、${nSurfaces} 个工作台`);
  }
  return { sessions: nSessions, surfaces: nSurfaces };
}
