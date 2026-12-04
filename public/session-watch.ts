/**
 * 「别的设备刚更新了这条对话」的提示。
 *
 * 现状：手机和电脑同时开着同一条会话时，另一边的改动不会自己出现在这边，
 * 用户看到的是「内容自己变了」（回到前台对账时整树重画）或者干脆一直是旧的。
 * 没有一句解释的话，用户只会以为是自己记错了。
 *
 * 做法很小：空闲时（没在流式输出、没有深度任务在跑）每隔几秒问一次会话列表，
 * 只比对当前这条会话的 `updatedAt` 与提问数。对不上就摆一条提示条——
 * **不自动重画**：用户可能正在读上面的内容，把视图换掉比什么都不做更糟。
 *
 * 为什么不复用 SSE/轮询会话详情：那是每次全量消息树，代价与噪声都大；
 * 列表接口只回标题与计数，拿来做「有没有变化」的哨兵刚好。
 */
import { api } from './http.js';
import { els, state } from './store.js';

/** 轮询间隔。测试里用 window.__SESSION_WATCH_MS 调短（同 __SURFACE_STALL_MS 的路子） */
const intervalMs = () => Math.max(800, Number((window as any).__SESSION_WATCH_MS) || 6000);

let timer = 0;
/** 我们最后一次「亲眼看到」的服务器状态；本地发消息/动作之后由 markSessionSynced 刷新 */
let seen = { id: '', updatedAt: 0, count: 0 };
/** 已经提示过的状态，避免同一次外部改动反复弹 */
let arrivedFor = '';

/**
 * 重设基线：告诉哨兵「当前服务端的这个状态，我已经知道了」。
 * 必须**问服务端**，不能拿 state.sessions 当基线——本地那份列表可能还是旧的，
 * 拿旧值做基线 → 下一拍又把同一次改动报一遍（提示条关了又自己弹回来）。
 */
export function markSessionSynced() {
  hideNotice();
  arrivedFor = '';
  const sessionId = state.sessionId;
  if (!sessionId) {
    seen = { id: '', updatedAt: 0, count: 0 };
    return;
  }
  void api('/api/sessions')
    .then(({ sessions }) => {
      if (state.sessionId !== sessionId) return;
      const mine = (sessions || []).find((s: any) => s.id === sessionId);
      if (!mine) return;
      seen = { id: mine.id, updatedAt: mine.updatedAt || 0, count: mine.count || 0 };
    })
    .catch(() => {
      /* 拉不到就算了：下一拍会重新对齐，不当成错误 */
    });
}

function hideNotice() {
  if (els.remoteNotice) els.remoteNotice.hidden = true;
}

/**
 * 「没在忙」= 没有正在流式输出的回答、也没有正在追踪的深度任务。
 * 注意别用 deepLocked：它表示**这条会话是深度会话**（有 hermesId），几乎恒为 true，
 * 拿它当条件等于把哨兵永久关掉——这个坑我踩了一次，表现是提示条永远不出现。
 */
function isIdle() {
  return !state.streaming && !state.deepPoll;
}

async function tick() {
  if (!state.sessionId || document.visibilityState !== 'visible') return;
  if (!isIdle()) return;
  const sessionId = state.sessionId;
  try {
    const { sessions } = await api('/api/sessions');
    if (state.sessionId !== sessionId) return;      // await 期间切了会话
    const mine = (sessions || []).find((s: any) => s.id === sessionId);
    if (!mine) return;
    const now = { id: mine.id, updatedAt: mine.updatedAt || 0, count: mine.count || 0 };
    if (!seen.id || seen.id !== now.id) {
      // 刚切过来：以当前状态为基线，不算「外部变化」
      seen = now;
      return;
    }
    const changed = now.updatedAt !== seen.updatedAt || now.count !== seen.count;
    if (!changed) return;
    const key = `${now.updatedAt}:${now.count}`;
    if (arrivedFor === key) return;
    arrivedFor = key;
    showNotice(now.count > seen.count
      ? `另一台设备发来了 ${now.count - seen.count} 条新提问`
      : '另一台设备更新了这条对话');
  } catch {
    /* 网络抖动：下次再说，别拿提示条当错误面板用 */
  }
}

function showNotice(text: string) {
  const bar = els.remoteNotice;
  if (!bar) return;
  if (els.remoteNoticeText) els.remoteNoticeText.textContent = text;
  bar.hidden = false;
}

/** 「查看」：把服务端的真相拉回来（保留用户当前阅读位置由 renderMessages 决定） */
export async function applyRemoteUpdate() {
  const sessionId = state.sessionId;
  if (!sessionId) return;
  hideNotice();
  const { refreshSession } = await import('./composer.js');
  await refreshSession();
  if (state.sessionId !== sessionId) return;
  markSessionSynced();
}

export function startSessionWatch() {
  stopSessionWatch();
  // 测试与排查用：手动跑一次哨兵（不依赖定时器，断言更稳）
  (window as any).__sessionWatchTick = (): void => void tick();
  timer = window.setInterval(() => { void tick(); }, intervalMs());
  window.addEventListener('online', onWake);
  document.addEventListener('visibilitychange', onWake);
}

export function stopSessionWatch() {
  if (timer) window.clearInterval(timer);
  timer = 0;
  window.removeEventListener('online', onWake);
  document.removeEventListener('visibilitychange', onWake);
  hideNotice();
}

/** 回到前台/网络恢复：立刻对一次，别让用户先看到旧内容再等一个周期 */
function onWake() {
  if (document.visibilityState === 'visible') void tick();
}
