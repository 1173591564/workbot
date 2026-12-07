import { json } from './http-util.js';
import type { Req, Res, RouteCtx } from './http-util.js';
import { getUsageStats, type UsageRange } from './usage.js';
import { getSession } from './sessions.js';
import { computeSessionContextBudget } from './token-budget.js';
import { activeCheckpointForPath, toBudgetCheckpointHint } from './memory.js';

const VALID_RANGES = new Set<UsageRange>(['today', '7d', '30d', 'all']);

export async function handleUsage(req: Req, res: Res, { pathname, method }: RouteCtx): Promise<boolean> {
  if (pathname === '/api/usage/stats' && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const rawRange = (url.searchParams.get('range') || '7d') as UsageRange;
    const range: UsageRange = VALID_RANGES.has(rawRange) ? rawRange : '7d';
    const sessionId = (url.searchParams.get('sessionId') || '').trim() || null;
    const stats = getUsageStats({ range, sessionId });
    const session = sessionId ? getSession(sessionId) : null;
    const cp = session ? activeCheckpointForPath(session) : null;
    const contextBudget = session ? computeSessionContextBudget(session, toBudgetCheckpointHint(cp)) : null;
    json(res, 200, { ...stats, contextBudget });
    return true;
  }
  return false;
}
