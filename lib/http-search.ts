import { json, readJsonBody } from './http-util.js';
import type { Req, Res, RouteCtx } from './http-util.js';
import { testEmbeddingConnection } from './embeddings.js';
import { testRerankConnection } from './reranker.js';
import { sameOriginUrl } from './config.js';
import { backfillSearchIndex, getSearchIndexStatus, runVectorBackfillPass } from './search-index.js';
import { hybridSearchChunks } from './search.js';
import {
  deleteProfileFact,
  extractProfileFromRecentSessions,
  extractProfileFromSession,
  listProfileFacts,
  PROFILE_CATEGORIES,
  PROFILE_CATEGORY_LABELS,
  updateProfileFact,
  upsertProfileFact,
} from './user-profile.js';

export async function handleSearch(req: Req, res: Res, { pathname, method }: RouteCtx): Promise<boolean> {
  if (pathname === '/api/search' && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
    const limit = Number(url.searchParams.get('limit') || 10) || 10;
    const excludeSessionId = (url.searchParams.get('excludeSessionId') || '').trim() || null;
    const dateFrom = (url.searchParams.get('dateFrom') || '').trim() || null;
    const dateTo = (url.searchParams.get('dateTo') || '').trim() || null;
    const roleRaw = (url.searchParams.get('role') || '').trim();
    const role = roleRaw === 'user' || roleRaw === 'assistant' ? roleRaw : null;
    const result = await hybridSearchChunks(q, { limit, excludeSessionId, dateFrom, dateTo, role });
    json(res, 200, { query: q, ...result });
    return true;
  }

  if (pathname === '/api/search/status' && method === 'GET') {
    json(res, 200, getSearchIndexStatus());
    return true;
  }

  if (pathname === '/api/search/reindex' && method === 'POST') {
    const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
    const forceRebuild = body?.force === true;
    const status = backfillSearchIndex({ forceRebuild });
    if (body?.syncVectors === true) {
      await runVectorBackfillPass({ drainAll: true });
      json(res, 200, { ok: true, ...getSearchIndexStatus() });
      return true;
    }
    json(res, 200, { ok: true, ...status });
    return true;
  }

  if (pathname === '/api/test-embedding' && method === 'POST') {
    const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
    const override: { baseUrl?: string; apiKey?: string; model?: string } = {};
    if (typeof body?.embeddingBaseUrl === 'string' && body.embeddingBaseUrl.trim()) {
      override.baseUrl = body.embeddingBaseUrl.trim();
    }
    if (typeof body?.embeddingApiKey === 'string' && body.embeddingApiKey.trim()) {
      override.apiKey = body.embeddingApiKey.trim();
    }
    if (typeof body?.embeddingModel === 'string' && body.embeddingModel.trim()) {
      override.model = body.embeddingModel.trim();
    }
    const result = await testEmbeddingConnection(override);
    json(res, 200, result);
    return true;
  }

  if (pathname === '/api/test-rerank' && method === 'POST') {
    const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
    const override: { baseUrl?: string; apiKey?: string; model?: string; keyReused?: boolean } = {};
    if (typeof body?.rerankBaseUrl === 'string' && body.rerankBaseUrl.trim()) {
      override.baseUrl = body.rerankBaseUrl.trim();
    }
    if (typeof body?.rerankApiKey === 'string' && body.rerankApiKey.trim()) {
      override.apiKey = body.rerankApiKey.trim();
    } else if (
      typeof body?.embeddingApiKey === 'string' &&
      body.embeddingApiKey.trim() &&
      typeof body?.embeddingBaseUrl === 'string' &&
      override.baseUrl &&
      sameOriginUrl(override.baseUrl, body.embeddingBaseUrl.trim())
    ) {
      // 未保存设置表单时，如果用户同页刚填了同源 Embedding Key，测试 Reranker 也可即时复用
      override.apiKey = body.embeddingApiKey.trim();
      override.keyReused = true;
    }
    if (typeof body?.rerankModel === 'string' && body.rerankModel.trim()) {
      override.model = body.rerankModel.trim();
    }
    const result = await testRerankConnection(override);
    json(res, 200, result);
    return true;
  }

  if (pathname === '/api/profile' && method === 'GET') {
    json(res, 200, {
      facts: listProfileFacts(),
      categories: PROFILE_CATEGORIES,
      categoryLabels: PROFILE_CATEGORY_LABELS,
    });
    return true;
  }

  if (pathname === '/api/profile' && method === 'POST') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const fact = await upsertProfileFact({
      category: typeof body?.category === 'string' ? body.category : 'preference',
      fact: String(body?.fact || ''),
      pinned: body?.pinned === true,
      sourceSessionId: typeof body?.sourceSessionId === 'string' ? body.sourceSessionId : null,
      syncVector: body?.syncVector === true,
    });
    json(res, 201, { fact });
    return true;
  }

  if (pathname === '/api/profile/extract' && method === 'POST') {
    const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
    const sid = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    if (sid) {
      const result = await extractProfileFromSession(sid, { syncVectors: true });
      json(res, 200, { ok: true, ...result, facts: listProfileFacts() });
      return true;
    }
    const limit = Number(body?.limit || 5) || 5;
    const result = await extractProfileFromRecentSessions(limit);
    json(res, 200, { ok: true, ...result, facts: listProfileFacts() });
    return true;
  }

  const profileMatch = pathname.match(/^\/api\/profile\/([\w-]+)$/);
  if (profileMatch && method === 'PATCH') {
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const updated = await updateProfileFact(profileMatch[1], {
      ...(typeof body?.fact === 'string' ? { fact: body.fact } : {}),
      ...(typeof body?.category === 'string' ? { category: body.category } : {}),
      ...(typeof body?.pinned === 'boolean' ? { pinned: body.pinned } : {}),
      syncVector: body?.syncVector === true,
    });
    if (!updated) {
      json(res, 404, { error: '画像条目不存在' });
      return true;
    }
    json(res, 200, { fact: updated });
    return true;
  }

  if (profileMatch && method === 'DELETE') {
    const ok = deleteProfileFact(profileMatch[1]);
    if (!ok) {
      json(res, 404, { error: '画像条目不存在' });
      return true;
    }
    json(res, 200, { ok: true });
    return true;
  }

  return false;
}
