/**
 * Token 估算、上游 usage 规范化与上下文窗口水位计算。
 *
 * 设计要点：
 *   1. 零第三方依赖（不引入 tiktoken WASM）；
 *   2. 优先锚定当前分支最近一次真实返回的上游 `prompt_tokens + completion_tokens`，
 *      仅对锚点之后的新增消息或压缩后的工作记忆走估算，兼顾精度与零开销；
 *   3. 2026 主流模型默认 1M 上下文窗口，自动压缩默认 256K 阈值（可配置 128K/256K/512K/关闭）。
 */
import type { ChatNode, ContextBudget, SessionTree, Usage } from './types.js';
import { pathOf } from './sessions.js';
import { getConfig } from './config.js';

export const DEFAULT_CONTEXT_WINDOW = 1_000_000;

const BASE_WINDOWS: Record<string, number> = {
  'deepseek-flash': 1_000_000,
  'deepseek-v4-pro': 1_000_000,
  'hermes-agent': 1_000_000,
};

function envContextWindows(): Record<string, number> {
  const raw = process.env.MODEL_CONTEXT_WINDOWS;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed || {})) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 4_000) out[k] = Math.floor(v);
    }
    return out;
  } catch {
    return {};
  }
}

export function contextWindowForModel(model?: string | null): number {
  const overrides = envContextWindows();
  const key = String(model || '').trim();
  if (key && overrides[key]) return overrides[key];
  if (key && BASE_WINDOWS[key]) return BASE_WINDOWS[key];
  return overrides.default || DEFAULT_CONTEXT_WINDOW;
}

/**
 * 规范化不同上游（DeepSeek / OpenAI / Hermes）返回的 usage 载荷。
 * 无有效数值时返回 null。
 */
export function normalizeUsage(raw: unknown): Usage | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const totalRaw = Number(u.total_tokens ?? 0);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  const promptTokens = Number.isFinite(prompt) && prompt > 0 ? Math.floor(prompt) : 0;
  const completionTokens = Number.isFinite(completion) && completion > 0 ? Math.floor(completion) : 0;
  if (promptTokens === 0 && completionTokens === 0 && !(Number.isFinite(totalRaw) && totalRaw > 0)) {
    return null;
  }
  const totalTokens = Number.isFinite(totalRaw) && totalRaw > 0
    ? Math.floor(totalRaw)
    : promptTokens + completionTokens;

  const pDetails = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object')
    ? (u.prompt_tokens_details as Record<string, unknown>)
    : null;
  const cDetails = (u.completion_tokens_details && typeof u.completion_tokens_details === 'object')
    ? (u.completion_tokens_details as Record<string, unknown>)
    : null;

  const hitRaw = Number(u.prompt_cache_hit_tokens ?? pDetails?.cached_tokens ?? 0);
  const cacheHit = Number.isFinite(hitRaw) && hitRaw > 0 ? Math.min(promptTokens, Math.floor(hitRaw)) : 0;
  const missRaw = u.prompt_cache_miss_tokens !== undefined
    ? Number(u.prompt_cache_miss_tokens)
    : Math.max(0, promptTokens - cacheHit);
  const cacheMiss = Number.isFinite(missRaw) && missRaw >= 0 ? Math.floor(missRaw) : Math.max(0, promptTokens - cacheHit);

  const reasonRaw = Number(u.reasoning_tokens ?? cDetails?.reasoning_tokens ?? 0);
  const reasoningTokens = Number.isFinite(reasonRaw) && reasonRaw > 0 ? Math.floor(reasonRaw) : 0;

  const out: Usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };
  if (reasoningTokens > 0) out.reasoning_tokens = reasoningTokens;
  if (cacheHit > 0 || u.prompt_cache_hit_tokens !== undefined || pDetails?.cached_tokens !== undefined) {
    out.prompt_cache_hit_tokens = cacheHit;
    out.prompt_cache_miss_tokens = cacheMiss;
  }
  return out;
}

/**
 * 零依赖中英混合 token 估算器：
 * - CJK 汉字约 0.65 token/字（DeepSeek BPE 实测均值 ~0.6–0.7）
 * - ASCII / 数字 / 代码约 0.28 token/字符
 * - 其余符号 / Emoji 约 1.0 token/字符
 */
export function estimateTokens(text: string | null | undefined): number {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) {
      ascii += 1;
    } else if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.65 + ascii * 0.28 + other * 0.9));
}

export function estimateNodeTokens(node: ChatNode): number {
  let total = 6 + estimateTokens(node.content);
  if (Array.isArray(node.files) && node.files.length) {
    for (const raw of node.files) {
      const f = raw as { isImage?: boolean; image?: string; fileId?: string };
      total += f?.isImage || f?.image ? 400 : 180;
    }
  }
  if (Array.isArray(node.tools) && node.tools.length) {
    total += node.tools.length * 48;
  }
  return total;
}

export interface BudgetCheckpointHint {
  watermarkNodeId: string | null;
  memoryTokens: number;
  compactedCount: number;
  savedTokens: number;
  /** 检查点创建时间：早于它的旧消息 usage.prompt_tokens 是压缩前口径，不得当作压缩后锚点 */
  createdAt?: number;
}

/**
 * 计算会话当前分支的上下文水位：
 * - 若有激活的记忆检查点，只统计水位线之后的原始消息 + 工作记忆体量；
 * - 若水位线之后有真实 `usage.prompt_tokens`，则以其为精确锚点叠加其后增量。
 */
export function computeSessionContextBudget(
  session: SessionTree | null | undefined,
  checkpoint?: BudgetCheckpointHint | null,
): ContextBudget {
  const cfg = getConfig();
  const contextWindow = contextWindowForModel(session?.model);
  const thresholdTokens = cfg.autoCompact && cfg.autoCompactThreshold > 0
    ? cfg.autoCompactThreshold
    : 0;
  const autoCompactEnabled = thresholdTokens > 0;

  if (!session) {
    return {
      usedTokens: 0,
      contextWindow,
      ratio: 0,
      level: 'ok',
      thresholdTokens,
      autoCompactEnabled,
      measured: false,
      uncompactedMessages: 0,
      watermarkNodeId: null,
      compactedCount: 0,
      savedTokens: 0,
    };
  }

  const path = pathOf(session);
  let startIdx = 0;
  let activeWatermark: string | null = null;
  let memoryTokens = 0;
  let compactedCount = 0;
  let savedTokens = 0;

  if (checkpoint?.watermarkNodeId) {
    const wmIdx = path.findIndex((n) => n.id === checkpoint.watermarkNodeId);
    if (wmIdx >= 0) {
      startIdx = wmIdx + 1;
      activeWatermark = checkpoint.watermarkNodeId;
      memoryTokens = Math.max(0, checkpoint.memoryTokens || 0);
      compactedCount = Math.max(0, checkpoint.compactedCount || 0);
      savedTokens = Math.max(0, checkpoint.savedTokens || 0);
    }
  } else if (checkpoint && checkpoint.memoryTokens > 0) {
    memoryTokens = checkpoint.memoryTokens;
  }

  const activeSlice = path.slice(startIdx);
  const sysOverhead = estimateTokens(cfg.systemPrompt || '') + 80;

  // 寻找水位线之后最后一个带真实 prompt_tokens 的助手消息；
  // 若存在比它更新的记忆压缩检查点，该旧消息的 prompt_tokens 是压缩前的历史口径，必须改走压缩后重算。
  const cpTime = activeWatermark && checkpoint?.createdAt ? checkpoint.createdAt : 0;
  let lastMeasuredIdx = -1;
  for (let i = activeSlice.length - 1; i >= 0; i -= 1) {
    const u = activeSlice[i].usage;
    if (
      activeSlice[i].role === 'assistant'
      && u
      && u.prompt_tokens > 0
      && (!cpTime || (activeSlice[i].createdAt || 0) >= cpTime)
    ) {
      lastMeasuredIdx = i;
      break;
    }
  }

  let usedTokens = 0;
  let measured = false;
  if (lastMeasuredIdx >= 0) {
    const anchor = activeSlice[lastMeasuredIdx];
    const u = anchor.usage!;
    measured = true;
    usedTokens = u.prompt_tokens + (u.completion_tokens || 0);
    for (let i = lastMeasuredIdx + 1; i < activeSlice.length; i += 1) {
      usedTokens += estimateNodeTokens(activeSlice[i]);
    }
  } else {
    usedTokens = activeSlice.length || memoryTokens ? sysOverhead + memoryTokens : 0;
    for (const n of activeSlice) {
      usedTokens += estimateNodeTokens(n);
    }
  }

  const ratio = contextWindow > 0 ? Math.min(1, usedTokens / contextWindow) : 0;
  let level: 'ok' | 'warn' | 'high' = 'ok';
  if (autoCompactEnabled && thresholdTokens > 0) {
    if (usedTokens >= thresholdTokens * 0.9 || ratio >= 0.8) level = 'high';
    else if (usedTokens >= thresholdTokens * 0.6 || ratio >= 0.5) level = 'warn';
  } else {
    if (ratio >= 0.8) level = 'high';
    else if (ratio >= 0.5) level = 'warn';
  }

  return {
    usedTokens,
    contextWindow,
    ratio: Number(ratio.toFixed(4)),
    level,
    thresholdTokens,
    autoCompactEnabled,
    measured,
    uncompactedMessages: activeSlice.length,
    watermarkNodeId: activeWatermark,
    compactedCount,
    savedTokens,
  };
}
