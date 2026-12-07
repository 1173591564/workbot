/**
 * Token 用量账本：记录每一次 LLM 调用并聚合统计（支持按日趋势、模型、调用源与缓存命中率）。
 *
 * 账本表 `usageLogs` 不随会话删除级联清空，确保历史消耗与预算账单始终完整。
 */
import crypto from 'node:crypto';
import { getDb } from './orm/index.js';
import { errorMessage } from './errors.js';
import { normalizeUsage } from './token-budget.js';
import type { Usage, UsageLogRecord, UsageSource } from './types.js';
import { getSession } from './sessions.js';

interface PricingRate {
  cacheHitPerM: number;
  cacheMissPerM: number;
  outputPerM: number;
}

/** DeepSeek 官方公开人民币参考单价（元 / 百万 tokens），可通过 USAGE_PRICING_JSON 环境变量覆盖 */
const DEFAULT_PRICING: Record<string, PricingRate> = {
  'deepseek-flash': { cacheHitPerM: 0.2, cacheMissPerM: 2.0, outputPerM: 3.0 },
  'deepseek-v4-pro': { cacheHitPerM: 0.5, cacheMissPerM: 4.0, outputPerM: 12.0 },
  'hermes-agent': { cacheHitPerM: 0.2, cacheMissPerM: 2.0, outputPerM: 3.0 },
};

function pricingFor(model: string): PricingRate {
  const raw = process.env.USAGE_PRICING_JSON;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, Partial<PricingRate>>;
      const custom = parsed[model] || parsed.default;
      if (custom && typeof custom.cacheMissPerM === 'number' && typeof custom.outputPerM === 'number') {
        return {
          cacheHitPerM: typeof custom.cacheHitPerM === 'number' ? custom.cacheHitPerM : custom.cacheMissPerM * 0.1,
          cacheMissPerM: custom.cacheMissPerM,
          outputPerM: custom.outputPerM,
        };
      }
    } catch { /* ignore invalid override */ }
  }
  return DEFAULT_PRICING[model] || DEFAULT_PRICING['deepseek-flash'];
}

export function estimateCostCny(row: {
  model: string;
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
}): number {
  const rate = pricingFor(row.model);
  const hit = Math.max(0, row.cacheHitTokens || 0);
  const miss = row.cacheMissTokens > 0 || hit > 0
    ? Math.max(0, row.cacheMissTokens || 0)
    : Math.max(0, row.promptTokens || 0);
  const out = Math.max(0, row.completionTokens || 0);
  return (hit * rate.cacheHitPerM + miss * rate.cacheMissPerM + out * rate.outputPerM) / 1_000_000;
}

/** 写入一条用量记录。账本故障绝不能中断聊天/工作台主流程。 */
export function recordUsage(opts: {
  sessionId?: string | null;
  nodeId?: string | null;
  source: UsageSource;
  model?: string | null;
  usage: unknown;
  createdAt?: number;
}): UsageLogRecord | null {
  const u = normalizeUsage(opts.usage);
  if (!u) return null;
  const promptTokens = u.prompt_tokens || 0;
  const completionTokens = u.completion_tokens || 0;
  const reasoningTokens = u.reasoning_tokens || 0;
  const cacheHitTokens = u.prompt_cache_hit_tokens || 0;
  const cacheMissTokens = u.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - cacheHitTokens);
  const totalTokens = u.total_tokens || (promptTokens + completionTokens);
  const rec: UsageLogRecord = {
    id: crypto.randomUUID(),
    sessionId: opts.sessionId || null,
    nodeId: opts.nodeId || null,
    source: opts.source,
    model: String(opts.model || 'deepseek-flash'),
    promptTokens,
    completionTokens,
    reasoningTokens,
    cacheHitTokens,
    cacheMissTokens,
    totalTokens,
    createdAt: opts.createdAt || Date.now(),
  };
  try {
    getDb().insert('usageLogs', rec as unknown as Record<string, unknown>);
  } catch (err) {
    console.warn('[usage] 写入用量日志失败：', errorMessage(err));
  }
  return rec;
}

export interface UsageTotals {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  estimatedCostCny: number;
}

function emptyTotals(): UsageTotals {
  return {
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    estimatedCostCny: 0,
  };
}

function accumulate(target: UsageTotals, row: UsageLogRecord): void {
  target.calls += 1;
  target.promptTokens += row.promptTokens || 0;
  target.completionTokens += row.completionTokens || 0;
  target.reasoningTokens += row.reasoningTokens || 0;
  target.cacheHitTokens += row.cacheHitTokens || 0;
  target.cacheMissTokens += row.cacheMissTokens || 0;
  target.totalTokens += row.totalTokens || 0;
  target.estimatedCostCny += estimateCostCny(row);
}

function finalizeTotals(t: UsageTotals): UsageTotals {
  t.cacheHitRate = t.promptTokens > 0 ? Number((t.cacheHitTokens / t.promptTokens).toFixed(4)) : 0;
  t.estimatedCostCny = Number(t.estimatedCostCny.toFixed(4));
  return t;
}

export function getSessionUsageSummary(sessionId: string): UsageTotals {
  const totals = emptyTotals();
  try {
    const rows = getDb().all('usageLogs', { sessionId }) as UsageLogRecord[];
    for (const r of rows) accumulate(totals, r);
  } catch { /* ignore */ }
  return finalizeTotals(totals);
}

export type UsageRange = 'today' | '7d' | '30d' | 'all';

function dayKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getUsageStats({
  range = '7d',
  sessionId = null,
}: {
  range?: UsageRange;
  sessionId?: string | null;
} = {}) {
  const now = Date.now();
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const cutoff = range === 'today'
    ? startOfToday.getTime()
    : range === '7d'
      ? startOfToday.getTime() - 6 * 86_400_000
      : range === '30d'
        ? startOfToday.getTime() - 29 * 86_400_000
        : 0;

  let allRows: UsageLogRecord[] = [];
  try {
    allRows = getDb().all('usageLogs') as UsageLogRecord[];
  } catch {
    allRows = [];
  }

  const filtered = cutoff > 0
    ? allRows.filter((r) => (r.createdAt || 0) >= cutoff)
    : allRows;

  const totals = emptyTotals();
  const byModelMap = new Map<string, UsageTotals>();
  const bySourceMap = new Map<string, UsageTotals>();
  const bySessionMap = new Map<string, UsageTotals>();
  const byDayMap = new Map<string, { day: string; promptTokens: number; completionTokens: number; totalTokens: number; calls: number; costCny: number }>();

  const daysCount = range === 'today' ? 1 : range === '30d' ? 30 : 7;
  if (range !== 'all') {
    for (let i = daysCount - 1; i >= 0; i -= 1) {
      const key = dayKey(startOfToday.getTime() - i * 86_400_000);
      byDayMap.set(key, { day: key, promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0, costCny: 0 });
    }
  }

  for (const r of filtered) {
    accumulate(totals, r);

    const mKey = r.model || 'unknown';
    const mAgg = byModelMap.get(mKey) || emptyTotals();
    accumulate(mAgg, r);
    byModelMap.set(mKey, mAgg);

    const sKey = r.source || 'fast';
    const sAgg = bySourceMap.get(sKey) || emptyTotals();
    accumulate(sAgg, r);
    bySourceMap.set(sKey, sAgg);

    if (r.sessionId) {
      const sessAgg = bySessionMap.get(r.sessionId) || emptyTotals();
      accumulate(sessAgg, r);
      bySessionMap.set(r.sessionId, sessAgg);
    }

    const dk = dayKey(r.createdAt || now);
    const dEntry = byDayMap.get(dk) || { day: dk, promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0, costCny: 0 };
    dEntry.promptTokens += r.promptTokens || 0;
    dEntry.completionTokens += r.completionTokens || 0;
    dEntry.totalTokens += r.totalTokens || 0;
    dEntry.calls += 1;
    dEntry.costCny += estimateCostCny(r);
    byDayMap.set(dk, dEntry);
  }

  const dailySeries = [...byDayMap.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-30)
    .map((d) => ({ ...d, costCny: Number(d.costCny.toFixed(4)) }));

  const byModel = [...byModelMap.entries()]
    .map(([model, agg]) => ({ model, ...finalizeTotals(agg) }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const bySource = [...bySourceMap.entries()]
    .map(([source, agg]) => ({ source, ...finalizeTotals(agg) }))
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const topSessions = [...bySessionMap.entries()]
    .map(([sid, agg]) => {
      const s = getSession(sid);
      return {
        sessionId: sid,
        title: s?.title || '（已删除对话）',
        alive: !!s,
        ...finalizeTotals(agg),
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 8);

  return {
    range,
    totals: finalizeTotals(totals),
    byModel,
    bySource,
    dailySeries,
    topSessions,
    sessionSummary: sessionId ? getSessionUsageSummary(sessionId) : null,
  };
}
