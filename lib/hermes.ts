/**
 * Hermes Agent 客户端 —— 深度任务的执行后端。
 *
 * 架构定位：
 *   快速模式走 lib/deepseek.js 直通管道（秒级问答）；
 *   深度模式走这里 —— hermes 的服务端 agent 循环（工具执行、记忆、技能自进化）。
 *
 * 关键语义（实测验证过，见仓库笔记）：
 *   - OpenAI 兼容流式：delta.content / delta.reasoning_content 与官方一致
 *   - 工具进度事件在 chunk 顶层（非 delta）：
 *       {tool, label, toolCallId, status:"running"}   → 工具开始
 *       {tool, toolCallId, status:"completed"}         → 工具结束
 *   - 会话延续：X-Hermes-Session-Id 头；客户端可自选 id（新开会话也会采用）
 *     —— 因此用 cb-<chatbot会话id> 做确定性映射，不需要事后查询
 *   - hermes 自己维护会话历史：每轮只发新提问，不重发全量上下文
 *
 * emit 出去的事件（与 lib/deepseek.js 对齐，前端无感）：
 *   {type:'reasoning', text}  {type:'content', text}
 *   {type:'tool_start', key, tool, label}
 *   {type:'tool_result', key, ok}
 *   {type:'done', usage, finishReason}
 */

import { errorMessage, isAbortError } from './errors.js';
import { randomUUID } from 'node:crypto';

const REQUEST_TIMEOUT_MS = 600_000; // 深度任务分钟级,给足
const PREVIEW_MAX_BYTES = 1024 * 1024;
const PREVIEW_MAX_EDGE = 1000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function hermesBase() {
  return (process.env.HERMES_URL || 'http://127.0.0.1:8642').replace(/\/+$/, '');
}
function hermesKey() {
  return process.env.HERMES_API_KEY || '';
}

export function hermesConfigured() {
  return !!hermesKey();
}

export function browserPreviewEnabled() {
  return hermesConfigured() && process.env.HERMES_BROWSER_PREVIEW === '1';
}

async function readBrowserPreview(response: any) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    // The JSON contains base64 plus the assistant's short caption.
    if (bytes > PREVIEW_MAX_BYTES * 2) throw new HermesError('浏览器截图响应太大', 502);
    chunks.push(chunk);
  }
  const { choices, usage } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const choice = choices?.[0];
  if (typeof choice?.message?.content !== 'string') throw new HermesError('Hermes 没有返回截图结果');
  let image: string | null = null;
  const content = choice.message.content
    .replace(/!\[image\]\(data:([^)\r\n]*)\)/g, (_m: string, data: string) => {
      const match = /^image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(data);
      if (!image && match) {
        const png = Buffer.from(match[1], 'base64');
        if (png.length >= 33 && png.length <= PREVIEW_MAX_BYTES &&
            png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) && png.toString('ascii', 12, 16) === 'IHDR') {
          const width = png.readUInt32BE(16);
          const height = png.readUInt32BE(20);
          if (width > 0 && height > 0 && Math.max(width, height) <= PREVIEW_MAX_EDGE) {
            image = `data:image/png;base64,${png.toString('base64')}`;
          }
        }
      }
      return '';
    })
    .replace(/^[ \t]*MEDIA:[^\r\n]*/gm, '')
    .trim();
  return { content, image, usage, finishReason: choice.finish_reason };
}

/* hermes 的 label 常带整段代码/命令原文——单行化并截断,工具卡才不会爆炸 */
function shortLabel(evt: any): string {
  const raw = String(evt.label || evt.tool || '').replace(/\s+/g, ' ').trim();
  return raw.length > 72 ? raw.slice(0, 72) + '…' : raw || evt.tool;
}

export class HermesError extends Error {
  status: number;
  isUserError: boolean;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
    this.isUserError = true;
  }
}

/**
 * 发一轮深度对话。text 只含本轮新提问；hermes 侧自己接续历史。
 * hermesSessionId: cb-<chatbot会话id>,首轮即创建,后续同 id 续跑。
 * images: 可选 data:image/... URL 列表，走 Hermes 原生多模态 image_url 块。
 */
export async function chatDeep({
  text,
  images,
  hermesSessionId,
  signal,
  emit,
  browserPreview = false,
}: {
  text: string;
  images?: string[];
  hermesSessionId: string;
  signal?: AbortSignal;
  emit: (evt: any) => void;
  browserPreview?: boolean;
}) {
  if (!hermesKey()) throw new HermesError('Hermes 未配置（HERMES_API_KEY 缺失）', 500);

  if (browserPreview) {
    // Match the workspace of the managed browser_exec for this Hermes deployment.
    const task = hermesSessionId.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
    const shot = `/opt/data/cache/browser-use/workspace/${task}/preview-${randomUUID()}.png`;
    text += '\n\n[浏览器截图预览] 若此任务已打开浏览器页面，用 browser_exec 在同一个浏览器会话、'
      + `同一个当前页面调用 capture_screenshot(path=${JSON.stringify(shot)}, max_dim=${PREVIEW_MAX_EDGE})。`
      + `不要为截图重开或刷新页面。只有截图成功时，在最终回复单独一行原样输出 MEDIA:${shot}。`;
  }

  const validImages = Array.isArray(images)
    ? images.filter((u) => typeof u === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(u))
    : [];
  const userContent: unknown = validImages.length
    ? [
        { type: 'text', text: text || '请查看附带的图片。' },
        ...validImages.map((url) => ({ type: 'image_url', image_url: { url } })),
      ]
    : text;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) ctl.abort();

  let res;
  try {
    res = await fetch(`${hermesBase()}/v1/chat/completions`, {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: browserPreview ? 'application/json' : 'text/event-stream',
        Authorization: `Bearer ${hermesKey()}`,
        'X-Hermes-Session-Id': hermesSessionId,
      },
      body: JSON.stringify({
        model: 'hermes-agent',
        // Hermes expands MEDIA tags in the final JSON, not in ordinary streamed text.
        stream: !browserPreview,
        messages: [{ role: 'user', content: userContent }],
      }),
    });
  } catch (err) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (isAbortError(err)) {
      if (signal?.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
      throw new HermesError(`深度任务超时（${REQUEST_TIMEOUT_MS / 60000} 分钟）`, 504);
    }
    throw new HermesError(`无法连接 Hermes：${errorMessage(err)}`, 502);
  }

  if (!res.ok) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    const raw = await res.text().catch(() => '');
    throw new HermesError(`Hermes 返回 ${res.status}：${raw.slice(0, 300)}`, res.status);
  }

  if (browserPreview) {
    try {
      const { content, image, usage, finishReason } = await readBrowserPreview(res);
      const caption = content || (image ? '已截取当前浏览器画面。' : '未收到浏览器截图。');
      emit({ type: 'content', text: caption });
      emit({ type: 'browser_preview', image });
      return { content: caption, usage, finishReason };
    } catch (err) {
      if (isAbortError(err)) throw new HermesError('等待浏览器截图超时', 504);
      if (err instanceof HermesError) throw err;
      throw new HermesError('无法读取 Hermes 的浏览器截图结果');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  let content = '';
  let reasoning = '';
  let finishReason = '';
  let usage: any = null;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  // 终止状态：只有见过 finish_reason 或 [DONE] 才算完整——干净 EOF 可能是
  // 隧道/代理中途断流；finish_reason 为 error/cancelled 是上游显式失败，不是成功。
  let sawDone = false;
  let upstreamError = '';
  const partial = () => {
    const shape: { partialContent?: string; partialReasoning?: string } = {};
    shape.partialContent = content;
    shape.partialReasoning = reasoning;
    return shape;
  };
  const consumeFrame = (payload: string) => {
    let evt;
    try {
      evt = JSON.parse(payload);
    } catch {
      return;
    }
    if (!evt || typeof evt !== 'object') return;

    // 工具进度事件在 chunk 顶层
    if (evt.tool && evt.status === 'running') {
      emit({
        type: 'tool_start',
        key: evt.toolCallId || evt.tool,
        tool: evt.tool,
        label: shortLabel(evt),
      });
      return;
    }
    if (evt.tool && (evt.status === 'completed' || evt.status === 'failed')) {
      emit({
        type: 'tool_result',
        key: evt.toolCallId || evt.tool,
        ok: evt.status === 'completed',
      });
      return;
    }

    const delta = evt.choices?.[0]?.delta || {};
    if (delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      emit({ type: 'reasoning', text: delta.reasoning_content });
    }
    if (delta.content) {
      content += delta.content;
      emit({ type: 'content', text: delta.content });
    }
    const fr = evt.choices?.[0]?.finish_reason;
    if (fr) finishReason = fr;
    if (evt.usage) usage = evt.usage;
    // hermes 的失败终态：finish_reason=error/cancelled 且顶层带 error.message——
    // 这一帧之后仍是 200 + [DONE]，不拦就会被当成正常完成
    if (evt.error && typeof evt.error.message === 'string') upstreamError = evt.error.message;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') { sawDone = true; continue; }
        consumeFrame(payload);
      }
    }
    // EOF 尾包：最后一帧可能完整但没有结尾换行
    buf += decoder.decode();
    for (const line of buf.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') { sawDone = true; continue; }
      consumeFrame(payload);
    }

    if (upstreamError || finishReason === 'error' || finishReason === 'cancelled') {
      throw Object.assign(new Error(`深度任务失败：${upstreamError || finishReason}`), { upstreamTerminal: true, ...partial() });
    }
    if (!finishReason && !sawDone) {
      throw Object.assign(new Error('流未完成：连接中断（未收到终止帧）'), { incomplete: true, ...partial() });
    }
  } catch (err) {
    // 本地异常也要掐死上游流——否则 hermes 继续跑、连接占着
    try { reader.cancel(); } catch { /* 尽力而为 */ }
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (isAbortError(err)) {
      // 区分来源：外部 signal 中止才是用户取消；否则是内部超时（10 分钟）
      if (signal?.aborted) {
        throw Object.assign(new Error('已取消'), { aborted: true, ...partial() });
      }
      throw Object.assign(new HermesError(`深度任务超时（${REQUEST_TIMEOUT_MS / 60000} 分钟）`, 504), partial());
    }
    throw Object.assign(err, partial());
  }

  clearTimeout(timer);
  signal?.removeEventListener('abort', onAbort);
  emit({ type: 'done', usage, finishReason });
  return { content, reasoning, usage, finishReason };
}

export interface HermesStoredMessage {
  id?: number | string;
  role?: string;
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  tool_calls?: unknown[] | null;
  tool_call_id?: string | null;
  tool_name?: string | null;
  finish_reason?: string | null;
  timestamp?: number | string | null;
}

/**
 * 拉取 Hermes 会话最近的消息（服务重启后孤儿任务恢复用）。
 * 不抛网络/404 异常，返回 { ok, status, messages } 方便轮询判断。
 */
export async function fetchHermesMessages(
  hermesSessionId: string,
  limit = 20,
): Promise<{ ok: boolean; status: number; messages: HermesStoredMessage[] }> {
  if (!hermesKey()) return { ok: false, status: 0, messages: [] };
  try {
    const r = await fetch(
      `${hermesBase()}/api/sessions/${encodeURIComponent(hermesSessionId)}/messages?limit=${limit}&order=latest`,
      {
        headers: { Authorization: `Bearer ${hermesKey()}` },
        signal: AbortSignal.timeout(6_000),
      },
    );
    if (!r.ok) return { ok: false, status: r.status, messages: [] };
    let body: { data?: unknown; messages?: unknown } | null = null;
    try {
      body = (await r.json()) as { data?: unknown; messages?: unknown } | null;
    } catch {
      body = null;
    }
    const raw = Array.isArray(body?.data) ? body.data : Array.isArray(body?.messages) ? body.messages : [];
    return { ok: true, status: r.status, messages: raw as HermesStoredMessage[] };
  } catch {
    return { ok: false, status: 0, messages: [] };
  }
}

/**
 * 拉取 hermes 会话的消息列表（断线恢复用）。
 * 返回 { messages, running } —— running 目前只能通过会话元数据推断。
 */
export async function getSessionDetail(hermesSessionId: string): Promise<any> {
  const r = await fetch(`${hermesBase()}/api/sessions/${hermesSessionId}/messages`, {
    headers: { Authorization: `Bearer ${hermesKey()}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new HermesError(`拉取 hermes 会话失败：${r.status}`, r.status);
  return r.json();
}

export async function getSessionMeta(hermesSessionId: string): Promise<any> {
  const r = await fetch(`${hermesBase()}/api/sessions/${encodeURIComponent(hermesSessionId)}`, {
    headers: { Authorization: `Bearer ${hermesKey()}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) return null;
  return r.json();
}
