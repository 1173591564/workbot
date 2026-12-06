import {
  getSession,
  pathOf,
} from './sessions.js';
import { UserError } from './deepseek.js';
import {
  SurfaceError,
  briefAction,
} from './surfaces.js';
import { validateActionRequest } from '../public/surface-contract.js';
import {
  surfaces,
  deepRuns,
  surfaceQueue,
  beginDeepRun,
  releaseDeepRun,
  runSurfaceAction,
  pumpSurfaceQueue,
  surfaceRunning,
  openSse,
  getPendingBrief,
  retrySurfaceFromBrief,
} from './workbench.js';
import {
  json,
  readJsonBody,
} from './http-util.js';
import type { Req, Res, RouteCtx } from './http-util.js';


export async function handleSurfaces(req: Req, res: Res, { pathname, method }: RouteCtx) {
  /* ---------- 工作台独立重试（复用已落盘 ui-brief，不重跑 Hermes） ---------- */
  if (pathname === '/api/surfaces/retry') {
    if (method !== 'POST') throw new UserError('方法不允许', 405);
    const body = await readJsonBody(req);
    const nodeId = typeof body?.nodeId === 'string' ? body.nodeId.trim() : '';
    if (!nodeId || !/^[\w-]+$/.test(nodeId)) throw new UserError('缺少有效的 nodeId', 400);
    const rec = getPendingBrief(nodeId);
    if (!rec) throw new SurfaceError(404, '找不到可重试的工作台简报（可能已完成或已过期）');
    if (deepRuns.has(rec.sessionId)) throw new SurfaceError(409, '该会话当前有深度任务在执行，请稍后再试');

    const lock = beginDeepRun(rec.sessionId, { startedAt: Date.now() });
    const sse = openSse(res);
    try {
      await retrySurfaceFromBrief(nodeId, sse.send);
    } finally {
      sse.close();
      if (releaseDeepRun(rec.sessionId, lock)) void pumpSurfaceQueue(rec.sessionId);
    }
    res.end();
    return true;
  }

  /* ---------- 工作台：快照查询与动作 ---------- */
  const surfaceMatch = pathname.match(/^\/api\/surfaces\/(sf-[0-9a-f]{16})(\/actions)?$/);
  if (surfaceMatch) {
    const surfaceId = surfaceMatch[1];

    if (method === 'GET' && !surfaceMatch[2]) {
      return json(res, 200, { surface: surfaces.snapshot(surfaceId), running: surfaceRunning(surfaceId) });
    }

    if (method === 'POST' && surfaceMatch[2]) {
      const body = await readJsonBody(req);
      const surface = surfaces.get(surfaceId);
      const session = getSession(surface.sessionId);
      if (!session) throw new SurfaceError(409, '工作台所属的会话已删除');

      // 幂等：同一个 eventId 只受理一次，重放直接回放已受理的那一条
      const claimed = typeof body?.eventId === 'string' ? surfaces.findAction(body.eventId) : null;
      if (claimed) {
        if (claimed.surface.id !== surfaceId) throw new SurfaceError(409, 'eventId 已被另一个工作台使用');
        return json(res, 200, {
          duplicate: true,
          action: briefAction(claimed.action),
          surface: surfaces.snapshot(surfaceId),
          running: surfaceRunning(surfaceId),
        });
      }

      // 归档判断放在校验之前：回退/切分支后的旧工作台一律不能再执行动作
      const onPath = new Set(pathOf(session).map((n) => n.id));
      const genMismatch = surface.hermesGen != null && surface.hermesGen !== (session.hermesGen || 0);
      if (surface.status !== 'active' || !onPath.has(surface.anchorNodeId) || genMismatch) {
        if (surface.status === 'active') await surfaces.archiveDetached(session.id, onPath, session.hermesGen || 0);
        throw new SurfaceError(409, '工作台已归档，不能再执行动作', { snapshot: surfaces.snapshot(surfaceId) });
      }

      const validated = validateActionRequest(body, surface);
      if (!validated.ok) throw new UserError(validated.errors[0], 400);
      // 过期版本不执行：用户没见过的服务端改动，不能被一次动作悄悄带走
      if (validated.stale.length) {
        throw new SurfaceError(409, '工作台已更新，请先确认冲突再试', {
          stale: validated.stale,
          snapshot: surfaces.snapshot(surfaceId),
        });
      }

      // 先落库再执行：之后即使服务重启，这个动作也留有「待核实」的痕迹
      const { action } = await surfaces.acceptAction(surfaceId, validated.action);
      const drafts = validated.action.drafts;

      if (deepRuns.has(session.id) || surfaceQueue.get(session.id)?.length) {
        const queue = surfaceQueue.get(session.id) || [];
        queue.push({ surfaceId, actionId: action.id, drafts, payload: validated.action.payload });
        surfaceQueue.set(session.id, queue);
        return json(res, 202, {
          action: briefAction(action),
          surface: surfaces.snapshot(surfaceId),
          running: surfaceRunning(surfaceId),
        });
      }

      // 锁空闲：立刻执行并把进度流给客户端（与 /api/chat 同一套 SSE 语义）
      const lock = beginDeepRun(session.id, { startedAt: Date.now(), surfaceId, actionId: action.id });
      const sse = openSse(res);
      try {
        await runSurfaceAction(session, surface, action, drafts, sse.send, validated.action.payload);
      } finally {
        sse.close();
        if (releaseDeepRun(session.id, lock)) void pumpSurfaceQueue(session.id);
      }
      res.end();
      return true;
    }

    throw new UserError('方法不允许', 405);
  }

  return false;
}
