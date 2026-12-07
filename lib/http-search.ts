import { json, readJsonBody } from './http-util.js';
import type { Req, Res, RouteCtx } from './http-util.js';
import { testEmbeddingConnection } from './embeddings.js';
import { testRerankConnection } from './reranker.js';
import { sameOriginUrl } from './config.js';
import { backfillSearchIndex, getSearchIndexStatus, runVectorBackfillPass } from './search-index.js';
import { hybridSearchChunks } from './search.js';

export async function handleSearch(req: Req, res: Res, { pathname, method }: RouteCtx): Promise<boolean> {
  if (pathname === '/api/search' && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
    const limit = Number(url.searchParams.get('limit') || 10) || 10;
    const excludeSessionId = (url.searchParams.get('excludeSessionId') || '').trim() || null;
    const result = await hybridSearchChunks(q, { limit, excludeSessionId });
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

  return false;
}
