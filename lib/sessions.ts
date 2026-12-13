import { errorMessage } from './errors.js';
import type { ChatNode, ChatSession, SessionTree } from './types.js';
/**
 * 会话存储：内存里仍是消息树；落盘写穿透到 ORM 表（改哪行写哪行）。
 *
 * 每个会话是一棵「消息树」，支持回到任意一轮提问重新编辑：
 *   {
 *     id, title, model, createdAt, updatedAt,
 *     nodes: [{ id, parentId, role, content, reasoning?, tools?, model?, createdAt }],
 *     leafId          // 当前正在看的那条分支的末端
 *   }
 *
 * 当前对话 = 从 leafId 顺着 parentId 走到根、再反转。
 * 同一个父节点下、角色相同的多个子节点就是「分支」，前端用 ‹ 1/2 › 切换。
 * 这样编辑旧提问不会覆盖原来的问答，只是多长出一条新枝。
 */

import crypto from 'node:crypto';
import { getDb, putSession, loadSessionsFromDb } from './orm/index.js';
import { persistSessionHead, persistNode, upsertNode, dropNodes, dropSessionRows } from './orm/rows.js';
import type { Db } from './orm/db.js';

const MAX_SESSIONS = 200;

let store: { sessions: SessionTree[] } = { sessions: [] };
let sessionById = new Map<string, SessionTree>();
let hermesFloors: Record<string, number> = {};
/** vNext 边界心像播种标记：新会话 / 压缩提交 / 切分支 / 深度回退后置 true，实质首问触发后清零 */
const boundarySeedPending = new Set<string>();

export function markBoundarySeedNeeded(sessionId: string): void {
  if (sessionId) boundarySeedPending.add(sessionId);
}

export function setBoundarySeedNeeded(sessionId: string, needed: boolean): void {
  if (!sessionId) return;
  if (needed) boundarySeedPending.add(sessionId);
  else boundarySeedPending.delete(sessionId);
}

export function isBoundarySeedNeeded(sessionId: string): boolean {
  return !!sessionId && boundarySeedPending.has(sessionId);
}

function rebuildSessionIndex(): void {
  sessionById = new Map();
  for (const s of store.sessions) sessionById.set(s.id, s);
}

function loadHermesFloors(db: Db): void {
  try {
    const row = db.get('meta', { key: 'hermes_tombstones' }) as { value?: string } | null;
    const parsed: unknown = row?.value ? JSON.parse(row.value) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      hermesFloors = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isInteger(v) && v >= 0) hermesFloors[k] = v;
      }
      return;
    }
  } catch { /* ignore */ }
  hermesFloors = {};
}

export function getHermesFloor(sessionId: string): number {
  return hermesFloors[sessionId] || 0;
}

export function bumpHermesFloor(sessionId: string, minGen: number): void {
  if (!sessionId || !Number.isInteger(minGen) || minGen <= (hermesFloors[sessionId] || 0)) return;
  hermesFloors[sessionId] = minGen;
  write((db) => db.upsert('meta', { key: 'hermes_tombstones', value: JSON.stringify(hermesFloors) }));
}

function load() {
  try {
    const db = getDb();
    store = { sessions: loadSessionsFromDb(db) };
    rebuildSessionIndex();
    loadHermesFloors(db);
  } catch (err) {
    console.warn('[sessions] 读取失败，使用空存储：', errorMessage(err));
    store = { sessions: [] };
    rebuildSessionIndex();
    hermesFloors = {};
  }
}

function write(fn: (db: Db) => void): void {
  const db = getDb();
  db.transaction(() => fn(db));
}

/** 写穿透后数据已在盘上；保留给退出路径 / 旧调用方。 */
export function flush() {}

load();

/* ---------------- 树操作 ---------------- */

export function findNode(session: SessionTree | null | undefined, nodeId: string | null | undefined) {
  if (!session || !nodeId) return null;
  return session.nodes.find((n) => n.id === nodeId) || null;
}

/** 从 leaf 往上回溯到根，返回正序路径 */
export function pathOf(session: SessionTree | null | undefined, leafId: string | null | undefined = session?.leafId) {
  if (!session) return [];
  const out = [];
  // Set 环检测取代计数 guard——5000 的硬顶会截断合法长会话,
  // 而环链数据（导入可带入）在 guard 耗尽前会复制出几千条重复节点放大输出
  const seen = new Set();
  let cur = findNode(session, leafId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.parentId ? findNode(session, cur.parentId) : null;
  }
  return out.reverse();
}

/** 同一父节点下、角色相同的兄弟（含自己），按创建时间排序 */
export function siblingsOf(session: SessionTree, node: ChatNode | null): ChatNode[] {
  if (!session || !node) return [];
  return session.nodes
    .filter((n: ChatNode) => (n.parentId || null) === (node.parentId || null) && n.role === node.role)
    .sort((a: ChatNode, b: ChatNode) => (a.createdAt || 0) - (b.createdAt || 0));
}

/** 从某个节点一路往下走，始终选最新的子节点，得到该分支的末端 */
export function deepestLeaf(session: SessionTree, nodeId: string): string {
  let cur = findNode(session, nodeId);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    const kids = session.nodes
      .filter((n: ChatNode) => n.parentId === cur.id)
      .sort((a: ChatNode, b: ChatNode) => (a.createdAt || 0) - (b.createdAt || 0));
    if (!kids.length) break;
    cur = kids[kids.length - 1];
  }
  return cur ? cur.id : nodeId;
}

/* ---------------- 会话 CRUD ---------------- */

/** 导入前的树完整性校验：坏树入库后是永久性的不可达/错乱——
    悬空 parentId 截断历史、环链卡死遍历、悬空 leafId 让会话显示为空。
    返回错误描述或 null。 */
export function validateSessionTree(nodes: Partial<ChatNode>[], leafId: string | null): string | null {
  const ids = new Set();
  for (const n of nodes) {
    if (ids.has(n.id)) return `节点 id 重复：${n.id}`;
    ids.add(n.id);
  }
  const byId = new Map(nodes.map((n: Partial<ChatNode>) => [n.id, n]));
  for (const n of nodes) {
    if (n.parentId && !ids.has(n.parentId)) return `节点 ${n.id} 的 parentId 指向不存在的节点`;
  }
  // 节点数上限：导入面向全量历史,但单会话几千轮已是病态;
  // 更重要的是无上限时校验本身与后续遍历都是放大面
  if (nodes.length > 20000) return `节点数超过上限（${nodes.length} > 20000）`;
  // 环检测 O(n)：三色标记（1=当前链路 2=已完成）——朴素逐节点回走是 O(n²),
  // 几万节点的合法迁移输入会把事件循环同步卡死
  const state = new Map();
  for (const n of nodes) {
    if ((state.get(n.id) || 0) === 2) continue;
    let cur: typeof n | null | undefined = n;
    const trail = [];
    while (cur) {
      const st = state.get(cur.id) || 0;
      if (st === 1) return `parent 链成环（经过 ${cur.id}）`;
      if (st === 2) break;
      state.set(cur.id, 1);
      trail.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    for (const t of trail) state.set(t.id, 2);
  }
  if (!leafId || !ids.has(leafId)) return 'leafId 缺失或指向不存在的节点';
  return null;
}

/** 批量导入旧安卓端会话：按 id 去重，合并后按 updatedAt 重排。
 *  格式同源（nodes 树 + leafId），只做防御性规范化，不做结构转换。 */
export function importSessions(incoming: unknown): { imported: number; skipped: number; rejected: number } {
  const list = Array.isArray(incoming) ? incoming : [];
  const have = new Set(store.sessions.map((s) => s.id));
  // 节点主键全局唯一（nodes 表 PK 是 id 不是 (sessionId,id)）——
  // 跨会话撞 id 会让 putSession 的 INSERT 中途炸掉,必须先验后放
  const usedNodeIds = new Set();
  for (const s of store.sessions) for (const n of s.nodes) usedNodeIds.add(n.id);
  const now = Date.now();
  let imported = 0;
  let skipped = 0;
  let rejected = 0;
  const staged = [];
  for (const raw of list) {
    if (!raw || typeof raw.id !== 'string' || have.has(raw.id)) { skipped += 1; continue; }
    // 会话 id 受路由 [\w-]+ 约束——此外的字符导进来也是永远不可寻址的死数据
    if (!/^[\w-]+$/.test(raw.id)) { rejected += 1; console.warn(`[import] 拒绝非法会话 id：${raw.id.slice(0, 40)}`); continue; }
    const nodes = (Array.isArray(raw.nodes) ? raw.nodes : [])
      .filter((n: any) => n && typeof n.id === 'string' && (n.role === 'user' || n.role === 'assistant'))
      .map((n: any) => ({
        id: n.id,
        parentId: typeof n.parentId === 'string' ? n.parentId : null,
        role: n.role,
        content: typeof n.content === 'string' ? n.content : '',
        reasoning: typeof n.reasoning === 'string' ? n.reasoning : undefined,
        tools: Array.isArray(n.tools) ? n.tools : undefined,
        model: typeof n.model === 'string' ? n.model : undefined,
        files: Array.isArray(n.files) ? n.files : undefined,
        annotations: Array.isArray(n.annotations) ? n.annotations : undefined,
        serverCalls: Array.isArray(n.serverCalls) ? n.serverCalls : undefined,
        artifactHtml: typeof n.artifactHtml === 'string' ? n.artifactHtml : undefined,
        deep: n.deep ? true : undefined,
        usage: n.usage && typeof n.usage === 'object' ? n.usage : undefined,
        createdAt: typeof n.createdAt === 'number' ? n.createdAt : (raw.updatedAt || now),
      }));
    if (!nodes.length) { skipped += 1; continue; }
    // 树完整性是入库硬门槛——规范化只修形状,修不了悬空引用与环
    const treeErr = validateSessionTree(nodes, typeof raw.leafId === 'string' ? raw.leafId : null);
    if (treeErr) {
      rejected += 1;
      console.warn(`[import] 拒绝坏树会话 ${raw.id}：${treeErr}`);
      continue;
    }
    if (nodes.some((n: ChatNode) => usedNodeIds.has(n.id))) {
      rejected += 1;
      console.warn(`[import] 拒绝节点 id 跨会话碰撞 ${raw.id}`);
      continue;
    }
    for (const n of nodes) usedNodeIds.add(n.id);
    const floor = getHermesFloor(raw.id);
    let hermesId = typeof raw.hermesId === 'string' ? raw.hermesId : undefined;
    let hermesGen = typeof raw.hermesGen === 'number' ? raw.hermesGen : undefined;
    let deepSeedPending = raw.deepSeedPending === true ? true : undefined;
    if (floor > 0 && (hermesId || hermesGen !== undefined) && (hermesGen || 0) < floor) {
      hermesGen = floor;
      hermesId = `cb-${raw.id}-r${floor}`;
      deepSeedPending = true;
    }
    staged.push({
      id: raw.id,
      title: String(raw.title || '旧对话').slice(0, 80),
      model: typeof raw.model === 'string' ? raw.model : 'deepseek-flash',
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
      nodes,
      leafId: typeof raw.leafId === 'string' ? raw.leafId : (nodes[nodes.length - 1].id),
      hermesId,
      hermesGen,
      deepSeedPending,
    });
    have.add(raw.id);
    imported += 1;
  }
  // 第二阶段才动内存与库——验证期任何拒绝都不留半提交状态
  for (const s of staged) {
    store.sessions.push(s);
    sessionById.set(s.id, s);
  }
  if (imported) {
    store.sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    write((db) => {
      for (const s of store.sessions) putSession(db, s);
    });
    evictOverflow();
    emitSessionChange({ type: 'sessions_imported' });
  }
  return { imported, skipped, rejected };
}

/** 轻量只读会话头列表（不深拷贝节点树，供侧栏搜索标题匹配等热路径使用） */
export function listSessionHeads(): Array<{ id: string; title: string; updatedAt: number }> {
  return store.sessions.map((s) => ({
    id: s.id,
    title: s.title,
    updatedAt: s.updatedAt || 0,
  }));
}

/** 全量导出（含节点树）。给 /api/export 与工作台快照一起打包。 */
export function exportSessions() {
  return JSON.parse(JSON.stringify(store.sessions));
}

/**
 * 会话列表。带 query 时做搜索：标题命中优先，其次当前分支上的正文命中，
 * 命中处给出 snippet（前后各带一点上下文）——手机上只有一个列表，不给上下文
 * 等于让人凭标题猜，翻进去才发现不是。
 *
 * 搜索范围是**当前分支**：别的分支上的内容对用户是不可见的，搜出来点进去又是另一条，
 * 只会让人以为搜错了。
 */
export function listSessions(query = '') {
  const q = String(query || '').trim().toLowerCase();
  const rows = [...store.sessions]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map((s) => ({
      id: s.id,
      title: s.title,
      model: s.model,
      updatedAt: s.updatedAt,
      // 只数当前分支上的提问，切到别的分支后计数跟着变
      count: pathOf(s).filter((n) => n.role === 'user').length,
      branchCount: branchPointCount(s),
      hermesId: s.hermesId || null,
    }));
  if (!q) return rows;

  const out: (typeof rows[number] & { snippet?: string; hit?: 'title' | 'content' })[] = [];
  for (const s of store.sessions) {
    const title = String(s.title || '');
    if (title.toLowerCase().includes(q)) {
      out.push({ ...rows.find((r) => r.id === s.id)!, hit: 'title' });
      continue;
    }
    const node = pathOf(s).find((n) => String(n.content || '').toLowerCase().includes(q));
    if (!node) continue;
    out.push({ ...rows.find((r) => r.id === s.id)!, snippet: snippetAround(String(node.content || ''), q) });
  }
  // 排序与列表一致：最近更新在前
  return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/** 命中位置前后各截一段（按码点切，别把 emoji 劈成两半） */
function snippetAround(text: string, lowerQuery: string, width = 34): string {
  const chars = [...text];
  const lower = [...text.toLowerCase()];
  const needle = [...lowerQuery];
  let at = -1;
  for (let i = 0; i + needle.length <= lower.length; i += 1) {
    let hit = true;
    for (let k = 0; k < needle.length; k += 1) {
      if (lower[i + k] !== needle[k]) { hit = false; break; }
    }
    if (hit) { at = i; break; }
  }
  if (at < 0) return chars.slice(0, width * 2).join('');
  const start = Math.max(0, at - width);
  const end = Math.min(chars.length, at + needle.length + width);
  const head = start > 0 ? '…' : '';
  const tail = end < chars.length ? '…' : '';
  return `${head}${chars.slice(start, end).join('')}${tail}`;
}

/** 有多少个「有多个版本」的节点，用于列表上标注 */
function branchPointCount(session: SessionTree): number {
  const seen = new Map();
  for (const n of session.nodes) {
    const key = `${n.parentId || 'root'}:${n.role}`;
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  let n = 0;
  for (const v of seen.values()) if (v > 1) n += v - 1;
  return n;
}

export function getSession(id: string): SessionTree | null {
  return sessionById.get(id) || null;
}

export function createSession({ title = '新对话', model = 'deepseek-flash' }: { title?: string; model?: string } = {}) {
  const now = Date.now();
  const session: SessionTree = {
    id: crypto.randomUUID(),
    title,
    model,
    createdAt: now,
    updatedAt: now,
    nodes: [] as ChatNode[],
    leafId: null,
  };
  store.sessions.unshift(session);
  sessionById.set(session.id, session);
  boundarySeedPending.add(session.id);
  write((db) => persistSessionHead(db, session));
  evictOverflow();
  return session;
}

export function updateSession(id: string, patch: Partial<ChatSession> & { forceHermes?: boolean } = {}) {
  const s = getSession(id);
  if (!s) return null;
  const prevTitle = s.title;
  const prevLeaf = s.leafId;
  if (typeof patch.title === 'string') s.title = patch.title.slice(0, 80);
  if (typeof patch.model === 'string') s.model = patch.model;
  // hermesId: 深度模式会话绑定的 hermes 会话 id（cb-<sessionId>），绑定后不变——
  // 除非 forceHermes(回退换线: 旧线程封存,新线程从零播种)
  if (typeof patch.hermesId === 'string' && (!s.hermesId || patch.forceHermes)) s.hermesId = patch.hermesId;
  if (typeof patch.hermesGen === 'number') s.hermesGen = patch.hermesGen;
  if (typeof patch.deepSeedPending === 'boolean') s.deepSeedPending = patch.deepSeedPending;
  // 切换分支：只接受确实存在的节点，防止前端传来脏 id 把会话弄坏
  if (patch.leafId !== undefined) {
    if (patch.leafId === null) s.leafId = null;
    else if (findNode(s, String(patch.leafId))) s.leafId = String(patch.leafId);
  }
  s.updatedAt = Date.now();
  write((db) => persistSessionHead(db, s));
  if (s.title !== prevTitle) emitSessionChange({ type: 'title_updated', sessionId: s.id, title: s.title });
  if (s.leafId !== prevLeaf) emitSessionChange({ type: 'branch_changed', sessionId: s.id });
  return s;
}

/** 已落库节点的内容改写。写穿透架构下变异必须自带落盘——直接改字段不会进库 */
export function updateNodeContent(sessionId: string, nodeId: string, content: string) {
  const s = getSession(sessionId);
  const n = findNode(s, nodeId);
  if (!n) return null;
  n.content = content;
  write((db) => upsertNode(db, sessionId, n));
  emitSessionChange({ type: 'node_upsert', sessionId, title: s.title, node: n });
  return n;
}

export function deleteSession(id: string): boolean {
  const target = getSession(id);
  const before = store.sessions.length;
  store.sessions = store.sessions.filter((s) => s.id !== id);
  sessionById.delete(id);
  boundarySeedPending.delete(id);
  if (store.sessions.length !== before) {
    write((db) => {
      if (target && (target.hermesId || target.hermesGen)) {
        bumpHermesFloor(id, (target.hermesGen || 0) + 1);
      }
      dropSessionRows(db, id);
    });
    emitSessionChange({ type: 'session_deleted', sessionId: id });
  }
  return store.sessions.length !== before;
}

/**
 * 往树里加一条消息。
 * parentId 为 null 表示挂在根上（新会话的第一句）。
 */
export function addNode(sessionId: string, { parentId = null, role, content = '', reasoning, tools, model, files, annotations, serverCalls, deep, artifactHtml, usage }: {
  parentId?: string | null;
  role?: 'user' | 'assistant';
  content?: string;
  reasoning?: string;
  tools?: object[];
  model?: string;
  files?: object[];
  annotations?: import('./types.js').UrlCitation[];
  serverCalls?: object[];
  deep?: boolean;
  artifactHtml?: string;
  usage?: import('./types.js').Usage | null;
} = {}) {
  const s = getSession(sessionId);
  if (!s) return null;
  const node: ChatNode = {
    id: crypto.randomUUID(),
    parentId: parentId && findNode(s, parentId) ? parentId : null,
    role: role || 'user',
    content,
    createdAt: Date.now(),
  };
  if (reasoning) node.reasoning = reasoning;
  if (tools && tools.length) node.tools = tools;
  if (model) node.model = model;
  if (files && files.length) node.files = files;
  if (annotations && annotations.length) node.annotations = annotations;
  if (serverCalls && serverCalls.length) node.serverCalls = serverCalls;
  if (artifactHtml) node.artifactHtml = artifactHtml;
  if (deep) node.deep = true;
  if (usage) node.usage = usage;
  s.nodes.push(node);
  s.updatedAt = node.createdAt;
  // 标题取第一轮提问
  if (s.title === '新对话' && role === 'user' && content) {
    s.title = content.replace(/\s+/g, ' ').slice(0, 24) || '新对话';
  }
  write((db) => {
    persistNode(db, s.id, node);
    persistSessionHead(db, s);
  });
  emitSessionChange({ type: 'node_upsert', sessionId: s.id, title: s.title, node });
  return node;
}


/** 淘汰保护：深度任务在跑的会话不得被容量淘汰（结果会丢失）。workbench 维护 */
export const evictionProtected: Set<string> = new Set();

/** 会话被淘汰时的级联清理钩子（surfaces 等跨模块资源）。http 层装配 */
const dropHooks: Array<(sessionId: string) => void> = [];
export function onSessionDrop(fn: (sessionId: string) => void) {
  dropHooks.push(fn);
}

export type SessionChangeEvent =
  | { type: 'node_upsert'; sessionId: string; title: string; node: ChatNode }
  | { type: 'nodes_removed'; sessionId: string; nodeIds: string[] }
  | { type: 'session_deleted'; sessionId: string }
  | { type: 'title_updated'; sessionId: string; title: string }
  | { type: 'branch_changed'; sessionId: string }
  | { type: 'sessions_imported' };

const changeHooks: Array<(evt: SessionChangeEvent) => void> = [];
export function onSessionChange(fn: (evt: SessionChangeEvent) => void): void {
  changeHooks.push(fn);
}
function emitSessionChange(evt: SessionChangeEvent): void {
  for (const fn of changeHooks) {
    try { fn(evt); } catch { /* 写穿透订阅方尽力而为 */ }
  }
}

/** 容量淘汰统一入口：受害者按 updatedAt 升序（最久未动先出），受保护的跳过。
    返回被淘汰的会话 id 列表。 */
function evictOverflow() {
  const over = store.sessions.length - MAX_SESSIONS;
  if (over <= 0) return [];
  const victims = [...store.sessions]
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
    .filter((s) => !evictionProtected.has(s.id))
    .slice(0, over);
  if (!victims.length) return [];
  const victimIds = new Set(victims.map((v) => v.id));
  store.sessions = store.sessions.filter((s) => !victimIds.has(s.id));
  for (const vid of victimIds) {
    sessionById.delete(vid);
    boundarySeedPending.delete(vid);
  }
  write((db) => {
    for (const v of victims) dropSessionRows(db, v.id);
  });
  // 钩子在最外层事务之后——级联失败最差留孤儿行,不会腐蚀会话数据本身
  for (const v of victims) for (const fn of dropHooks) {
    try { fn(v.id); } catch { /* 级联尽力而为 */ }
  }
  return victims.map((v) => v.id);
}

/**
 * 深度会话回退截断: 删掉 targetNode 及其后沿当前分支的全部节点。
 * 返回被删节点列表;target 不存在/不在当前分支时返回空数组。
 * 深度会话线性无分叉,实现就按线性处理;叶子修到断点处。
 */
export function truncatePathFrom(sessionId: string, nodeId: string): ChatNode[] {
  const s = getSession(sessionId);
  if (!s) return [];
  const path = pathOf(s);
  const idx = path.findIndex((n) => n.id === nodeId);
  if (idx < 0) return [];
  const doomed = new Set(path.slice(idx).map((n) => n.id));
  // 后代闭包：被删节点在分支上的其他后代（转深度前的快速分叉）必须一并删除——
  // 否则它们的 parentId 悬空,成为不可达不可删的孤儿（删除语义失效,有隐私含义）
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of s.nodes) {
      if (!doomed.has(n.id) && n.parentId && doomed.has(n.parentId)) {
        doomed.add(n.id);
        grew = true;
      }
    }
  }
  const removed = s.nodes.filter((n: ChatNode) => doomed.has(n.id));
  s.nodes = s.nodes.filter((n: ChatNode) => !doomed.has(n.id));
  const survivors = path.slice(0, idx);
  s.leafId = survivors.length ? survivors[survivors.length - 1].id : null;
  s.updatedAt = Date.now();
  write((db) => {
    dropNodes(db, [...doomed]);
    persistSessionHead(db, s);
  });
  emitSessionChange({ type: 'nodes_removed', sessionId, nodeIds: [...doomed] });
  return removed;
}

/** 把「当前看的位置」挪到某个节点 */
export function setLeaf(sessionId: string, nodeId: string | null): SessionTree | null {
  const s = getSession(sessionId);
  if (!s) return null;
  if (nodeId && !findNode(s, nodeId)) return null;
  const prevLeaf = s.leafId;
  s.leafId = nodeId || null;
  s.updatedAt = Date.now();
  write((db) => persistSessionHead(db, s));
  if (s.leafId !== prevLeaf) emitSessionChange({ type: 'branch_changed', sessionId: s.id });
  return s;
}

/**
 * 从会话历史构造发给模型的 messages。
 * upToId 指定上下文截到哪一条为止（编辑旧提问时只带它前面的内容）。
 * 空内容的助手节点（中止、报错）会被跳过，避免把半截回答喂给模型。
 */
/**
 * 构造一条用户消息的 content。
 *
 * 附件走法（实证 DeepSeek API）：
 *   - 兜底内联原图：有 data URL (`f.image`) 时走 image_url；
 *   - 原生图片 (`purpose=user_data`) 与文档：统一走 `{ type: 'file', file_id }`，
 *     官方视觉模型跨轮直接读取，不用在库里存 base64；
 *   - 历史遗留旧版图片（`purpose=text_recognition` 或 `imageDropped`）：OCR 对图是文本解析、
 *     非原图视觉，保留占位说明。
 */
export function userContent(text = '', files: any[] = []) {
  if (!files || !files.length) return text;
  const parts = [];
  const notes = [];      // 没带原图、又不能用 file_id 复用的历史遗留图片，用一句话说明
  for (const f of files) {
    if (f.image) {
      parts.push({ type: 'image_url', image_url: { url: f.image } });
    } else if (f.fileId && !isLegacyDroppedImage(f)) {
      parts.push({ type: 'file', file_id: f.fileId });
    } else if (isLegacyDroppedImage(f)) {
      notes.push(`（之前发过一张图片${f.name ? `：${f.name}` : ''}）`);
    }
  }
  const body = text || (parts.length ? '请看看这些内容。' : '');
  const withNotes = notes.length ? `${body}${body ? '\n' : ''}${notes.join('\n')}` : body;
  if (!parts.length) return withNotes;
  parts.push({ type: 'text', text: withNotes || '请看看这些内容。' });
  return parts;
}

/**
 * 历史遗留「已省略图片」判定：
 * - `purpose === 'user_data'` 的图片支持跨轮原生 `file_id` 视觉引用，不省略；
 * - 旧版上传（无 purpose 或 `text_recognition` 且文件名/isImage 指向图片）或明确 `imageDropped` 的保留占位；
 * - 未知扩展名的普通文档（`purpose=text_recognition`）不得误判为图片。
 */
function isLegacyDroppedImage(f: { purpose?: string; name?: string; imageDropped?: boolean; isImage?: boolean } = {}) {
  if (f.purpose === 'user_data') return false;
  if (f.imageDropped) return true;
  if (f.isImage) return true;
  return /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(String(f.name || ''));
}

function todayLine() {
  const d = new Date();
  return `今天的日期是 ${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日（星期${
    '日一二三四五六'[d.getDay()]
  }）。回答涉及时效性的问题（如"今天""最新""近期"）时，以此日期为准。`;
}

export function toApiMessages(
  session: SessionTree,
  systemPrompt: string | null,
  upToId?: string | null,
  opts?: {
    memoryBlock?: string;
    watermarkNodeId?: string | null;
    turnRecallEnvelopes?: ReadonlyMap<string, string> | null;
  },
) {
  const out = [];
  // 模型不知道"今天"是几号，必须客户端注入——否则问时效性问题它按训练数据里的旧日期答
  out.push({ role: 'system', content: todayLine() });
  if (systemPrompt) out.push({ role: 'system', content: systemPrompt });
  // 结构化工作记忆紧贴系统提示词之后（前缀位置稳定，最大化 DeepSeek KV 缓存命中）
  if (opts?.memoryBlock) out.push({ role: 'system', content: opts.memoryBlock });

  const fullPath = pathOf(session, upToId);
  let slice = fullPath;
  if (opts?.watermarkNodeId) {
    const wmIdx = fullPath.findIndex((n) => n.id === opts.watermarkNodeId);
    if (wmIdx >= 0) slice = fullPath.slice(wmIdx + 1);
  }

  for (const m of slice) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (!m.content && !(m.files && m.files.length)) continue;

    if (m.role === 'user') {
      const env = opts?.turnRecallEnvelopes?.get(m.id);
      const textWithRecall = env ? `${env}\n\n${m.content || ''}` : (m.content || '');
      if (m.files && m.files.length) {
        // 历史轮次不回放图片 base64（落盘时已经剥掉，这里再兜一层），
        // 否则每轮请求体都会被历史图片撑大
        out.push({ role: 'user', content: userContent(textWithRecall, m.files) });
      } else {
        out.push({ role: 'user', content: textWithRecall });
      }
      continue;
    }

    if (m.role === 'assistant') {
      if (!m.content) continue;
      const am: { role: string; content: string; server_tool_calls?: object[]; annotations?: object[] } = { role: 'assistant', content: m.content };
      // 官方要求：上一轮的 server_tool_calls / annotations 原样回传，
      // 否则模型会重复搜索，或引用编号对不上。
      if (m.serverCalls) am.server_tool_calls = m.serverCalls;
      if (m.annotations) am.annotations = m.annotations;
      out.push(am);
    }
  }
  return out;
}
