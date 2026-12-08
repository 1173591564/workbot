/**
 * 工作台（surface）存储 —— 服务端权威状态，落盘走 ORM 表。
 *
 *   {
 *     id, sessionId, anchorNodeId, hermesGen,
 *     title, revision, createdAt, updatedAt,
 *     components: [...], data: {...},
 *     fieldRev: { 路径: 该路径最后一次被服务端修改时的 revision },
 *     history:  [{ revision, at, origin }],          // 每次版本变化的摘要
 *     status: 'active' | 'archived',
 *     archivedReason, archivedAt,
 *     actions:  [{ id, eventId, name, sourceComponentId, context, drafts,
 *                  baseRevision, state, createdAt, startedAt, finishedAt, error,
 *                  userNodeId, assistantNodeId, resultingRevision, patchSummary }]
 *   }
 *
 * 原则：
 *   - 服务端不保存草稿，只保存「用户明确确认提交」的动作及其参数；
 *   - 每次版本变化原子落盘（ORM 事务）；
 *   - 字段版本 fieldRev 是冲突判断的唯一依据，补丁只给「值真的变了」的路径记新版本。
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import { applyPatch, deepEqual, inputPaths, normalizeComponent, normalizeComputed, normalizePatch, normalizeSurface, previewValue, validateGraph } from '../public/surface-contract.js';
import { getDb, putSurface, loadSurfacesFromDb } from './orm/index.js';
import type { Surface, SurfaceAction } from './types.js';

/** 库里那一份工作台：比对外形状多动作历史与版本轨迹 */
export type StoredSurface = Surface & { hermesGen?: number | null; actions: SurfaceAction[]; history: object[] };

export type SurfaceChangeEvent =
  | { type: 'surface_upsert'; surface: StoredSurface }
  | { type: 'session_removed'; sessionId: string };

const surfaceChangeHooks: Array<(evt: SurfaceChangeEvent) => void> = [];
export function onSurfaceChange(fn: (evt: SurfaceChangeEvent) => void): void {
  surfaceChangeHooks.push(fn);
}
function emitSurfaceChange(evt: SurfaceChangeEvent): void {
  for (const fn of surfaceChangeHooks) {
    try { fn(evt); } catch { /* 索引同步尽力而为 */ }
  }
}

const REVISIONS_KEPT = 50;
const ACTION_STATES = new Set(['queued', 'running', 'done', 'failed', 'unverified']);

export const SURFACE_ID_RE = /^sf-[0-9a-f]{16}$/;
export const ACTION_ID_RE = /^sa-[0-9a-f]{16}$/;
export const UNVERIFIED_NOTE = '待核实：执行过程中服务重启，结果未知；请人工确认后手动重试。';

const newId = (prefix: string): string => `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
const nowIso = () => new Date().toISOString();
const isPlainObject = (v: unknown): v is Record<string, any> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export class SurfaceError extends Error {
  status: number;
  constructor(status: number, message: string, extra: object = {}) {
    super(message);
    this.name = 'SurfaceError';
    this.status = status;
    Object.assign(this, extra);
  }
}

/** 动作摘要：给客户端看的字段（不含参数原文） */
export function briefAction(a: SurfaceAction) {
  return {
    id: a.id,
    eventId: a.eventId,
    name: a.name,
    state: a.state,
    createdAt: a.createdAt,
    finishedAt: a.finishedAt || null,
    error: a.error || null,
    resultingRevision: a.resultingRevision ?? null,
  };
}

export class SurfaceStore {
  cache: Map<string, StoredSurface>;
  constructor(_dataDir: string) {
    this.cache = new Map<string, StoredSurface>();
  }

  async init(): Promise<{ surfaceId: string; actionId: string }[]> {
    const recovered: { surfaceId: string; actionId: string }[] = [];
    for (const s of loadSurfacesFromDb(getDb())) {
      if (!SURFACE_ID_RE.test(s.id)) continue;
      this.cache.set(s.id, s);
      // 进程内没有「运行中」的任务：上次没跑完的动作结果未知，绝不自动重跑
      let dirty = false;
      for (const a of s.actions || []) {
        if (a.state === 'running' || a.state === 'queued') {
          a.state = 'unverified';
          a.error = UNVERIFIED_NOTE;
          a.finishedAt = a.finishedAt || nowIso();
          recovered.push({ surfaceId: s.id, actionId: a.id });
          dirty = true;
        }
      }
      if (dirty) await this.#save(s);
    }
    return recovered;
  }

  #save(surface: StoredSurface): void {
    surface.updatedAt = nowIso();
    putSurface(getDb(), surface);
    emitSurfaceChange({ type: 'surface_upsert', surface });
  }

  #must(id: string): StoredSurface {
    if (typeof id !== 'string' || !SURFACE_ID_RE.test(id)) throw new SurfaceError(404, '工作台不存在');
    const s = this.cache.get(id);
    if (!s) throw new SurfaceError(404, '工作台不存在');
    return s;
  }

  /** 给客户端的快照：动作只给摘要，参数与草稿原文不外发 */
  snapshot(id: string) {
    const s = this.#must(id);
    return {
      surfaceId: s.id,
      sessionId: s.sessionId,
      anchorNodeId: s.anchorNodeId,
      title: s.title,
      revision: s.revision,
      status: s.status,
      archivedReason: s.archivedReason || null,
      components: s.components,
      data: s.data,
      ...(s.computed ? { computed: s.computed } : {}),
      ...(s.buildTrace ? { buildTrace: s.buildTrace } : {}),
      fieldRev: s.fieldRev,
      actions: s.actions.map(briefAction),
      updatedAt: s.updatedAt,
    };
  }

  get(id: string): StoredSurface { return this.#must(id); }
  has(id: string): boolean { return typeof id === 'string' && SURFACE_ID_RE.test(id) && this.cache.has(id); }
  all() { return [...this.cache.values()]; }

  bySession(sessionId: string): StoredSurface[] {
    return [...this.cache.values()].filter((s) => s.sessionId === sessionId);
  }

  findAction(eventId: string): { surface: StoredSurface; action: SurfaceAction } | null {
    for (const s of this.cache.values()) {
      const a = s.actions.find((x) => x.eventId === eventId);
      if (a) return { surface: s, action: a };
    }
    return null;
  }

  /** 深轮回答里带出完整工作台时创建 */
  async create({
    sessionId,
    anchorNodeId,
    surface,
    hermesGen = null,
    buildTrace = null,
  }: {
    sessionId: string;
    anchorNodeId: string;
    surface: any;
    hermesGen?: number | null;
    buildTrace?: Surface['buildTrace'];
  }) {
    const checked = normalizeSurface(surface);
    if (!checked.ok) throw new SurfaceError(422, `工作台无效：${checked.errors.join('；')}`);
    const id = newId('sf');
    const s: StoredSurface = {
      id,
      sessionId,
      anchorNodeId,
      title: checked.surface.title,
      revision: 1,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      // 属于哪一代 hermes 线程：回退会换代（cb-<sid> → cb-<sid>-rN），
      // 旧代际的工作台不能在新代际上继续执行
      hermesGen: Number.isInteger(hermesGen) ? hermesGen : null,
      components: checked.surface.components,
      data: checked.surface.data,
      ...(checked.surface.computed ? { computed: checked.surface.computed } : {}),
      ...(buildTrace?.length ? { buildTrace } : {}),
      fieldRev: {},
      history: [{ revision: 1, at: nowIso(), origin: 'created' }],
      status: 'active' as const,
      actions: [] as SurfaceAction[],
    };
    this.cache.set(id, s);
    await this.#save(s);
    return { surface: s, warnings: checked.warnings };
  }

  /**
   * 应用模型交付的补丁。至少改动一个字段版本号，否则视为空补丁（不落库）。
   * 只给「值真的变了」的路径记新版本，这样没被模型碰过的字段不会让用户的草稿过期。
   */
  async applyModelPatch(id: string, rawPatch: unknown): Promise<{ surface: StoredSurface; changedPaths: string[]; warnings: string[] }> {
    const s = this.#must(id);
    if (s.status !== 'active') throw new SurfaceError(409, '工作台已归档，不能再修改');
    const checked = normalizePatch(rawPatch, s);
    if (!checked.ok) throw new SurfaceError(422, `补丁无效：${checked.errors.join('；')}`);
    const applied = applyPatch(s, checked.patch);
    if (!applied.ok) throw new SurfaceError(422, `补丁无效：${applied.errors.join('；')}`);
    const changed = applied.changedPaths;
    const computedChanged = !deepEqual(s.computed || null, applied.computed || null);
    if (!changed.length && !computedChanged && applied.components.length === s.components.length &&
        applied.components.every((c, i) => c.id === s.components[i].id && JSON.stringify(c) === JSON.stringify(s.components[i]))) {
      return { surface: s, changedPaths: [], warnings: checked.warnings };
    }
    s.revision += 1;
    // fieldRev 的语义是「该路径最后修改版本」——补丁写 /resume 时,/resume/p1 的值
    // 同样变了；写 /resume/p1/deep 时,/resume 整体也变了。只记字面 key 会让
    // 父路径补丁逃过子输入路径的冲突检测（用户草稿静默盖掉服务端新值）
    const editPaths = inputPaths(applied.components);
    for (const p of changed) {
      s.fieldRev[p] = s.revision;
      for (const e of editPaths) {
        if (e !== p && (e.startsWith(p + '/') || p.startsWith(e + '/'))) s.fieldRev[e] = s.revision;
      }
    }
    s.components = applied.components;
    s.data = applied.data;
    if (applied.computed) s.computed = applied.computed;
    else delete s.computed;
    s.history.push({ revision: s.revision, at: nowIso(), origin: 'patch' });
    s.history = s.history.slice(-REVISIONS_KEPT);
    await this.#save(s);
    return { surface: s, changedPaths: changed, warnings: checked.warnings };
  }

  /* ---------------------------- 动作 ---------------------------- */

  /** 接受动作：校验、落库。幂等（同一 eventId 只建一次），返回 { action, duplicate } */
  async acceptAction(id: string, validated: any): Promise<{ action: SurfaceAction; duplicate: boolean }> {
    const s = this.#must(id);
    const existing = s.actions.find((a) => a.eventId === validated.eventId);
    if (existing) return { action: existing, duplicate: true };
    if (s.status !== 'active') throw new SurfaceError(409, '工作台已归档，不能再执行动作');
    const action: import('./types.js').SurfaceAction = {
      id: newId('sa'),
      eventId: validated.eventId,
      name: validated.name,
      sourceComponentId: validated.sourceComponentId,
      context: validated.context,
      // payload 与草稿同理：用户输入的原文不落库，只留摘要，执行时已经拼进提示词
      ...(validated.payload !== undefined ? { payloadPreview: previewValue(validated.payload) } : {}),
      // 草稿原文不落库：动作记录只留 200 字摘要，重启后也用不着重放
      drafts: validated.drafts.map((d: { path: string; value: unknown }) => ({ path: d.path, preview: previewValue(d.value) })),
      baseRevision: validated.baseRevision,
      state: 'queued' as const,
      createdAt: nowIso(),
    };
    s.actions.push(action);
    await this.#save(s);
    return { action, duplicate: false };
  }

  action(id: string, actionId: string): { surface: StoredSurface; action: SurfaceAction } {
    const s = this.#must(id);
    if (typeof actionId !== 'string' || !ACTION_ID_RE.test(actionId)) throw new SurfaceError(404, '动作不存在');
    const a = s.actions.find((x) => x.id === actionId);
    if (!a) throw new SurfaceError(404, '动作不存在');
    return { surface: s, action: a };
  }

  async #updateAction(id: string, actionId: string, patch: Partial<SurfaceAction>): Promise<SurfaceAction> {
    const { surface, action } = this.action(id, actionId);
    Object.assign(action, patch);
    await this.#save(surface);
    return action;
  }

  markActionRunning(id: string, actionId: string, userNodeId?: string | null) {
    return this.#updateAction(id, actionId, { state: 'running', startedAt: nowIso(), userNodeId });
  }

  markActionDone(id: string, actionId: string, { assistantNodeId, resultingRevision, patchSummary }: { assistantNodeId?: string | null; resultingRevision?: number | null; patchSummary?: { changedPaths?: string[]; warnings?: string[] } | null }) {
    return this.#updateAction(id, actionId, {
      state: 'done', finishedAt: nowIso(), assistantNodeId, resultingRevision, patchSummary,
    });
  }

  markActionFailed(id: string, actionId: string, error: string) {
    return this.#updateAction(id, actionId, { state: 'failed', finishedAt: nowIso(), error });
  }

  /* ---------------------------- 生命周期 ---------------------------- */

  /**
   * 回退 / 分支切换后：锚点不在当前路径上的工作台归档。
   * 返回被归档的工作台 id 列表。
   */
  archiveDetached(sessionId: string, onPath: Set<string>, generation: number | null = null): string[] {
    const ids = [];
    for (const s of this.bySession(sessionId)) {
      if (s.status !== 'active') continue;
      // 锚点掉了 / 或者它是回退前那一代的（线程换了代，旧工作台不能接着执行）
      const detached = !onPath.has(s.anchorNodeId);
      const staleGen = generation !== null && (s.hermesGen ?? 0) !== generation;
      if (detached || staleGen) {
        this.#archive(s, detached ? 'anchor-rewound' : 'generation-rewound',
          detached ? '工作台已随回退归档' : '工作台属于回退前的代际，已归档');
        ids.push(s.id);
      }
    }
    return ids;
  }

  /** 记忆压缩引起深度线程换代时，同步迁移活跃工作台的代际号，避免工作台被误归档 */
  migrateHermesGen(sessionId: string, nextGen: number): number {
    let migrated = 0;
    for (const s of this.bySession(sessionId)) {
      if (s.status !== 'active') continue;
      s.hermesGen = nextGen;
      s.updatedAt = nowIso();
      putSurface(getDb(), s);
      migrated += 1;
    }
    return migrated;
  }

  /** 单独归档一个工作台（会话没了等场景） */
  async archive(id: string, reason: string): Promise<boolean> {
    const s = this.#must(id);
    if (s.status !== 'active') return false;
    this.#archive(s, reason, '工作台已归档');
    return true;
  }

  #archive(s: StoredSurface, reason: string, note: string): void {
    s.status = 'archived';
    s.archivedReason = reason;
    s.archivedAt = nowIso();
    for (const a of s.actions) {
      if (a.state === 'queued' || a.state === 'running') {
        a.state = 'failed';
        a.error = note;
        a.finishedAt = nowIso();
      }
    }
    this.#save(s);
  }

  /** 删除会话时一并删除 */
  removeSession(sessionId: string): void {
    const db = getDb();
    for (const s of this.bySession(sessionId)) {
      this.cache.delete(s.id);
      db.delete('actions', { surfaceId: s.id });
      db.delete('surfaceHistory', { surfaceId: s.id });
      db.delete('surfaces', { id: s.id });
    }
    emitSurfaceChange({ type: 'session_removed', sessionId });
  }

  /** 写入会话导出文件时附带工作台（含动作历史），导入时恢复 */
  exportAll() {
    return [...this.cache.values()].map((s) => JSON.parse(JSON.stringify(s)));
  }

  importAll(list: unknown): number {
    if (!Array.isArray(list)) return 0;
    let n = 0;
    for (const raw of list) {
      if (!isPlainObject(raw) || !SURFACE_ID_RE.test(raw.id) || !isPlainObject(raw.data) ||
          !Array.isArray(raw.components) || !Array.isArray(raw.actions)) continue;
      if (this.cache.has(raw.id)) continue;
      // 导入绕过创建路径的校验会持久化破坏性 surface：组件环让渲染栈溢出、
      // null 组件/动作让访问直接抛错、敏感输入绕过凭据收集禁令。
      // 合法导出本就是 normalizeComponent 的产物——重放校验是恒等变换,不损失合法数据
      if (raw.actions.some((a) => !isPlainObject(a) || typeof a.state !== 'string')) {
        console.warn(`[import] 拒绝坏工作台 ${raw.id}：动作条目形状无效`);
        continue;
      }
      const s = JSON.parse(JSON.stringify(raw));
      const normalized = [];
      let bad = null;
      for (const c of s.components) {
        const n = normalizeComponent(c);
        if (!n) { bad = '组件无效或违反输入组件契约'; break; }
        normalized.push(n);
      }
      if (!bad) {
        const graph = validateGraph(normalized);
        if (graph.errors.length) bad = graph.errors[0];
        else if (!graph.components.length) bad = '组件图无效';
        else s.components = graph.components;
      }
      if (!bad && s.computed !== undefined && s.computed !== null) {
        const comp = normalizeComputed(s.computed);
        if (!comp.ok) bad = comp.errors[0] || 'computed 无效';
        else if (Object.keys(comp.computed).length) s.computed = comp.computed;
        else delete s.computed;
      }
      if (bad) { console.warn(`[import] 拒绝坏工作台 ${raw.id}：${bad}`); continue; }
      for (const a of s.actions) {
        if (a.state === 'running' || a.state === 'queued') {
          a.state = 'unverified';
          a.error = UNVERIFIED_NOTE;
        }
      }
      this.cache.set(s.id, s);
      this.#save(s);
      n += 1;
    }
    return n;
  }
}

/** data 目录不存在时不要让读取抛错 */
export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}
