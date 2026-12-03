/* 鉴权、REST、toast、主题。 */
import { els, LS } from './store.js';

export function authToken() {
  return localStorage.getItem('ds.token') || '';
}

export function authHeaders(extra: Record<string, string> = {}) {
  const t = authToken();
  return t ? { ...extra, Authorization: 'Bearer ' + t } : extra;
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
    const err: Error & { status?: number } = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;   // 调用方要按状态码分流（404 = 东西没了）
    throw err;
  }
  return data;
}

let toastTimer = 0;
let toastHideTimer = 0;

export function toast(msg, isErr = false) {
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

export function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  LS.set('theme', t);
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', t === 'dark' ? '#17150f' : '#f7f5f0');
}
