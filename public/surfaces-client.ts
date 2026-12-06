/* 工作台客户端：快照、草稿、动作流、轮询。 */
import { errorField } from './errors.js';
import { evaluateComputed, resolveContext } from './surface-contract.js';
import {
  draftList,
  draftStorageFull,
  effectiveData,
  getDrafts,
  mergeSnapshot,
  resolveConflict,
  setDraft,
} from './surface-drafts.js';
import { createSurfaceView } from './surface-renderer.js';
import { isNarrowViewport } from './layout.js';
import { state, els, hooks } from './store.js';
import { api, authHeaders, showAuthGate, toast } from './http.js';


/* ============ 6.5 工作台（Hermes 双向 Generative UI） ============
   服务端持有权威快照（版本号 + 字段版本），这里只做三件事：
   渲染快照、保管本地草稿、把用户点按钮的动作发出去。
   草稿与快照的合并规则在 surface-drafts.js / surface-contract.js。 */

/** 服务端工作台快照（会话详情、动作结果、轮询对账都是这一份形状） */
export interface SurfaceSnapshot {
  surfaceId: string;
  sessionId?: string;
  anchorNodeId?: string;
  title: string;
  revision: number;
  status: 'active' | 'archived';
  archivedReason?: string | null;
  createdAt?: string;
  updatedAt?: string;
  components: { id: string; type?: string; [k: string]: any }[];
  data: any;
  computed?: Record<string, any> | null;
  buildTrace?: { id: string; label: string; status: 'running' | 'done' | 'warn'; detail?: string; ms?: number }[] | null;
  fieldRev: Record<string, number>;
  actions: { name?: string; state: string; error?: string | null; resultingRevision?: number | null }[];
}

export const surfaceFor = (nodeId: string | null) => [...state.surfaces.values()].find((s) => s.anchorNodeId === nodeId);
export const surfaceBusy = (snapshot: SurfaceSnapshot) => snapshot.actions.some((a) => a.state === 'queued' || a.state === 'running');

/** 会话详情里的工作台快照 → 本地状态；草稿按三方规则合进去（冲突不覆盖，只标记） */
export function syncSessionSurfaces(list: SurfaceSnapshot[] | null | undefined) {
  const next = new Map<string, SurfaceSnapshot>();
  for (const snapshot of list || []) {
    const prev = state.surfaces.get(snapshot.surfaceId);
    if (prev && prev.revision > snapshot.revision) {
      next.set(snapshot.surfaceId, prev);
      continue;
    }
    // 动作终态反射不能系在轮询时序上：ORM 写穿透让动作毫秒级完成，聊天结束的
    // 会话同步往往比 4s 轮询先看到终态。无论哪条路径先看到「忙→终态」迁移，
    // 反馈都在这个漏斗里落成 flash——静默对账吃掉完成提示的竞态不存在第二条命。
    const mine = inFlight.get(snapshot.surfaceId);
    const mineSettled = !!(mine && settled(snapshot, mine.eventId));
    if (prev && !state.surfaceFlashes.has(snapshot.surfaceId)) {
      const wasBusy = prev.actions.some((a: { state: string }) => a.state === 'queued' || a.state === 'running');
      const changed = prev.actions.length !== snapshot.actions.length || prev.revision !== snapshot.revision;
      const last = snapshot.actions.at(-1);
      if ((wasBusy || mineSettled) && changed && last) {
        if (last.state === 'failed' || last.state === 'unverified') {
          setSurfaceFlash(snapshot.surfaceId, last.error || '待核实', true);
        } else if (last.state === 'done') {
          setSurfaceFlash(snapshot.surfaceId, last.resultingRevision
            ? `已更新到 v${snapshot.revision}`
            : '已完成，工作台没有变化');
        }
      }
    }
    next.set(snapshot.surfaceId, snapshot);
    mergeSnapshot(snapshot.surfaceId, snapshot);
    if (mineSettled) clearInFlight(snapshot.surfaceId);
  }
  state.surfaces = next;
  restorePendingInFlight();
}

/** 任何途径拿到的新快照（动作结果、轮询对账、流式结束）都走这里：版本不回退 */
export function applySnapshot(snapshot: SurfaceSnapshot) {
  if (!snapshot?.surfaceId) return;
  if (snapshot.sessionId && state.sessionId && snapshot.sessionId !== state.sessionId) return;
  const prev = state.surfaces.get(snapshot.surfaceId);
  if (prev && prev.revision > snapshot.revision) return;
  state.surfaces.set(snapshot.surfaceId, snapshot);
  const { conflicts } = mergeSnapshot(snapshot.surfaceId, snapshot);
  const view = state.surfaceViews.get(snapshot.surfaceId);
  if (view) view.update(snapshot, getDrafts(snapshot.surfaceId));
  if (conflicts.length) toast(`有 ${conflicts.length} 个字段被 Hermes 更新过，请确认冲突`, true);
  scheduleHeightRefresh();
}

const recentHighlights = new Map<string, { componentIds?: string[]; paths?: string[]; until: number }>();

function rememberHighlight(surfaceId: string, componentIds?: string[], paths?: string[]) {
  if (!componentIds?.length && !paths?.length) return;
  recentHighlights.set(surfaceId, { componentIds, paths, until: Date.now() + 2000 });
}

export function syncPendingBriefs(list: { nodeId: string; title: string; error?: string }[] | null | undefined) {
  const next = new Map<string, { nodeId: string; title: string; error?: string }>();
  for (const item of list || []) {
    if (item && typeof item.nodeId === 'string') next.set(item.nodeId, item);
  }
  state.pendingBriefs = next;
}

/** 为 GUI Synthesizer 失败的消息挂载持久化重试卡片（刷新/重绘后仍可一键重编译，无需重跑 Hermes） */
export function mountPendingBrief(msgNode: HTMLElement, item: { nodeId: string; title: string; error?: string }) {
  const key = `pending-${item.nodeId}`;
  const placeholder: SurfaceSnapshot = {
    surfaceId: key,
    sessionId: state.sessionId || undefined,
    title: item.title || '交互工作台',
    revision: 1,
    status: 'active',
    components: [],
    data: {},
    fieldRev: {},
    actions: [],
  };
  let liveId = key;
  const current = () => state.surfaces.get(liveId) || placeholder;
  const view = createSurfaceView({
    snapshot: placeholder,
    drafts: {},
    streaming: false,
    isBusy: () => state.surfaceRuns.has(liveId) || inFlight.has(liveId),
    onDraft: (path, value) => {
      view.setDrafts(setDraft(liveId, current(), path, value), path);
      scheduleHeightRefresh();
    },
    onResolve: (path, choice) => {
      view.setDrafts(resolveConflict(liveId, current(), path, choice));
      scheduleHeightRefresh();
    },
    onAction: (button) => runSurfaceAction(liveId, button),
    onRetry: (retryId) => { void retrySurfaceSynthesis(retryId, view, msgNode); },
  });
  (view as any).__rebindId = (nextId: string) => { liveId = nextId; };
  view.finalizeStream(null, {
    ok: false,
    error: item.error || '工作台构建未完成，可点击下方按钮重试',
    retryNodeId: item.nodeId,
  });
  msgNode.querySelector('.prose')?.after(view.node);
  return view;
}

export function mountSurface(msgNode: HTMLElement, snapshot: SurfaceSnapshot) {
  const surfaceId = snapshot.surfaceId;
  const current = () => state.surfaces.get(surfaceId) || snapshot;
  const view = createSurfaceView({
    snapshot,
    drafts: getDrafts(surfaceId),
    isBusy: () => state.surfaceRuns.has(surfaceId) || inFlight.has(surfaceId),
    onDraft: (path, value) => {
      view.setDrafts(setDraft(surfaceId, current(), path, value), path);
      if (draftStorageFull()) toastOnce('draft-full', '本地存储已满，工作台草稿在刷新后会丢失', true);
      scheduleHeightRefresh();
    },
    onResolve: (path, choice) => {
      view.setDrafts(resolveConflict(surfaceId, current(), path, choice));
      scheduleHeightRefresh();
    },
    onAction: (button) => runSurfaceAction(surfaceId, button),
  });
  msgNode.querySelector('.prose').after(view.node);
  state.surfaceViews.set(surfaceId, view);
  // 上一条动作的结果提示：重画后接着显示，直到下一次动作
  const flash = state.surfaceFlashes.get(surfaceId);
  if (flash) view.setFlash(flash.text, flash.err);
  const hi = recentHighlights.get(surfaceId);
  if (hi && hi.until > Date.now()) view.highlightUpdated(hi.componentIds, hi.paths);
  else recentHighlights.delete(surfaceId);
  return view;
}

/** 正在流式构建中的视图：streamId → { view, surfaceId, mode } */
const streamingViews = new Map<string, { view: any; key: string; mode: 'create' | 'patch' }>();

/**
 * 消费对话流里的流式工作台事件（surface_start / surface_op / surface_trace / surface_end）。
 * 桌面宽屏自动推开右侧分栏现场观看构建；手机窄屏先在内联卡片滚构建轨迹，不抢屏。
 */
export function handleStreamSurfaceEvent(msgNode: HTMLElement, evt: any): { finalizedSnapshot?: SurfaceSnapshot } {
  const streamId = String(evt.streamId || '');
  if (!streamId) return {};

  if (evt.type === 'surface_start') {
    if (evt.mode === 'patch' && evt.surfaceId) {
      const existing = state.surfaceViews.get(evt.surfaceId);
      if (existing) {
        streamingViews.set(streamId, { view: existing, key: evt.surfaceId, mode: 'patch' });
        existing.pushTrace({ id: 'patch-start', label: '开始局部更新工作台', status: 'running' });
      }
      return {};
    }
    const placeholder: SurfaceSnapshot = {
      surfaceId: streamId,
      sessionId: state.sessionId || undefined,
      title: evt.title || '正在构建工作台…',
      revision: 1,
      status: 'active',
      components: [],
      data: {},
      fieldRev: {},
      actions: [],
    };
    let liveId = streamId;
    const current = () => state.surfaces.get(liveId) || placeholder;
    const view = createSurfaceView({
      snapshot: placeholder,
      drafts: {},
      streaming: true,
      isBusy: () => state.surfaceRuns.has(liveId) || inFlight.has(liveId),
      onDraft: (path, value) => {
        view.setDrafts(setDraft(liveId, current(), path, value), path);
        if (draftStorageFull()) toastOnce('draft-full', '本地存储已满，工作台草稿在刷新后会丢失', true);
        scheduleHeightRefresh();
      },
      onResolve: (path, choice) => {
        view.setDrafts(resolveConflict(liveId, current(), path, choice));
        scheduleHeightRefresh();
      },
      onAction: (button) => runSurfaceAction(liveId, button),
      onRetry: (retryId) => { void retrySurfaceSynthesis(retryId, view, msgNode); },
    });
    msgNode.querySelector('.prose')?.after(view.node);
    state.surfaces.set(streamId, placeholder);
    state.surfaceViews.set(streamId, view);
    streamingViews.set(streamId, {
      view,
      key: streamId,
      mode: 'create',
    });
    // 桌面端自动推开右侧分栏观看「实时搭界面」，手机窄屏保持内联卡片滚步骤
    if (!isNarrowViewport()) {
      queueMicrotask(() => { if (view.node.isConnected) view.setExpanded(true); });
    }
    // 把 liveId 迁移钩挂到视图上，finalize 时由 surface_end 切换到真 surfaceId
    (view as any).__rebindId = (nextId: string) => { liveId = nextId; };
    scheduleHeightRefresh();
    return {};
  }

  const entry = streamingViews.get(streamId);
  if (!entry) return {};

  if (evt.type === 'surface_op') {
    entry.view.applyStreamOp(evt.op);
    if (evt.op?.op === 'meta' && typeof evt.op.title === 'string') {
      const snap = state.surfaces.get(entry.key);
      if (snap) snap.title = evt.op.title;
      if (entry.view.isExpanded?.()) hooks.surfaceExpanded?.(entry.key, { restored: true });
    }
    scheduleHeightRefresh();
    return {};
  }

  if (evt.type === 'surface_trace') {
    entry.view.pushTrace(evt.item);
    return {};
  }

  if (evt.type === 'surface_end') {
    streamingViews.delete(streamId);
    if (evt.ok && evt.surface) {
      const realId = evt.surface.surfaceId as string;
      if (entry.mode === 'create' && realId && realId !== entry.key) {
        (entry.view as any).__rebindId?.(realId);
        state.surfaces.delete(entry.key);
        state.surfaceViews.delete(entry.key);
        state.surfaces.set(realId, evt.surface);
        state.surfaceViews.set(realId, entry.view);
        if (state.panel?.openWbs?.has(entry.key)) {
          state.panel.openWbs.delete(entry.key);
          state.panel.openWbs.add(realId);
        }
        if (state.panel?.tab === `wb:${entry.key}`) state.panel.tab = `wb:${realId}`;
      } else if (realId) {
        state.surfaces.set(realId, evt.surface);
      }
      if (evt.surface?.anchorNodeId) state.pendingBriefs.delete(evt.surface.anchorNodeId);
      mergeSnapshot(realId, evt.surface);
      rememberHighlight(realId, evt.changedComponentIds, evt.changedPaths);
      entry.view.finalizeStream(evt.surface, {
        ok: true,
        trace: evt.trace,
        drafts: getDrafts(realId),
        changedComponentIds: evt.changedComponentIds,
        changedPaths: evt.changedPaths,
      });
      if (entry.view.isExpanded?.()) hooks.surfaceExpanded?.(realId, { restored: true });
      scheduleHeightRefresh();
      return { finalizedSnapshot: evt.surface };
    }
    if (entry.mode === 'create') {
      const prevTitle = state.surfaces.get(entry.key)?.title || '交互工作台';
      state.surfaces.delete(entry.key);
      state.surfaceViews.delete(entry.key);
      if (entry.view.isExpanded?.()) entry.view.setExpanded(false);
      if (evt.retryNodeId) {
        state.pendingBriefs.set(evt.retryNodeId, {
          nodeId: evt.retryNodeId,
          title: prevTitle,
          error: evt.error,
        });
      }
    }
    entry.view.finalizeStream(null, {
      ok: false,
      error: evt.error,
      trace: evt.trace,
      retryNodeId: evt.retryNodeId,
    });
    scheduleHeightRefresh();
    return {};
  }

  return {};
}

/** 独立重试 GUI Synthesizer：复用服务端落盘的 ui-brief，直接流回当前卡片而不重跑 Hermes */
export async function retrySurfaceSynthesis(nodeId: string, existingView: any, msgNode: HTMLElement) {
  let boundStreamId = '';
  try {
    const res = await fetch('/api/surfaces/retry', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ nodeId }),
    });
    if (res.status === 401) {
      showAuthGate();
      return;
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const msg = err.error || `HTTP ${res.status}`;
      existingView.finalizeStream(null, { ok: false, error: msg, retryNodeId: nodeId });
      toast(msg, true);
      return;
    }
    if (!res.body) throw new Error('浏览器不支持流式读取');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        for (const line of raw.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let evt: any;
          try { evt = JSON.parse(payload); } catch { continue; }
          if (evt.type === 'surface_start' && evt.streamId) {
            boundStreamId = String(evt.streamId);
            existingView.resetForStream(boundStreamId, evt.title);
            (existingView as any).__rebindId?.(boundStreamId);
            const placeholder: SurfaceSnapshot = {
              surfaceId: boundStreamId,
              sessionId: state.sessionId || undefined,
              title: evt.title || '正在重新构建工作台…',
              revision: 1,
              status: 'active',
              components: [],
              data: {},
              fieldRev: {},
              actions: [],
            };
            state.surfaces.set(boundStreamId, placeholder);
            state.surfaceViews.set(boundStreamId, existingView);
            streamingViews.set(boundStreamId, { view: existingView, key: boundStreamId, mode: 'create' });
            if (!isNarrowViewport() && !existingView.isExpanded?.()) {
              queueMicrotask(() => { if (existingView.node.isConnected) existingView.setExpanded(true); });
            }
          } else if (evt.type === 'surface_op' || evt.type === 'surface_trace' || evt.type === 'surface_end') {
            handleStreamSurfaceEvent(msgNode, evt);
          }
        }
      }
    }
  } catch (err) {
    if (boundStreamId) streamingViews.delete(boundStreamId);
    const msg = err instanceof Error ? err.message : '重试工作台失败';
    existingView.finalizeStream(null, { ok: false, error: msg, retryNodeId: nodeId });
    toast(msg, true);
  }
}

/** 动作结果提示写进模块状态：renderMessages() 会销毁视图，提示不能跟着 DOM 一起没 */
export function setSurfaceFlash(surfaceId: string, text: string, err = false) {
  state.surfaceFlashes.set(surfaceId, { text, err });
  state.surfaceViews.get(surfaceId)?.setFlash(text, err);
}

/** 工作台高度会变（多行文本、冲突条、状态行）：通知 content-visibility 的高度缓存重测 */
let heightTimer = 0;
export function scheduleHeightRefresh() {
  clearTimeout(heightTimer);
  heightTimer = window.setTimeout(() => {
    if (state.messages.length) hooks.applyAccurateCV();
  }, 250);
}

const toasted = new Set();
export function toastOnce(key: string, msg: string, isErr = false) {
  if (toasted.has(key)) return;
  toasted.add(key);
  toast(msg, isErr);
}

// 服务端每 15s 发一次 `: ping` 心跳（server.js openSse）。超过这个时间一个字节都没来，
// 就当连接已经悄悄断了（切网络/进电梯），别让界面一直转圈——转成轮询对账。
// 测试里用 globalThis.__SURFACE_STALL_MS 调短。
const SURFACE_STALL_MS = Number(globalThis.__SURFACE_STALL_MS) || 45_000;

/** eventId：一次点击一个，服务端按它去重（同一 eventId 只受理一次） */
export function newEventId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `evt-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * 断线「不确定期」的那一次动作：请求可能已经落地，也可能根本没发出去。
 * 持久化到 localStorage（刷新也不丢锁），用 briefAction.eventId 精确认领；
 * 认领不到且确认没落地才放锁并记录 lastLostIntents，供用户再点时复用同一 eventId。
 */
interface InFlightIntent {
  eventId: string;
  action: string;
  sourceComponentId: string;
  baseRevision: number;
  at: number;
  uncertain?: boolean;
}
const PENDING_PREFIX = 'ds.surface.pending.';
const inFlight = new Map<string, InFlightIntent>();
const lastLostIntents = new Map<string, Omit<InFlightIntent, 'at' | 'uncertain'>>();

function saveInFlight(surfaceId: string, info: InFlightIntent) {
  inFlight.set(surfaceId, info);
  try { localStorage.setItem(PENDING_PREFIX + surfaceId, JSON.stringify(info)); } catch { /* ignore */ }
}

function clearInFlight(surfaceId: string) {
  inFlight.delete(surfaceId);
  try { localStorage.removeItem(PENDING_PREFIX + surfaceId); } catch { /* ignore */ }
}

export function hasPendingSurface(surfaceId: string): boolean {
  return inFlight.has(surfaceId);
}

export function clearSessionInFlight() {
  inFlight.clear();
}

function restorePendingInFlight() {
  for (const snapshot of state.surfaces.values()) {
    const sid = snapshot.surfaceId;
    if (inFlight.has(sid)) continue;
    try {
      const raw = localStorage.getItem(PENDING_PREFIX + sid);
      if (!raw) continue;
      const p = JSON.parse(raw) as Partial<InFlightIntent>;
      if (!p || typeof p.eventId !== 'string') { clearInFlight(sid); continue; }
      if (settled(snapshot, p.eventId)) { clearInFlight(sid); continue; }
      inFlight.set(sid, {
        eventId: p.eventId,
        action: String(p.action || ''),
        sourceComponentId: String(p.sourceComponentId || ''),
        baseRevision: Number(p.baseRevision || 0),
        at: Number(p.at || Date.now()),
        uncertain: true,
      });
    } catch {
      clearInFlight(sid);
    }
  }
}

/** 快照里有没有我这一次动作 */
function settled(surface: any, eventId: string) {
  return !!surface?.actions?.some((a: any) => a.eventId === eventId);
}

export async function refreshSessionKeepingScroll() {
  if (!state.sessionId || state.streaming) return;
  const y = els.scroll.scrollTop;
  await hooks.refreshSession();
  els.scroll.scrollTop = y;
}

/**
 * 用户点了工作台按钮。动作只是「请求 Hermes 做一件事」：
 *   - 锁空闲：服务端流式返回进度与结果；
 *   - 锁被占（聊天轮/别的动作在跑）：202 排队，轮询等结果；
 *   - 过期/归档：409，带回最新快照和冲突字段，用户确认后再点。
 * 断网不重发——eventId 幂等由服务端兜底，客户端只轮询对账。
 */
export async function runSurfaceAction(surfaceId: string, button: any) {
  const snapshot = state.surfaces.get(surfaceId);
  // 视图每次现取：动作执行期间消息区可能重画（聊天轮结束、轮询对账），旧视图已经 detached
  const live = () => state.surfaceViews.get(surfaceId);
  if (!snapshot || snapshot.status !== 'active') return;
  if (state.surfaceRuns.has(surfaceId) || inFlight.has(surfaceId) || surfaceBusy(snapshot)) return;

  const lost = lastLostIntents.get(surfaceId);
  const reuseId = lost && lost.action === button.action &&
    lost.sourceComponentId === button.id && lost.baseRevision === snapshot.revision
    ? lost.eventId
    : null;
  if (lost) lastLostIntents.delete(surfaceId);

  const eventId = reuseId || newEventId();
  const drafts = getDrafts(surfaceId);
  const body = {
    eventId,
    baseRevision: snapshot.revision,
    action: button.action,
    sourceComponentId: button.id,
    // 脚本动作没有声明参数：用户输入走 payload（服务端限体积），不做路径重解析
    ...(button.script
      ? (button.payload !== undefined ? { payload: button.payload } : {})
      : { context: resolveContext(button.context, evaluateComputed(effectiveData(snapshot, drafts), snapshot.computed)) }),
    drafts: draftList(drafts),
  };

  state.surfaceFlashes.delete(surfaceId);
  state.surfaceRuns.add(surfaceId);
  saveInFlight(surfaceId, {
    eventId: body.eventId,
    action: String(button.action || ''),
    sourceComponentId: String(button.id || ''),
    baseRevision: snapshot.revision,
    at: Date.now(),
  });
  live()?.setProgress('等待 Hermes 响应…');
  live()?.setBusy?.(true);
  const ctrl = new AbortController();
  let completed = false;
  try {
    const res = await fetch(`/api/surfaces/${surfaceId}/actions`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      signal: ctrl.signal,
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      clearInFlight(surfaceId);
      showAuthGate();
      return;
    }
    if (!res.ok) {
      // 服务端明确拒绝（400/409/500）：本次动作未受理，必须清掉 inFlight，否则后续轮询会误报「没送达」
      clearInFlight(surfaceId);
      const err = await res.json().catch(() => ({}));
      if (err.snapshot) applySnapshot(err.snapshot);
      toast(err.error || `HTTP ${res.status}`, true);
      return;
    }
    if (res.status === 202) {
      clearInFlight(surfaceId);
      const queued = await res.json();
      applySnapshot(queued.surface);
      startSurfacePoll(surfaceId);
      return;
    }
    // 200 + JSON = 幂等重放的受理回执（同一 eventId 已受理过），不是 SSE 流。
    // 当成流去读会 0 字节 EOF，白白报一次「连接中断，动作可能已提交」。
    if (res.headers.get('content-type')?.includes('application/json')) {
      clearInFlight(surfaceId);
      const ack = await res.json();
      if (ack?.surface) applySnapshot(ack.surface);
      if (surfaceBusy(ack.surface || snapshot)) startSurfacePoll(surfaceId);
      else completed = true;
      return;
    }
    await readSurfaceStream(res, surfaceId, ctrl);
    clearInFlight(surfaceId);
    completed = true;
  } catch {
    // 断网/掉线/静默超时：动作可能已经被受理并执行了。锁定并发并保留 eventId，只轮询对账。
    const cur = inFlight.get(surfaceId);
    if (cur && cur.eventId === body.eventId) saveInFlight(surfaceId, { ...cur, uncertain: true });
    toast('连接中断，动作可能已提交；正在核实结果…', true);
    startSurfacePoll(surfaceId);
  } finally {
    state.surfaceRuns.delete(surfaceId);
    // 认领到就清掉；没认领到（断线不确定期）继续保持 busy 锁，交给轮询对账解开
    const mine = inFlight.get(surfaceId);
    if (mine && mine.eventId === body.eventId && settled(state.surfaces.get(surfaceId), body.eventId)) {
      clearInFlight(surfaceId);
    }
    const stillUncertain = inFlight.has(surfaceId);
    live()?.setProgress(stillUncertain ? '连接中断，正在核实动作状态…' : null);
    live()?.setBusy?.(stillUncertain);
    // 动作轮在消息树里留下了自己的节点：拉一次会话把「动作 + 回答」接上
    if (completed) await refreshSessionKeepingScroll();
  }
}

export async function readSurfaceStream(res: Response, surfaceId: string, ctrl: AbortController) {
  if (!res.body) throw new Error('浏览器不支持流式读取');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let sawActionEnd = false;
  let lastAt = Date.now();
  const watchdog = setInterval(() => {
    if (Date.now() - lastAt > SURFACE_STALL_MS) ctrl.abort();
  }, Math.min(5000, SURFACE_STALL_MS));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      lastAt = Date.now();   // 心跳注释行也算：只要有字节在流动，连接就是活的
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        for (const line of raw.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let evt;
          try {
            evt = JSON.parse(payload);
          } catch {
            continue;
          }
          if (evt.type === 'action_end') sawActionEnd = true;
          handleSurfaceEvent(evt, surfaceId);
        }
      }
    }
    // 干净 EOF 但没见到终态事件——这是代理/移动网络掉线,不是完成：
    // 抛错走调用方的断线恢复（轮询对账）,否则界面永远卡在执行中
    if (!sawActionEnd) throw new Error('连接中断：未收到动作终态');
  } finally {
    clearInterval(watchdog);
  }
}

/** @param {import('../lib/types.js').ServerEvent} evt */
export function handleSurfaceEvent(evt: any, surfaceId: string) {
  const view = state.surfaceViews.get(surfaceId);
  switch (evt.type) {
    case 'action':
      view?.setProgress('已受理，执行中…');
      break;
    case 'reasoning':
      view?.setProgress('正在思考…');
      break;
    case 'content':
      view?.setProgress('正在生成结果…');
      break;
    case 'tool_start':
      view?.setProgress(evt.label || '正在调用工具…');
      break;
    case 'tool_result':
      view?.setProgress(evt.ok ? '工具完成，继续…' : '工具失败，继续…');
      break;
    case 'error':
      view?.setProgress(`出错：${evt.message || '未知错误'}`);
      break;
    case 'notice':
      toast(evt.text);
      break;
    case 'surface_start':
    case 'surface_op':
    case 'surface_trace':
    case 'surface_end':
      if (view?.node?.parentElement) handleStreamSurfaceEvent(view.node.parentElement, evt);
      break;
    case 'action_end': {
      applySnapshot(evt.surface);
      if (evt.state !== 'failed' && evt.changedPaths?.length) {
        rememberHighlight(surfaceId, undefined, evt.changedPaths);
        state.surfaceViews.get(surfaceId)?.highlightUpdated(undefined, evt.changedPaths);
      }
      if (evt.state === 'failed') {
        const why = evt.error || '未知错误';
        setSurfaceFlash(surfaceId, `动作失败：${why}`, true);
        toast(`动作失败：${why}`, true);
      } else {
        setSurfaceFlash(surfaceId, evt.changedPaths?.length
          ? `已更新到 v${evt.surface.revision}（${evt.changedPaths.length} 个字段）`
          : '已完成，工作台没有变化');
      }
      break;
    }
    default:
      break;
  }
}

/* 断线/排队恢复：动作的权威状态在服务端，客户端只轮询对账 */
export function startSurfacePoll(surfaceId: string) {
  if (state.surfacePolls.has(surfaceId)) return;
  state.surfacePolls.set(surfaceId, setInterval(() => pollSurface(surfaceId), 4000));
}

export function stopSurfacePoll(surfaceId: string) {
  const timer = state.surfacePolls.get(surfaceId);
  if (timer) clearInterval(timer);
  state.surfacePolls.delete(surfaceId);
}

export function stopAllSurfacePolls() {
  for (const surfaceId of [...state.surfacePolls.keys()]) stopSurfacePoll(surfaceId);
}

export async function pollSurface(surfaceId: string) {
  if (state.surfaceRuns.has(surfaceId)) return;   // 流还活着，轮询只是兜底
  const ownerSession = state.sessionId;
  try {
    const { surface, running } = await api(`/api/surfaces/${surfaceId}`);
    // 在途期间切了会话/新建会话：旧 surface 的一切后续动作都必须丢弃——
    // 不得重启轮询、写 flash 或刷新新会话的界面
    if (state.sessionId !== ownerSession || surface.sessionId !== state.sessionId) return;
    const local = state.surfaces.get(surfaceId);
    const wasBusy = local ? surfaceBusy(local) : false;
    const mine = inFlight.get(surfaceId);
    const mineLanded = mine ? settled(surface, mine.eventId) : true;
    // 断线期间服务端可能已经受理并跑完了动作：本地不知道的动作/版本也算「有变化」
    const unseen = !local || local.actions.length !== surface.actions.length || local.revision !== surface.revision;
    applySnapshot(surface);
    const view = state.surfaceViews.get(surfaceId);
    if (surfaceBusy(surface)) {
      view?.setProgress(running?.tools?.length ? `已用工具 ×${running.tools.length}` : 'Hermes 正在处理…');
      if (!state.surfacePolls.has(surfaceId)) startSurfacePoll(surfaceId);
      return;
    }
    stopSurfacePoll(surfaceId);
    // 不确定期结束：服务端没有我这一次 eventId → 请求真的没落地，说清楚，
    // 记录下来供用户手动再点时复用同一 eventId（绝不由客户端自动重发）
    if (mine && !mineLanded) {
      clearInFlight(surfaceId);
      lastLostIntents.set(surfaceId, {
        eventId: mine.eventId,
        action: mine.action,
        sourceComponentId: mine.sourceComponentId,
        baseRevision: mine.baseRevision,
      });
      view?.setProgress(null);
      view?.setBusy?.(false);
      toast('上次点击没有送达服务端，可以重新点一次', true);
      return;
    }
    if (mine) clearInFlight(surfaceId);
    view?.setProgress(null);
    view?.setBusy?.(false);
    if (!wasBusy && !unseen) return;
    const last = surface.actions.at(-1);
    if (last?.state === 'failed' || last?.state === 'unverified') {
      setSurfaceFlash(surfaceId, last.error || '待核实', true);
    } else {
      setSurfaceFlash(surfaceId, last?.resultingRevision
        ? `已更新到 v${surface.revision}`
        : '已完成，工作台没有变化');
    }
    await refreshSessionKeepingScroll();
  } catch (err) {
    if (errorField<number>(err, 'status') === 404) {
      // 工作台没了（会话被删）：别再轮询一个不存在的东西
      stopSurfacePoll(surfaceId);
      state.surfaces.delete(surfaceId);
      state.surfaceFlashes.delete(surfaceId);
      state.surfaceViews.get(surfaceId)?.destroy();
      state.surfaceViews.delete(surfaceId);
      return;
    }
    /* 网络抖动时下一轮再试 */
  }
}

/* 精确高度版 content-visibility：估计值取实测高度，
   锚定依赖准确几何不失真，滚动省掉屏外渲染（移植自旧安卓端） */
const cvHeights = {};
// 宽度变化（旋转/分屏）会让缓存高度全部失真：整表作废重测

