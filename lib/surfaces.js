/**
 * 工作台（surface）存储 —— 服务端权威状态。
 *
 * 每个工作台一份 JSON：data/surfaces/<id>.json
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
 *   - 每次版本变化原子落盘（先写临时文件再 rename）；
 *   - 字段版本 fieldRev 是冲突判断的唯一依据，补丁只给「值真的变了」的路径记新版本。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { applyPatch, normalizePatch, normalizeSurface, previewValue } from '../public/surface-contract.js';

const REVISIONS_KEPT = 50;
const ACTION_STATES = new Set(['queued', 'running', 'done', 'failed', 'unverified']);

export const SURFACE_ID_RE = /^sf-[0-9a-f]{16}$/;
export const ACTION_ID_RE = /^sa-[0-9a-f]{16}$/;
export const UNVERIFIED_NOTE = '待核实：执行过程中服务重启，结果未知；请人工确认后手动重试。';

const newId = (prefix) => `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
const nowIso = () => new Date().toISOString();
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export class SurfaceError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.name = 'SurfaceError';
    this.status = status;
    Object.assign(this, extra);
  }
}

/** 动作摘要：给客户端看的字段（不含参数原文） */
export function briefAction(a) {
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
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'surfaces');
    this.cache = new Map();
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    const names = (await fsp.readdir(this.dir)).filter((n) => n.endsWith('.json'));
    const recovered = [];
    for (const name of names) {
      const id = name.slice(0, -5);
      if (!SURFACE_ID_RE.test(id)) continue;
      let s;
      try {
        s = JSON.parse(await fsp.readFile(path.join(this.dir, name), 'utf8'));
      } catch {
        continue;   // 损坏的文件不阻塞启动，留给人工排查
      }
      this.cache.set(id, s);
      // 进程内没有「运行中」的任务：上次没跑完的动作结果未知，绝不自动重跑
      for (const a of s.actions || []) {
        if (a.state === 'running' || a.state === 'queued') {
          a.state = 'unverified';
          a.error = UNVERIFIED_NOTE;
          a.finishedAt = a.finishedAt || nowIso();
          recovered.push({ surfaceId: id, actionId: a.id });
        }
      }
      if (recovered.some((r) => r.surfaceId === id)) await this.#save(s);
    }
    return recovered;
  }

  async #save(surface) {
    surface.updatedAt = nowIso();
    const file = path.join(this.dir, `${surface.id}.json`);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(surface));
    await fsp.rename(tmp, file);
  }

  #must(id) {
    if (typeof id !== 'string' || !SURFACE_ID_RE.test(id)) throw new SurfaceError(404, '工作台不存在');
    const s = this.cache.get(id);
    if (!s) throw new SurfaceError(404, '工作台不存在');
    return s;
  }

  /** 给客户端的快照：动作只给摘要，参数与草稿原文不外发 */
  snapshot(id) {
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
      fieldRev: s.fieldRev,
      actions: s.actions.map(briefAction),
      updatedAt: s.updatedAt,
    };
  }

  get(id) { return this.#must(id); }
  has(id) { return typeof id === 'string' && SURFACE_ID_RE.test(id) && this.cache.has(id); }
  all() { return [...this.cache.values()]; }

  bySession(sessionId) {
    return [...this.cache.values()].filter((s) => s.sessionId === sessionId);
  }

  findAction(eventId) {
    for (const s of this.cache.values()) {
      const a = s.actions.find((x) => x.eventId === eventId);
      if (a) return { surface: s, action: a };
    }
    return null;
  }

  /** 深轮回答里带出完整工作台时创建 */
  async create({ sessionId, anchorNodeId, surface }) {
    const checked = normalizeSurface(surface);
    if (!checked.ok) throw new SurfaceError(422, `工作台无效：${checked.errors.join('；')}`);
    const id = newId('sf');
    const s = {
      id,
      sessionId,
      anchorNodeId,
      title: checked.surface.title,
      revision: 1,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      components: checked.surface.components,
      data: checked.surface.data,
      fieldRev: {},
      history: [{ revision: 1, at: nowIso(), origin: 'created' }],
      status: 'active',
      actions: [],
    };
    this.cache.set(id, s);
    await this.#save(s);
    return { surface: s, warnings: checked.warnings };
  }

  /**
   * 应用模型交付的补丁。至少改动一个字段版本号，否则视为空补丁（不落库）。
   * 只给「值真的变了」的路径记新版本，这样没被模型碰过的字段不会让用户的草稿过期。
   */
  async applyModelPatch(id, rawPatch) {
    const s = this.#must(id);
    if (s.status !== 'active') throw new SurfaceError(409, '工作台已归档，不能再修改');
    const checked = normalizePatch(rawPatch, s);
    if (!checked.ok) throw new SurfaceError(422, `补丁无效：${checked.errors.join('；')}`);
    const applied = applyPatch(s, checked.patch);
    if (!applied.ok) throw new SurfaceError(422, `补丁无效：${applied.errors.join('；')}`);
    const changed = applied.changedPaths.filter((p) => !s.fieldRev[p] || s.fieldRev[p] < s.revision + 1);
    if (!changed.length && applied.components.length === s.components.length &&
        applied.components.every((c, i) => c.id === s.components[i].id && JSON.stringify(c) === JSON.stringify(s.components[i]))) {
      return { surface: s, changedPaths: [], warnings: checked.warnings };
    }
    s.revision += 1;
    for (const p of changed) s.fieldRev[p] = s.revision;
    s.components = applied.components;
    s.data = applied.data;
    s.history.push({ revision: s.revision, at: nowIso(), origin: 'patch' });
    s.history = s.history.slice(-REVISIONS_KEPT);
    await this.#save(s);
    return { surface: s, changedPaths: changed, warnings: checked.warnings };
  }

  /* ---------------------------- 动作 ---------------------------- */

  /** 接受动作：校验、落库。幂等（同一 eventId 只建一次），返回 { action, duplicate } */
  async acceptAction(id, validated) {
    const s = this.#must(id);
    const existing = s.actions.find((a) => a.eventId === validated.eventId);
    if (existing) return { action: existing, duplicate: true };
    if (s.status !== 'active') throw new SurfaceError(409, '工作台已归档，不能再执行动作');
    const action = {
      id: newId('sa'),
      eventId: validated.eventId,
      name: validated.name,
      sourceComponentId: validated.sourceComponentId,
      context: validated.context,
      // payload 与草稿同理：用户输入的原文不落库，只留摘要，执行时已经拼进提示词
      ...(validated.payload !== undefined ? { payloadPreview: previewValue(validated.payload) } : {}),
      // 草稿原文不落库：动作记录只留 200 字摘要，重启后也用不着重放
      drafts: validated.drafts.map((d) => ({ path: d.path, preview: previewValue(d.value) })),
      baseRevision: validated.baseRevision,
      state: 'queued',
      createdAt: nowIso(),
    };
    s.actions.push(action);
    await this.#save(s);
    return { action, duplicate: false };
  }

  action(id, actionId) {
    const s = this.#must(id);
    if (typeof actionId !== 'string' || !ACTION_ID_RE.test(actionId)) throw new SurfaceError(404, '动作不存在');
    const a = s.actions.find((x) => x.id === actionId);
    if (!a) throw new SurfaceError(404, '动作不存在');
    return { surface: s, action: a };
  }

  async #updateAction(id, actionId, patch) {
    const { surface, action } = this.action(id, actionId);
    Object.assign(action, patch);
    await this.#save(surface);
    return action;
  }

  markActionRunning(id, actionId, userNodeId) {
    return this.#updateAction(id, actionId, { state: 'running', startedAt: nowIso(), userNodeId });
  }

  markActionDone(id, actionId, { assistantNodeId, resultingRevision, patchSummary }) {
    return this.#updateAction(id, actionId, {
      state: 'done', finishedAt: nowIso(), assistantNodeId, resultingRevision, patchSummary,
    });
  }

  markActionFailed(id, actionId, error) {
    return this.#updateAction(id, actionId, { state: 'failed', finishedAt: nowIso(), error });
  }

  /* ---------------------------- 生命周期 ---------------------------- */

  /**
   * 回退 / 分支切换后：锚点不在当前路径上的工作台归档。
   * 返回被归档的工作台 id 列表。
   */
  async archiveDetached(sessionId, onPath) {
    const ids = [];
    for (const s of this.bySession(sessionId)) {
      if (s.status === 'active' && !onPath.has(s.anchorNodeId)) {
        await this.#archive(s, 'anchor-rewound', '工作台已随回退归档');
        ids.push(s.id);
      }
    }
    return ids;
  }

  /** 单独归档一个工作台（会话没了等场景） */
  async archive(id, reason) {
    const s = this.#must(id);
    if (s.status !== 'active') return false;
    await this.#archive(s, reason, '工作台已归档');
    return true;
  }

  async #archive(s, reason, note) {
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
    await this.#save(s);
  }

  /** 删除会话时一并删除 */
  async removeSession(sessionId) {
    for (const s of this.bySession(sessionId)) {
      this.cache.delete(s.id);
      await fsp.rm(path.join(this.dir, `${s.id}.json`), { force: true });
    }
  }

  /** 写入会话导出文件时附带工作台（含动作历史），导入时恢复 */
  exportAll() {
    return [...this.cache.values()].map((s) => JSON.parse(JSON.stringify(s)));
  }

  async importAll(list) {
    if (!Array.isArray(list)) return 0;
    let n = 0;
    for (const raw of list) {
      if (!isPlainObject(raw) || !SURFACE_ID_RE.test(raw.id) || !isPlainObject(raw.data) ||
          !Array.isArray(raw.components) || !Array.isArray(raw.actions)) continue;
      if (this.cache.has(raw.id)) continue;
      const s = JSON.parse(JSON.stringify(raw));
      for (const a of s.actions) {
        if (a.state === 'running' || a.state === 'queued') {
          a.state = 'unverified';
          a.error = UNVERIFIED_NOTE;
        }
      }
      this.cache.set(s.id, s);
      await this.#save(s);
      n += 1;
    }
    return n;
  }
}

/** data 目录不存在时不要让读取抛错 */
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}
