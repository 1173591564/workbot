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

const REQUEST_TIMEOUT_MS = 600_000; // 深度任务分钟级,给足

function hermesBase() {
  return (process.env.HERMES_URL || 'http://127.0.0.1:8642').replace(/\/+$/, '');
}
function hermesKey() {
  return process.env.HERMES_API_KEY || '';
}

export function hermesConfigured() {
  return !!hermesKey();
}

/* hermes 的 label 常带整段代码/命令原文——单行化并截断,工具卡才不会爆炸 */
function shortLabel(evt) {
  const raw = String(evt.label || evt.tool || '').replace(/\s+/g, ' ').trim();
  return raw.length > 72 ? raw.slice(0, 72) + '…' : raw || evt.tool;
}

export class HermesError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
    this.isUserError = true;
  }
}

/**
 * 发一轮深度对话。text 只含本轮新提问；hermes 侧自己接续历史。
 * hermesSessionId: cb-<chatbot会话id>,首轮即创建,后续同 id 续跑。
 */
export async function chatDeep({ text, hermesSessionId, signal, emit }) {
  if (!hermesKey()) throw new HermesError('Hermes 未配置（HERMES_API_KEY 缺失）', 500);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  let res;
  try {
    res = await fetch(`${hermesBase()}/v1/chat/completions`, {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${hermesKey()}`,
        'X-Hermes-Session-Id': hermesSessionId,
      },
      body: JSON.stringify({
        model: 'hermes-agent',
        stream: true,
        messages: [{ role: 'user', content: text }],
      }),
    });
  } catch (err) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (err.name === 'AbortError') {
      if (signal?.aborted) throw Object.assign(new Error('已取消'), { aborted: true });
      throw new HermesError(`深度任务超时（${REQUEST_TIMEOUT_MS / 60000} 分钟）`, 504);
    }
    throw new HermesError(`无法连接 Hermes：${err.message}`, 502);
  }

  if (!res.ok) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    const raw = await res.text().catch(() => '');
    throw new HermesError(`Hermes 返回 ${res.status}：${raw.slice(0, 300)}`, res.status);
  }

  let content = '';
  let reasoning = '';
  let finishReason = '';
  let usage = null;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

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
        if (payload === '[DONE]') continue;
        let evt;
        try {
          evt = JSON.parse(payload);
        } catch {
          continue;
        }

        // 工具进度事件在 chunk 顶层
        if (evt.tool && evt.status === 'running') {
          emit({
            type: 'tool_start',
            key: evt.toolCallId || evt.tool,
            tool: evt.tool,
            label: shortLabel(evt),
          });
          continue;
        }
        if (evt.tool && (evt.status === 'completed' || evt.status === 'failed')) {
          emit({
            type: 'tool_result',
            key: evt.toolCallId || evt.tool,
            ok: evt.status === 'completed',
          });
          continue;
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
      }
    }
  } catch (err) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (err.name === 'AbortError' || signal?.aborted) {
      const e = new Error('已取消');
      e.aborted = true;
      e.partialContent = content;
      e.partialReasoning = reasoning;
      throw e;
    }
    err.partialContent = content;
    err.partialReasoning = reasoning;
    throw err;
  }

  clearTimeout(timer);
  signal?.removeEventListener('abort', onAbort);
  emit({ type: 'done', usage, finishReason });
  return { content, reasoning, usage, finishReason };
}

/**
 * 拉取 hermes 会话的消息列表（断线恢复用）。
 * 返回 { messages, running } —— running 目前只能通过会话元数据推断。
 */
export async function getSessionDetail(hermesSessionId) {
  const r = await fetch(`${hermesBase()}/api/sessions/${hermesSessionId}/messages`, {
    headers: { Authorization: `Bearer ${hermesKey()}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new HermesError(`拉取 hermes 会话失败：${r.status}`, r.status);
  return r.json();
}

export async function getSessionMeta(hermesSessionId) {
  const r = await fetch(`${hermesBase()}/api/sessions/${encodeURIComponent(hermesSessionId)}`, {
    headers: { Authorization: `Bearer ${hermesKey()}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) return null;
  return r.json();
}
