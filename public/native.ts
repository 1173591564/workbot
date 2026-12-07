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
  haptic?: (kind?: string) => void;
  getVersionName?: () => string;
  pickFile?: (callbackId: string) => void;
  /** 后续原生实现：把一段文本写成文件（下载目录）。现在没有，页面会退回剪贴板 */
  saveText?: (fileName: string, text: string) => boolean;
  /** 大文件分块读取（offset 起 length 字节，返回 base64）；只在 chunked payload 上用 */
  readChunk?: (path: string, offset: number, length: number) => string;
  deleteTemp?: (path: string) => void;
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

/** 轻量触觉反馈：安卓壳走系统原生 HapticFeedback，浏览器静默忽略 */
export function haptic(kind: 'tap' | 'toggle' | 'confirm' | 'warn' = 'tap') {
  try {
    bridge()?.haptic?.(kind);
  } catch {
    /* 旧壳或浏览器静默降级 */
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

/* ---------------- 原生相机 / 文件选择 ----------------
 *
 * 壳侧（NativeBridge.java）早就有 `takePhoto` / `pickFile`，回调统一走
 * `window.__nativeResolve(id, {ok, payloads|payload|error})`——但**页面侧从来没实现过
 * 这个函数**，等于整条原生通路是死的：壳算好了照片，喊了一个不存在的函数。
 * 这里补上页面这一半：注册回调入口、把 payload 变成 File、分块读大文件。
 *
 * 为什么不直接用 <input capture>：我们的 WebChromeClient.onShowFileChooser 是自定义的
 * （`params.createIntent()`），它不看 isCaptureEnabled()，所以安卓上点「拍照」
 * 只会弹出文件管理器。壳内必须走原生相机。
 */

export interface NativeFilePayload {
  name: string;
  mime?: string;
  size?: number;
  /** 小文件：base64 */
  data?: string;
  /** 大文件：私有目录里的临时路径 + chunked=true */
  path?: string;
  chunked?: boolean;
}

type NativeResult = { ok: boolean; payloads?: NativeFilePayload[]; payload?: NativeFilePayload | string; error?: string };
const pendingNative = new Map<string, (res: NativeResult) => void>();
let nativeSeq = 0;

/** 壳的结果入口。页面重新加载后迟到的结果直接丢——不能让上一轮的回调复活 */
export function installNativeResolver() {
  (window as any).__nativeResolve = (id: string, res: NativeResult) => {
    const done = pendingNative.get(id);
    if (!done) return;
    pendingNative.delete(id);
    done(res || { ok: false, error: '空结果' });
  };
}

function nativeCall(method: 'takePhoto' | 'pickFile'): Promise<NativeFilePayload[]> {
  const b = bridge();
  const fn = b?.[method];
  if (!fn) return Promise.reject(new Error('这个版本的应用不支持'));
  nativeSeq += 1;
  const id = `n${Date.now().toString(36)}-${nativeSeq}`;
  return new Promise((resolve, reject) => {
    pendingNative.set(id, (res) => {
      if (!res.ok) {
        reject(new Error(res.error || '已取消'));
        return;
      }
      const list = res.payloads
        || (typeof res.payload === 'string' ? [JSON.parse(res.payload)] : res.payload ? [res.payload] : []);
      resolve(list.filter(Boolean));
    });
    try {
      fn.call(b, id);
    } catch (err) {
      pendingNative.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/** 调系统相机拍一张，返回可直接进 addFiles 的 File 列表 */
export async function capturePhoto(): Promise<File[]> {
  if (!bridge()?.takePhoto) throw new Error('这个版本的应用不支持拍照');
  return (await nativeCall('takePhoto')).map(payloadToFile).filter(Boolean) as File[];
}

/** base64 → 字节；atob 在 WebView 里一直有 */
function base64Bytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

const CHUNK = 4 * 1024 * 1024;
const MAX_NATIVE_BYTES = 100 * 1024 * 1024;   // 与前端 100MB 上传上限对齐

/**
 * payload → File。
 * 小文件 Java 侧已经 base64 好了；大文件只给了私有目录的临时路径，
 * 得分块读回来再拼——一次性读一个 80MB 的 base64 字符串会把 WebView 撑爆。
 */
function payloadToFile(p: NativeFilePayload): File | null {
  try {
    const name = p.name || 'photo.jpg';
    const mime = p.mime || 'application/octet-stream';
    if (p.chunked && p.path) {
      const size = Number(p.size || 0);
      if (!size || size > MAX_NATIVE_BYTES) return null;
      const b = bridge();
      if (!b?.readChunk) return null;
      const parts: Uint8Array<ArrayBuffer>[] = [];
      for (let offset = 0; offset < size; offset += CHUNK) {
        const b64 = b.readChunk(p.path, offset, Math.min(CHUNK, size - offset));
        if (!b64) return null;                       // 读一半失败：整个文件当失败，别交半张图上去
        parts.push(base64Bytes(b64));
      }
      try {
        b.deleteTemp?.(p.path);
      } catch {
        /* 临时文件删不掉不影响这次上传 */
      }
      return new File(parts, name, { type: mime });
    }
    if (!p.data) return null;
    return new File([base64Bytes(p.data)], name, { type: mime });
  } catch {
    return null;
  }
}
