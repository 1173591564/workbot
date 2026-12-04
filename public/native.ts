/**
 * 安卓壳（android-app）的桥接层 —— 全部原生能力只在这里出现一次。
 *
 * 为什么单独一个模块：这批钩子是「壳调页面」和「页面调壳」两向的，散在
 * app/http/chat-ui 里的话，TS 模块化重构一不小心就会整段丢掉（真的丢过：
 * setTheme / __flushStorage / 外链跳转全都不见了，壳那边还在照旧调用，
 * 表现是「安卓上状态栏图标不跟主题、退后台不落盘、链接点不开」）。
 *
 * 壳侧的契约见 android-app/app/src/main/java/com/arena/deepseekchat/：
 *   - Java 暴露 window.AndroidBridge（NativeBridge.java，@JavascriptInterface）
 *   - 壳调页面 window.__handleBack() / window.__flushStorage()（MainActivity.java）
 *   - 壳写 CSS 变量 --safe-top/right/bottom/left 后派发 'safearea' 事件
 * 浏览器里这些全都不存在，所以每个入口都必须能安静地退化。
 */

interface AndroidBridge {
  setTheme?: (theme: string) => void;
  openUrl?: (url: string) => void;
  copyText?: (text: string) => void;
  getVersionName?: () => string;
  pickFile?: (callbackId: string) => void;
  /** 后续原生实现：把一段文本写成文件（下载目录）。现在没有，页面会退回剪贴板 */
  saveText?: (fileName: string, text: string) => boolean;
  takePhoto?: (callbackId: string) => void;
}

const bridge = (): AndroidBridge | null =>
  (typeof window !== 'undefined' && (window as any).AndroidBridge) || null;

/** 当前是否跑在安卓壳里（浏览器/别的 WebView 一律 false） */
export const inShell = () => bridge() !== null;

export function shellVersion() {
  try {
    return bridge()?.getVersionName?.() || '';
  } catch {
    return '';
  }
}

/**
 * 主题同步：壳靠它决定状态栏/导航栏图标明暗和系统栏底色。
 * 不调 = 系统深色 + 应用浅色时，白底上顶着白色图标，状态栏等于瞎的。
 */
export function notifyTheme(theme: string) {
  try {
    bridge()?.setTheme?.(theme === 'dark' ? 'dark' : 'light');
  } catch {
    /* 桥方法缺失/已销毁：浏览器里本来就没有 */
  }
}

/** 系统浏览器打开外链；没有桥就退回 window.open */
export function openExternal(url: string) {
  if (!/^https?:/i.test(url)) return false;
  const b = bridge();
  if (b?.openUrl) {
    try {
      b.openUrl(url);
      return true;
    } catch {
      /* 落到下面 */
    }
  }
  window.open(url, '_blank', 'noopener');
  return true;
}

/**
 * 复制：WebView 里 navigator.clipboard 在没拿到用户激活/无安全上下文时会被拒，
 * 壳的 copyText 走 ClipboardManager，一定能成——所以壳内优先走桥。
 */
export async function copyText(text: string) {
  const b = bridge();
  if (b?.copyText) {
    try {
      b.copyText(text);
      return;
    } catch {
      /* 落到下面 */
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    /* 老浏览器兜底 */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  try {
    document.execCommand('copy');
  } catch {
    /* 实在不行就算了，调用方已经给了 toast */
  }
  ta.remove();
}

/* ---------------- 落盘钩子（壳在 onPause 时调） ---------------- */

const flushers = new Set<() => void>();

/** 模块把「待写盘」的动作注册进来；返回注销函数 */
export function registerFlush(fn: () => void) {
  flushers.add(fn);
  return () => flushers.delete(fn);
}

/** 立刻把所有待写盘的状态写完。壳在退后台/可能被杀之前调这个。 */
export function flushStorage() {
  for (const fn of flushers) {
    try {
      fn();
    } catch {
      /* 单个 flusher 失败不影响其它 */
    }
  }
}
