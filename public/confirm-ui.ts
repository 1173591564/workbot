/* 纸墨风轻量确认弹窗：替代安卓 WebView 原生 window.confirm（去掉生硬的网址前缀弹窗），
   天然支持系统返回键（__handleBack）、Esc 取消与原生触觉反馈。 */
import { el } from './store.js';
import { haptic } from './native.js';

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

let activeResolver: ((ok: boolean) => void) | null = null;
let activeMask: HTMLElement | null = null;
let prevFocus: HTMLElement | null = null;

function settle(ok: boolean) {
  const resolve = activeResolver;
  const mask = activeMask;
  const opener = prevFocus;
  activeResolver = null;
  activeMask = null;
  prevFocus = null;
  if (mask) mask.remove();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  resolve?.(ok);
}

/** 安卓返回键与 Esc 最高优先级拦截：若确认框正开着，按取消关闭 */
export function closeConfirmIfOpen(): boolean {
  if (!activeMask) return false;
  settle(false);
  return true;
}

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  // 若已有旧确认框未结，先取消旧的避免重叠
  if (activeMask) settle(false);

  prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const mask = el('div', 'confirm-mask');
  mask.setAttribute('role', 'presentation');

  const card = el('div', 'confirm-card');
  card.setAttribute('role', 'alertdialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-labelledby', 'confirmDialogTitle');

  const titleEl = el('h3', 'confirm-title', opts.title);
  titleEl.id = 'confirmDialogTitle';
  card.append(titleEl);

  if (opts.message) {
    card.append(el('p', 'confirm-desc', opts.message));
  }

  const actions = el('div', 'confirm-actions');
  const cancelBtn = el('button', 'btn-ghost confirm-btn-cancel', opts.cancelLabel || '取消');
  cancelBtn.type = 'button';
  const okBtn = el('button', `btn-primary confirm-btn-ok${opts.danger ? ' is-danger' : ''}`, opts.confirmLabel || '确定');
  okBtn.type = 'button';

  cancelBtn.addEventListener('click', () => {
    haptic('tap');
    settle(false);
  });
  okBtn.addEventListener('click', () => {
    haptic(opts.danger ? 'warn' : 'confirm');
    settle(true);
  });
  mask.addEventListener('click', (e) => {
    if (e.target === mask) settle(false);
  });

  actions.append(cancelBtn, okBtn);
  card.append(actions);
  mask.append(card);
  document.body.append(mask);

  activeMask = mask;
  // 危险操作默认聚焦取消按钮，防止手快误按回车删掉会话
  requestAnimationFrame(() => (opts.danger ? cancelBtn : okBtn).focus({ preventScroll: true }));

  return new Promise<boolean>((resolve) => {
    activeResolver = resolve;
  });
}
