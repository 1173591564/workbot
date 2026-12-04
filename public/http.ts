/* 鉴权、REST、toast、主题。 */
import { els, LS } from './store.js';
import { inShell, notifyTheme, shellVersion } from './native.js';

export function authToken() {
  return localStorage.getItem('ds.token') || '';
}

/** 客户端标识：服务端日志里能区分「网页 / 安卓壳 vX」——排查时少问一句 */
export function clientTag() {
  return inShell() ? `android/${shellVersion() || '?'}` : 'web';
}

export function authHeaders(extra: Record<string, string> = {}) {
  const t = authToken();
  const headers = { 'X-Client': clientTag(), ...extra };
  return t ? { ...headers, Authorization: 'Bearer ' + t } : headers;
}

export function showAuthGate() {
  const gate = document.getElementById('authGate');
  if (gate) gate.hidden = false;
}

export async function api(path: string, opts: RequestInit & { headers?: Record<string, string> } = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: authHeaders({ 'Content-Type': 'application/json', ...((opts.headers || {}) as Record<string, string>) }),
  });
  if (res.status === 401) {
    showAuthGate();
    throw new Error('需要访问令牌');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // 服务端每个响应都带 X-Request-Id：把它拼进用户看到的文本里，
    // 「它报错了」就变成「你报的那个编号我在日志里找到了」——排查少一轮来回。
    const reqId = res.headers.get('x-request-id') || data.requestId || '';
    const err: Error & { status?: number; requestId?: string } = new Error(
      `${data.error || `HTTP ${res.status}`}${reqId ? `（编号 ${reqId}）` : ''}`,
    );
    err.status = res.status;   // 调用方要按状态码分流（404 = 东西没了）
    err.requestId = reqId || undefined;
    if (reqId) console.warn('[api]', path, res.status, reqId, data.error || '');
    throw err;
  }
  return data;
}

let toastTimer = 0;
let toastHideTimer = 0;

export function toast(msg: string, isErr = false) {
  els.toast.textContent = msg;
  els.toast.className = `toast show${isErr ? ' err' : ''}`;
  els.toast.hidden = false;
  // 两个定时器都要清——否则上一条 toast 的淡出收尾会提前藏掉这一条
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  toastTimer = window.setTimeout(() => {
    els.toast.classList.remove('show');
    toastHideTimer = window.setTimeout(() => (els.toast.hidden = true), 260);
  }, 2600);
}

/* ---------- 主题 ---------- */
export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function applyTheme(theme: unknown) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  LS.set('theme', t);
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', t === 'dark' ? '#17150f' : '#f7f5f0');
  // 安卓壳的状态栏/导航栏图标与系统栏底色只在收到这个回调时才会跟着变
  notifyTheme(t);
}
