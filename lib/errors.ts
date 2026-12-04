/**
 * 从 catch 里安全地取信息。
 *
 * JS 里 `throw` 什么都有可能：Error、字符串、甚至 undefined（第三方库、JSON.parse 的
 * 回调、被拒的 Promise）。开 `useUnknownInCatchVariables` 之后这些地方一概编译报错，
 * 这其实是在提醒一个真问题——`catch (err) { toast(err.message) }` 在 err 是字符串时
 * 会得到 `undefined`，用户看到一句「undefined」，日志里也没有线索。
 *
 * 所以不是「给 err 标个 any 让它闭嘴」，而是统一走这里：
 *   catch (err) { toast(errorMessage(err)) }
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

/** 是不是被主动中断（AbortController）；Node 与浏览器给的字段名不完全一样 */
export function isAbortError(err: unknown): boolean {
  if (errorName(err) === 'AbortError') return true;
  return !!(err && typeof err === 'object' && (err as { aborted?: unknown }).aborted === true);
}

/** 取 throw 出来的对象上的自定义字段（`aborted`、`status` 这种），类型由调用方声明 */
export function errorField<T>(err: unknown, key: string): T | undefined {
  if (!err || typeof err !== 'object') return undefined;
  return (err as Record<string, unknown>)[key] as T | undefined;
}
