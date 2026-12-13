import { onSessionDrop,
  listSessions,
  getSession,
  createSession,
  updateSession,
  deleteSession,
  setLeaf,
  pathOf,
  siblingsOf,
  deepestLeaf,
  findNode,
  importSessions,
  exportSessions,
  truncatePathFrom,
  bumpHermesFloor,
  markBoundarySeedNeeded,
} from './sessions.js';
import { isSessionBusy } from './session-lock.js';
import {
  UserError,
  MODELS,
} from './deepseek.js';
import {
  surfaces,
  deepRuns,
  surfaceQueue,
  listPendingBriefsForSession,
} from './workbench.js';
import { getSessionUsageSummary } from './usage.js';
import { computeSessionContextBudget } from './token-budget.js';
import {
  activeCheckpointForPath,
  exportAllCheckpoints,
  importCheckpoints,
  pruneDetachedCheckpoints,
  toBudgetCheckpointHint,
  updateManualMemory,
} from './memory.js';
import { compactSessionMemory } from './memory-compactor.js';
import { searchSessionsHybrid } from './search.js';
import { getBlocksBatch, getTurnRecallsMap } from './block-store.js';
import { listFeedbackForSession } from './feedback.js';
import { formatDateYmd } from './tokenizer.js';
import type { RecallItem } from './types.js';
import {
  json,
  readJsonBody,
} from './http-util.js';
import type { Req, Res, RouteCtx } from './http-util.js';
import { inTx } from './orm/index.js';

// 容量淘汰的级联：工作台缓存/行随会话一起清（手动 DELETE 走自己的路径,幂等不冲突）
onSessionDrop((sessionId) => surfaces.removeSession(sessionId));


export async function handleSessions(req: Req, res: Res, { pathname, method }: RouteCtx) {
  /* ---------- 会话 CRUD ---------- */
  if (pathname === '/api/sessions' && method === 'GET') {
    // q：会话搜索（标题 + 当前分支正文）。空/超长一律当没查，避免把查询串当正则之类的东西用
    let q = '';
    try {
      q = (new URL(req.url, 'http://localhost').searchParams.get('q') || '').trim().slice(0, 80);
    } catch {
      q = '';
    }
    const sessions = q ? await searchSessionsHybrid(q) : listSessions('');
    return json(res, 200, { sessions, query: q });
  }

  if (pathname === '/api/export' && method === 'GET') {
    return json(res, 200, {
      exportedAt: new Date().toISOString(),
      sessions: exportSessions(),
      surfaces: surfaces.exportAll(),
      memoryCheckpoints: exportAllCheckpoints(),
    });
  }

    if (pathname === '/api/import' && method === 'POST') {
    const body = await readJsonBody(req, 30_000_000);  // 迁移是全量历史，默认 2MB 不够
    const r = inTx(() => {
      const out: {
        imported: number;
        skipped: number;
        surfaces?: unknown;
        memoryCheckpoints?: unknown;
        orphanedSurfaces?: number;
      } = importSessions(body.sessions);
      // 孤儿工作台预过滤：宿主会话既不在库也不在本次导入里——
      // 外键约束下它根本插不进去,在事务内炸掉只会留下内存/库分叉
      const validIds = new Set(listSessions().map((s) => s.id));
      const surfaceList = Array.isArray(body.surfaces) ? body.surfaces : [];
      const reachable = [];
      let orphaned = 0;
      for (const sf of surfaceList) {
        if (sf && typeof sf.sessionId === 'string' && validIds.has(sf.sessionId)) reachable.push(sf);
        else orphaned += 1;
      }
      if (orphaned) console.warn(`[import] 丢弃 ${orphaned} 个孤儿工作台（宿主会话不存在）`);
      // 工作台按 id 补回（已存在的跳过）；排队中的动作标成待核实
      out.surfaces = surfaces.importAll(reachable);
      if (Array.isArray(body.memoryCheckpoints)) {
        out.memoryCheckpoints = importCheckpoints(body.memoryCheckpoints, validIds);
      }
      if (orphaned) out.orphanedSurfaces = orphaned;
      return out;
    });
    // 导入文件里若有孤儿工作台（会话没一起导入），当场归档，别等下次重启
    for (const sf of surfaces.all()) {
      if (sf.status === 'active' && !getSession(sf.sessionId)) await surfaces.archive(sf.id, 'session-missing');
    }
    return json(res, 200, r);
  }

  if (pathname === '/api/sessions' && method === 'POST') {
    const body = await readJsonBody(req);
    const s = createSession({ model: MODELS.includes(body.model) ? body.model : MODELS[0] });
    return json(res, 200, { session: s });
  }

  const sessionMatch = pathname.match(/^\/api\/sessions\/([\w-]+)(\/rewind|\/memory|\/compact)?$/);
  if (sessionMatch) {
    const id = sessionMatch[1];
    const sub = sessionMatch[2] || '';
    const s = getSession(id);
    if (!s) throw new UserError('会话不存在', 404);

    if (sub === '/memory' && method === 'GET') {
      const cp = activeCheckpointForPath(s);
      return json(res, 200, {
        checkpoint: cp,
        contextBudget: computeSessionContextBudget(s, toBudgetCheckpointHint(cp)),
      });
    }

    if (sub === '/memory' && method === 'PUT') {
      const body = await readJsonBody(req);
      const memIn = body && typeof body.memory === 'object' ? body.memory : body;
      const cp = updateManualMemory(s, memIn || {});
      const fresh = getSession(id) || s;
      return json(res, 200, {
        ok: true,
        checkpoint: cp,
        contextBudget: computeSessionContextBudget(fresh, toBudgetCheckpointHint(cp)),
      });
    }

    if (sub === '/compact' && method === 'POST') {
      if (deepRuns.has(id) || isSessionBusy(id)) {
        throw new UserError('这个会话正在执行任务，等它答完再压缩记忆', 409);
      }
      const body = await readJsonBody(req);
      const focus = typeof body?.focus === 'string' ? body.focus.trim().slice(0, 400) : undefined;
      const keepRecentTurns = typeof body?.keepRecentTurns === 'number' ? body.keepRecentTurns : undefined;
      const activeTitles = surfaces.bySession(id)
        .filter((sf) => sf.status === 'active')
        .map((sf) => sf.title)
        .filter(Boolean);
      const prevGen = s.hermesGen || 0;
      const result = await compactSessionMemory({
        session: s,
        trigger: 'manual',
        focus,
        keepRecentTurns,
        activeSurfaceTitles: activeTitles,
        onCompactionCommitted: (sid: string) => {
          const live = getSession(sid);
          if (live?.hermesId && live.hermesGen) surfaces.migrateHermesGen(sid, live.hermesGen);
        },
      });
      const fresh = getSession(id) || s;
      const nextGen = fresh.hermesGen || 0;
      const hermesRotated = !!fresh.hermesId && nextGen > prevGen;
      return json(res, 200, {
        ok: true,
        ...result,
        hermesRotated,
        hermesGen: nextGen,
        contextBudget: computeSessionContextBudget(fresh, toBudgetCheckpointHint(result.checkpoint)),
      });
    }

    if (!sub && method === 'GET') {
      // 前端要画「当前分支」和每个分支点的 ‹ 1/2 ›，这里一次算好，
      // 省得把整棵树丢给浏览器再让它自己走一遍。
      const path = pathOf(s);
      const branches: Record<string, { index: number; count: number; ids: string[] }> = {};
      for (const n of path) {
        const sibs = siblingsOf(s, n);
        if (sibs.length > 1) {
          branches[n.id] = {
            index: sibs.findIndex((x) => x.id === n.id) + 1,
            count: sibs.length,
            ids: sibs.map((x) => x.id),
          };
        }
      }
      // 工作台跟着锚点消息走：只给当前分支上的，前端按 anchorNodeId 挂载
      const onPath = new Set(path.map((n) => n.id));
      const activeCp = activeCheckpointForPath(s);

      // 还原当前路径上每条回答的跨会话记忆卡片与 👍/👎/已过时/工具补捞状态
      const recalls: Record<string, { userNodeId: string; items: RecallItem[] }> = {};
      try {
        const userIdsOnPath = path.filter((n) => n.role === 'user').map((n) => n.id);
        const turnRecallMap = userIdsOnPath.length ? getTurnRecallsMap(userIdsOnPath) : new Map();
        const fbRows = listFeedbackForSession(s.id);
        const fbByTurnAndBlock = new Map<string, (typeof fbRows)[number]>();
        const rescuedByTurn = new Map<string, Array<(typeof fbRows)[number]>>();
        const allReferencedBlockIds = new Set<string>();
        for (const rec of turnRecallMap.values()) {
          for (const bid of rec.blockIds) allReferencedBlockIds.add(bid);
        }
        for (const fb of fbRows) {
          fbByTurnAndBlock.set(`${fb.userNodeId}::${fb.blockId}`, fb);
          if (fb.wasMissed) {
            let list = rescuedByTurn.get(fb.userNodeId);
            if (!list) { list = []; rescuedByTurn.set(fb.userNodeId, list); }
            list.push(fb);
            allReferencedBlockIds.add(fb.blockId);
          }
        }
        if (allReferencedBlockIds.size > 0) {
          const blockMeta = getBlocksBatch([...allReferencedBlockIds]);
          const sessTitleCache = new Map<string, string>();
          const titleOf = (sid: string) => {
            if (sessTitleCache.has(sid)) return sessTitleCache.get(sid)!;
            const t = getSession(sid)?.title || '历史对话';
            sessTitleCache.set(sid, t);
            return t;
          };
          for (const n of path) {
            if (n.role !== 'assistant' || !n.parentId) continue;
            const uid = n.parentId;
            const tr = turnRecallMap.get(uid);
            const rescued = rescuedByTurn.get(uid) || [];
            if (!tr && !rescued.length) continue;
            const items: RecallItem[] = [];
            const seen = new Set<string>();
            if (tr?.payload?.blocks?.length) {
              for (const b of tr.payload.blocks) {
                seen.add(b.blockId);
                const meta = blockMeta.get(b.blockId);
                const fb = fbByTurnAndBlock.get(`${uid}::${b.blockId}`);
                const sid = meta?.sessionId || '';
                items.push({
                  blockId: b.blockId,
                  sessionId: sid,
                  sessionTitle: sid ? titleOf(sid) : '历史对话',
                  nodeId: meta?.assistantNodeId || meta?.userNodeId || null,
                  snippet: (b.q || b.a || '').replace(/\s+/g, ' ').slice(0, 140),
                  score: fb ? fb.baseScore : 0.7,
                  matchType: 'hybrid',
                  sourceDate: b.date || (meta ? formatDateYmd(meta.createdAt) || '' : ''),
                  sourceCreatedAt: meta?.createdAt,
                  attachmentsCount: b.attachments?.length || undefined,
                  supersededBy: meta?.supersededBy ?? null,
                  feedback: fb?.label ?? null,
                  feedbackReason: fb?.reason || '',
                  wasMissed: fb?.wasMissed || undefined,
                });
              }
            }
            for (const rf of rescued) {
              if (seen.has(rf.blockId)) continue;
              seen.add(rf.blockId);
              const meta = blockMeta.get(rf.blockId);
              const sid = meta?.sessionId || '';
              const refSess = sid ? getSession(sid) : null;
              const uRef = meta?.userNodeId ? refSess?.nodes?.find((x) => x.id === meta.userNodeId) : null;
              const aRef = meta?.assistantNodeId ? refSess?.nodes?.find((x) => x.id === meta.assistantNodeId) : null;
              const snip = String(uRef?.content || aRef?.content || '').replace(/\s+/g, ' ').slice(0, 140);
              items.push({
                blockId: rf.blockId,
                sessionId: sid,
                sessionTitle: refSess?.title || '历史对话',
                nodeId: meta?.assistantNodeId || meta?.userNodeId || null,
                snippet: snip || '由记忆工具补召回的历史块',
                score: rf.baseScore,
                matchType: 'hybrid',
                sourceDate: meta ? formatDateYmd(meta.createdAt) || '' : '',
                sourceCreatedAt: meta?.createdAt,
                supersededBy: meta?.supersededBy ?? null,
                feedback: rf.label ?? 2,
                feedbackReason: rf.reason || 'tool_rescue',
                wasMissed: true,
              });
            }
            if (items.length) recalls[n.id] = { userNodeId: uid, items };
          }
        }
      } catch { /* 持久化记忆卡片还原失败不阻断会话打开 */ }

      return json(res, 200, {
        surfaces: surfaces.bySession(s.id)
          .filter((sf) => onPath.has(sf.anchorNodeId))
          .map((sf) => surfaces.snapshot(sf.id)),
        pendingBriefs: listPendingBriefsForSession(s.id, onPath, s.hermesGen || 0),
        sessionUsage: getSessionUsageSummary(s.id),
        memoryCheckpoint: activeCp,
        contextBudget: computeSessionContextBudget(s, toBudgetCheckpointHint(activeCp)),
        recalls,
        session: {
          id: s.id,
          title: s.title,
          model: s.model,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          leafId: s.leafId || null,
          hermesId: s.hermesId || null,
          hermesGen: s.hermesGen || 0,
          deepRunning: deepRuns.has(s.id)
            ? (() => {
                const r = deepRuns.get(s.id);
                return {
                  startedAt: r.startedAt,
                  recovering: r.recovering || undefined,
                  content: r.content || '',
                  reasoning: r.reasoning || '',
                  tools: r.tools || [],
                };
              })()
            : null,
          messages: path.map((n) => ({
            id: n.id,
            parentId: n.parentId || null,
            role: n.role,
            content: n.content,
            reasoning: n.reasoning,
            tools: n.tools,
            model: n.model,
            files: n.files,
            annotations: n.annotations,
            artifactHtml: n.artifactHtml,
            deep: n.deep || undefined,
            usage: n.usage || undefined,
          })),
          branches,
        },
      });
    }

    if (!sub && method === 'PATCH') {
      const body = await readJsonBody(req);
      const archivedSurfaces = inTx(() => {
        // leafId 支持三种写法：具体节点 → 切分支；'prev'/'next' 配合 leafIdFrom 走兄弟节点
        if (body.leafId === 'prev' || body.leafId === 'next') {
          const from = body.leafIdFrom ? findNode(s, String(body.leafIdFrom)) : null;
          if (!from) throw new UserError('找不到要切换的消息', 400);
          const sibs = siblingsOf(s, from);
          const i = sibs.findIndex((x) => x.id === from.id);
          const next = sibs[body.leafId === 'prev' ? i - 1 : i + 1];
          if (next) setLeaf(id, deepestLeaf(s, next.id));
        } else {
          // 显式白名单——body 整体传给 updateSession 会把 forceHermes/hermesId/
          // deepSeedPending 等内部控制字段暴露给客户端（可任意重绑 hermes 线程）
          const allowed: { title?: string; model?: string; leafId?: string | null } = {};
          if (typeof body.title === 'string') allowed.title = body.title;
          if (typeof body.model === 'string') allowed.model = body.model;
          if (body.leafId !== undefined) allowed.leafId = body.leafId;
          updateSession(id, allowed);
        }
        const fresh = getSession(id);
        if (body.leafId !== undefined && fresh && fresh.leafId !== s.leafId) {
          markBoundarySeedNeeded(id);
        }
        // 切分支后，锚点不在当前分支上的工作台归档：旧工作台不能再执行动作
        return surfaces.archiveDetached(id, new Set(pathOf(fresh).map((n) => n.id)));
      });
      const fresh = getSession(id);
      return json(res, 200, {
        archivedSurfaces,
        session: {
          id: fresh.id,
          title: fresh.title,
          model: fresh.model,
          updatedAt: fresh.updatedAt,
          leafId: fresh.leafId || null,
        },
      });
    }

    // 深度会话回退: 截断到 targetUserNode 之前(含该条),hermes 线程换代,
    // 下次深发时以压缩摘要播种新线程（近 8 条×400 字）——hermes API 无原生截断,这是验证过的最佳逼近
    if (method === 'POST' && pathname.endsWith('/rewind')) {
      const body = await readJsonBody(req);
      if (!s.hermesId) throw new UserError('只有深度会话支持回退', 400);
      if (deepRuns.has(id)) throw new UserError('任务还在执行中，等它跑完再回退', 409);
      if (typeof body.hermesGen === 'number' && body.hermesGen !== (s.hermesGen || 0)) {
        throw new UserError('会话已回退到新代际，请刷新页面后重试', 409);
      }
      const targetId = String(body.nodeId || '');
      const result = inTx(() => {
        const removed = truncatePathFrom(id, targetId);
        if (!removed.length) throw new UserError('回退锚点无效', 404);
        // 线程换代: cb-<sid> → cb-<sid>-rN,旧线程封存为只读遗迹
        // base 由会话 id 确定性生成——从 hermesId 字符串反推会把
        // 合法会话 id 的尾部（如 demo-r1）误当版本号剥掉,换代失效
        const base = `cb-${id}`;
        const gen = (s.hermesGen || 0) + 1;
        updateSession(id, { hermesId: `${base}-r${gen}`, hermesGen: gen, forceHermes: true, deepSeedPending: true });
        bumpHermesFloor(id, gen);
        markBoundarySeedNeeded(id);
        surfaceQueue.delete(id);
        // 被回退掉的消息上的工作台随之归档（含还在排队的动作）
        const freshAfterRewind = getSession(id);
        const archivedSurfaces = surfaces.archiveDetached(id, new Set(pathOf(freshAfterRewind).map((n) => n.id)), gen);
        if (freshAfterRewind) pruneDetachedCheckpoints(freshAfterRewind);
        return { removed, hermesId: `${base}-r${gen}`, hermesGen: gen, archivedSurfaces };
      });
      return json(res, 200, { ok: true, removed: result.removed.length, hermesId: result.hermesId, hermesGen: result.hermesGen, archivedSurfaces: result.archivedSurfaces });
    }

    if (!sub && method === 'DELETE') {
      // 与 rewind 同口径：任务执行中（含快速通道在跑）拒绝删除——否则继续消耗资源执行,
      // 且重导入同 id 会话后任务收尾会把回答写进不是原来那棵树的会话
      if (deepRuns.has(id) || isSessionBusy(id)) throw new UserError('这个会话还有任务正在执行中，等它跑完再删', 409);
      inTx(() => {
        deleteSession(id);
        surfaces.removeSession(id);
        surfaceQueue.delete(id);
      });
      return json(res, 200, { ok: true });
    }
  }

  return false;
}
