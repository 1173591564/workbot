/**
 * 深度任务完成提醒：
 *   - 浏览器后台页签：标题栏提示 + 系统桌面通知（需已授权，只请求一次、绝不反复弹窗）
 *   - 前台轮询完工（如锁屏/停止观看后自动追回）：轻提示 toast
 *   - 安卓 WebView 壳内静默跳过浏览器通知权限申请
 */
import { toast } from './http.js';
import { inShell } from './native.js';

const ASKED_KEY = 'ds.notifyAsked';
const BASE_TITLE = typeof document !== 'undefined' ? (document.title || 'Workbot') : 'Workbot';
let titleFlashed = false;

function restoreTitle() {
  if (!titleFlashed || typeof document === 'undefined') return;
  titleFlashed = false;
  document.title = BASE_TITLE;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) restoreTitle();
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('focus', restoreTitle);
}

/** 在用户主动发起深度任务时最多申请一次桌面通知权限 */
export function requestNotifyPermissionOnce(): void {
  if (inShell()) return;
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return;
  if (Notification.permission !== 'default') return;
  try {
    if (localStorage.getItem(ASKED_KEY) === '1') return;
    localStorage.setItem(ASKED_KEY, '1');
  } catch {
    /* 隐私模式无 localStorage 时仅本次跳过持久化 */
  }
  try {
    void Notification.requestPermission().catch(() => {});
  } catch {
    /* 旧浏览器回调签名或环境禁止时忽略 */
  }
}

export function notifyDeepComplete({
  title,
  body,
  sessionId,
  fromPoll = false,
}: {
  title?: string;
  body?: string;
  sessionId?: string | null;
  fromPoll?: boolean;
}): void {
  const cleanTitle = (title || '').trim();
  const heading = cleanTitle && cleanTitle !== '新对话' ? `深度任务已完成 · ${cleanTitle}` : '深度任务已完成';
  const snippet = String(body || '').replace(/\s+/g, ' ').trim().slice(0, 90);

  if (typeof document !== 'undefined' && document.hidden) {
    titleFlashed = true;
    document.title = `✓ ${heading}`;
    if (!inShell() && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const n = new Notification(heading, {
          body: snippet || '点击回到页面查看完整结果',
          tag: sessionId ? `workbot-deep-${sessionId}` : 'workbot-deep',
        });
        n.onclick = () => {
          try { window.focus(); } catch { /* ignore */ }
          n.close();
        };
      } catch {
        /* 某些移动浏览器禁止直接 new Notification */
      }
    }
    return;
  }

  if (fromPoll) {
    toast(heading);
  }
}
