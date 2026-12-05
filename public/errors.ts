/**
 * 从 catch 里安全地取信息（浏览器侧）。
 *
 * 为什么浏览器侧单独一份、而不是从 lib/ 引：`public/` 是直接给浏览器的静态资源，
 * 引 `../lib/x.js` 在真机上就是 404。两边的实现要保持一致——它们都只有十几行，
 * 各自有测试（tests/errors.test.mjs 同时验两份）。
 */

/** 拿一句能给人看的错误文本 */
export function errorMessage(err: unknown, fallback = '未知错误'): string {
  if (err instanceof Error) return err.message || err.name || fallback;
  if (typeof err === 'string') return err.trim() || fallback;
  if (err && typeof err === 'object') {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
    // 对象但没有可用的 message：别把 "[object Object]" 甩给用户，那等于没说
    return fallback;
  }
  if (err === undefined || err === null) return fallback;
  try {
    return String(err);
  } catch {
    return fallback;
  }
}

/** `err.name`（'AbortError' / 'TypeError' 这类分支判断要用） */
export function errorName(err: unknown): string {
  if (err instanceof Error) return err.name;
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return '';
}

/** 是不是被主动中断（AbortController） */
export function isAbortError(err: unknown): boolean {
  if (errorName(err) === 'AbortError') return true;
  return !!(err && typeof err === 'object' && (err as { aborted?: unknown }).aborted === true);
}

/** 取 throw 出来的对象上的自定义字段（`status` 这种），类型由调用方声明 */
export function errorField<T>(err: unknown, key: string): T | undefined {
  if (!err || typeof err !== 'object') return undefined;
  return (err as Record<string, unknown>)[key] as T | undefined;
}
