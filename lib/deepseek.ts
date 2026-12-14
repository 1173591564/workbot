/**
 * DeepSeek 流式对话 —— 官方「全家桶」直通。
 *
 * 和上一版的区别：
 *   旧版：后端自己写爬虫（Bing/Tavily/…）+ 自研 function calling 循环，
 *         用的是 deepseek-chat / deepseek-reasoner（2026-07-24 已被官方停用）。
 *   新版：联网搜索 / 阅读链接交给官方服务端工具，后端只做转发和事件整理：
 *         tools: [{type:"deepseek_web_search"}, {type:"deepseek_read_url"}]
 *
 * 官方约定（见 web_tools 文档）：
 *   - 工具调用过程在 choice.server_tool_event 里：call_started / call_completed / step_reasoning_done
 *   - 完整的 server_tool_calls 与 annotations 只在带 finish_reason 的最后一个 chunk 的 delta 中给一次
 *   - annotations 元素形如 {type:"url_citation", url_citation:{url,title,start_index,end_index}}
 */

import { errorMessage, isAbortError } from './errors.js';
import { getConfig } from './config.js';
import type { Usage } from './types.js';

const REQUEST_TIMEOUT_MS = 300000; // 深度搜索会连着调很多次工具，给足时间

export class UserError extends Error {
  status: number;
  isUserError: boolean;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
    this.isUserError = true;
  }
}

/** 联网工具与文件解析仅支持官方 DeepSeek API 的 deepseek-flash */
export const MODELS = ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4.1-flash'];
export function isOpenCodeBaseUrl(baseUrl?: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'opencode.ai' || host.endsWith('.opencode.ai');
  } catch {
    return false;
  }
}
export function supportsServerTools(model: string, baseUrl?: string | null): boolean {
  if (isOpenCodeBaseUrl(baseUrl)) return false;
  return model === 'deepseek-flash';
}

function endpoint(baseUrl: string | undefined): string {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  return `${base}/chat/completions`;
}

export interface ClientToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** 构造请求体：把设置翻译成官方参数 */
export function buildBody({
  messages,
  model,
  cfg,
  clientTools,
}: {
  messages: unknown;
  model: string;
  cfg: any;
  clientTools?: readonly object[];
}) {
  const body = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  } as {
    model: string; messages: unknown; stream: boolean;
    stream_options: { include_usage: boolean };
    thinking?: { type: string }; safety_check?: { level: string };
    title?: { enabled: boolean }; tools?: object[]; tool_choice?: string;
  };

  // 思考模式：新版模型默认开启思考，必须显式传 disabled 才能真正关闭
  body.thinking = { type: cfg.thinking ? 'enabled' : 'disabled' };
  if (cfg.safety) body.safety_check = { level: 'high' };
  if (cfg.title) body.title = { enabled: true };

  const tools: object[] = [];
  let hasServerWebTools = false;
  if (supportsServerTools(model, cfg?.baseUrl)) {
    if (cfg.webSearch !== false) {
      tools.push({ type: 'deepseek_web_search' });
      hasServerWebTools = true;
    }
    if (cfg.readUrl !== false) {
      tools.push({ type: 'deepseek_read_url' });
      hasServerWebTools = true;
    }
  }
  // DeepSeek 服务端实证约束：
  //   - 非思考模式下混发 client function tools 与 deepseek_web_search 直接报 HTTP 400；
  //   - 思考模式下虽不报 400，但服务端会静默丢弃 deepseek_web_search / deepseek_read_url，导致联网完全失效。
  // 因此只要本轮启用了官方服务端联网工具，绝不混发客户端 function tools（自动跨会话记忆召回仍照常注入）；
  // 关闭联网搜索或切换到不支持官方服务端工具的模型（如 V4 Pro）时，完整暴露客户端 MEMORY_TOOLS 逃生口。
  if (Array.isArray(clientTools) && clientTools.length > 0 && !hasServerWebTools) {
    tools.push(...clientTools);
  }
  if (tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  return body;
}

/**
 * 发一次流式请求，边收边把事件抛给上层。
 * 不做任何工具循环——服务端已经把搜索/抓取/拼上下文全做完了。
 *
 * emit 出去的事件：
 *   {type:'reasoning', text}
 *   {type:'content', text}
 *   {type:'tool_start',   id, step, call}                    模型开始搜索/读网页
 *   {type:'tool_result',  id, step, call}                    调用结束（含 sources/page/error）
 *   {type:'step_done',    step}
 *   {type:'annotations',  list}                              引用来源
 *   {type:'done', usage, finishReason, serverCalls, annotations}
 */
export async function runChat({
  messages,
  model = 'deepseek-flash',
  signal,
  emit,
  cfg: cfgIn,
  sessionId,
  clientTools,
}: {
  messages: unknown;
  model?: string;
  signal?: AbortSignal;
  emit: (evt: any) => void;
  cfg?: any;
  sessionId?: string | null;
  clientTools?: readonly object[];
}) {
  // cfg 可以由调用方传入（本轮已按请求覆盖过），没传才回落到全局配置
  const cfg = cfgIn || getConfig();
  if (!cfg.apiKey) {
    throw new UserError('还没有配置 DeepSeek API Key。点左下角「设置」填入以 sk- 开头的密钥即可开始聊天。', 400);
  }

  const body = buildBody({ messages, model, cfg, clientTools });

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) ctl.abort();

  let res;
  try {
    res = await fetch(endpoint(cfg.baseUrl), {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${cfg.apiKey}`,
        ...(isOpenCodeBaseUrl(cfg.baseUrl)
          ? {
              'x-opencode-session': (() => {
                const raw = String(sessionId || '').trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
                return raw ? (raw.startsWith('ses_') ? raw : `ses_${raw}`) : 'ses_workbot';
              })(),
            }
          : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (isAbortError(err)) {
      if (signal?.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
      throw new UserError(`请求超时（${REQUEST_TIMEOUT_MS / 1000}s）`, 504);
    }
    throw new UserError(`无法连接 DeepSeek：${errorMessage(err)}`, 502);
  }

  if (!res.ok) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    const raw = await res.text().catch(() => '');
    let detail = raw.slice(0, 600);
    try {
      const j = JSON.parse(raw);
      detail = j.error?.message || j.message || detail;
    } catch {
      /* 保留原样 */
    }
    const hint =
      res.status === 401
        ? 'API Key 无效或未填写，请在左下角「设置」里更新。'
        : res.status === 402
          ? '账户余额不足，请到 DeepSeek 平台充值。'
          : res.status === 429
            ? '请求过于频繁，稍后再试。'
            : res.status === 400 && /model/i.test(detail)
              ? '模型名可能不对：请用 deepseek-flash 或 deepseek-v4-pro。'
              : '';
    throw new UserError(
      `DeepSeek 返回 ${res.status}${detail ? `：${detail}` : ''}${hint ? `\n${hint}` : ''}`,
      res.status
    );
  }

  let content = '';
  let reasoning = '';
  let finishReason = '';
  let usage: Usage | null = null;
  let serverCalls: any[] | null = null;
  let annotations: any[] | null = null;
  let title = '';
  const toolCallsByIdx = new Map<number, ClientToolCall>();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const consume = (chunk: any) => {
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];

    // 工具事件是和 delta 并列的字段，优先处理
    const ev = choice?.server_tool_event || chunk.server_tool_event;
    if (ev) {
      if (ev.type === 'call_started') {
        emit({ type: 'tool_start', step: ev.step ?? 0, call: ev.call || {} });
      } else if (ev.type === 'call_completed') {
        emit({ type: 'tool_result', step: ev.step ?? 0, call: ev.call || {} });
      } else if (ev.type === 'step_reasoning_done') {
        emit({ type: 'step_done', step: ev.step ?? 0 });
      }
    }

    if (!choice) return;
    const delta = choice.delta || {};

    if (delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      emit({ type: 'reasoning', text: delta.reasoning_content });
    }
    if (delta.content) {
      content += delta.content;
      emit({ type: 'content', text: delta.content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : toolCallsByIdx.size;
        let slot = toolCallsByIdx.get(idx);
        if (!slot) {
          slot = { id: String(tc.id || `call_${idx}`), type: 'function', function: { name: '', arguments: '' } };
          toolCallsByIdx.set(idx, slot);
        }
        if (typeof tc.id === 'string' && tc.id) slot.id = tc.id;
        if (typeof tc.function?.name === 'string' && tc.function.name) slot.function.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string' && tc.function.arguments) slot.function.arguments += tc.function.arguments;
      }
    }

    // 完整结构只在带 finish_reason 的最后一帧出现一次
    if (delta.server_tool_calls) serverCalls = delta.server_tool_calls;
    if (delta.annotations) {
      annotations = delta.annotations;
      emit({ type: 'annotations', list: annotations });
    }
    if (typeof delta.title === 'string' && delta.title.trim()) {
      title = delta.title.trim();
    }

    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
      if (choice.finish_reason === 'content_filter') {
        emit({ type: 'notice', text: '内容被安全策略拦截，仅供参考' });
      }
    }
  };

  // 终止状态：干净 EOF 不等于完成——只有见过 finish_reason 或 [DONE] 才算完整。
  // 代理/隧道/移动网中途断流常常只是 read() 返回 done，什么都不抛。
  let sawDone = false;
  const partial = () => ({ partialContent: content, partialReasoning: reasoning });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') { sawDone = true; continue; }
        let chunk;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }
        // 兼容网关/代理的流内错误帧：HTTP 200 之后用 error 字段报错
        if (chunk?.error) {
          const e: Error & { upstreamError?: boolean } = new Error(chunk.error.message || '上游流内错误');
          e.upstreamError = true;
          throw e;
        }
        consume(chunk);
      }
    }
    // 尾包可能没有换行
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') { sawDone = true; continue; }
        let tail = null;
        try {
          tail = JSON.parse(payload);
        } catch {
          /* 忽略半截帧 */
        }
        if (tail) {
          if (tail.error) {
            const e: Error & { upstreamError?: boolean } = new Error(tail.error.message || '上游流内错误');
            e.upstreamError = true;
            throw e;
          }
          consume(tail);
        }
      }
    }
    if (!finishReason && !sawDone) {
      throw Object.assign(new Error('流未完成：连接中断（未收到终止帧）'), { incomplete: true });
    }
  } catch (err) {
    // 本地异常也要掐死上游流——否则上游继续生成计费，连接挂到自然结束
    try { reader.cancel(); } catch { /* 尽力而为 */ }
    if (isAbortError(err)) {
      // 用户取消要留住部分内容（崩溃恢复契约）；内部超时是失败不是取消
      if (signal?.aborted) throw Object.assign(new Error('已取消'), { aborted: true, ...partial() });
      throw Object.assign(new UserError(`请求超时（${REQUEST_TIMEOUT_MS / 1000}s）`, 504), partial());
    }
    throw Object.assign(err, partial());
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  const toolCalls = [...toolCallsByIdx.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc)
    .filter((tc) => tc.function.name.trim().length > 0);

  emit({ type: 'done', usage, finishReason, serverCalls, annotations, title: title || undefined });
  return { content, reasoning, usage, finishReason, serverCalls, annotations, title: title || undefined, toolCalls };
}
