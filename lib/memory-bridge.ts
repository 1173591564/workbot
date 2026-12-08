/**
 * Workbot ↔ memory-manage 唯一宿主胶水层。
 *
 * 将 Workbot 的 ORM、会话树、配置、工作台事件与用量账本通过回调闭包注入到
 * 独立记忆引擎（packages/memory-manage，编译输出至 lib/memory-engine/），
 * 绝不在模块顶层同步触发 DB/Session IO，避免任何循环初始化问题。
 */
import path from 'node:path';
import { configureMemoryHost, hasMemoryHost } from './memory-engine/host.js';
import type { SurfaceLike } from './memory-engine/types.js';
import { getDb, inTx, loadSurfacesFromDb } from './orm/index.js';
import { getConfig, paths } from './config.js';
import {
  bumpHermesFloor,
  exportSessions,
  getSession,
  listSessionHeads,
  onSessionChange,
  onSessionDrop,
  pathOf,
  updateSession,
} from './sessions.js';
import { onSurfaceChange } from './surfaces.js';
import { computeSessionContextBudget, estimateTokens, normalizeUsage } from './token-budget.js';
import { recordUsage } from './usage.js';

export function ensureMemoryBridge(): void {
  if (hasMemoryHost()) return;
  configureMemoryHost({
    getDb: () => getDb(),
    inTx: <T>(fn: () => T) => inTx(fn),
    getDetailsDir: () => path.join(paths.DATA_DIR, 'details'),
    getConfig: () => getConfig(),
    getSession: (id: string) => getSession(id),
    listSessionHeads: () => listSessionHeads(),
    exportSessions: () => exportSessions(),
    pathOf: (session, upToId) => pathOf(session, upToId),
    updateSession: (id, patch) => updateSession(id, patch),
    bumpHermesFloor: (sessionId, minGen) => bumpHermesFloor(sessionId, minGen),
    onSessionChange: (fn) => onSessionChange(fn),
    onSessionDrop: (fn) => onSessionDrop(fn),
    onSurfaceChange: (fn) => onSurfaceChange((evt) => {
      if (evt.type === 'surface_upsert') {
        fn({ type: 'surface_upsert', surface: evt.surface as unknown as SurfaceLike });
      } else {
        fn(evt);
      }
    }),
    loadSurfaces: () => loadSurfacesFromDb(getDb()) as unknown as SurfaceLike[],
    estimateTokens: (text: string) => estimateTokens(text),
    computeSessionContextBudget: (session, cpHint) => computeSessionContextBudget(session, cpHint),
    normalizeUsage: (raw: unknown) => normalizeUsage(raw),
    recordUsage: (rec) => { recordUsage(rec); },
  });
}

ensureMemoryBridge();
