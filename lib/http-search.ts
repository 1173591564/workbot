/**
 * Search & Memory v2 HTTP endpoints (CONTRACT-V2 §2.4):
 *   - `/api/search`, `/api/search/status`, `/api/search/reindex`, `/api/test-embedding`, `/api/test-rerank`
 *   - `/api/memory/search`                -> `memory_search`
 *   - `/api/memory/timeline`              -> `memory_timeline`
 *   - `/api/memory/blocks/:blockId`       -> `memory_read_block`
 *   - `/api/memory/attachments/search`    -> `memory_search_attachments`
 *   - `/api/memory/attachments/:id`       -> `memory_read_attachment`
 *   - `/api/memory/extract`               -> manual trigger for async structural extractor
 */
import { json, readJsonBody } from './http-util.js';
import type { Req, Res, RouteCtx } from './http-util.js';
import { testEmbeddingConnection } from './embeddings.js';
import { testRerankConnection } from './reranker.js';
import { sameOriginUrl } from './config.js';
import { backfillSearchIndex, getSearchIndexStatus, runVectorBackfillPass } from './search-index.js';
import { hybridSearchChunks } from './search.js';
import {
  listTimelineBlocks,
  readBlockAttachment,
  readBlockFull,
  searchBlockAttachments,
} from './block-store.js';
import { recallForTurn } from './recall.js';
import { runStructExtractionQueue } from './struct-extractor.js';
import { recordFeedback } from './feedback.js';
import { getLearnerStatus, resetMemoryLearner, trainMemoryLearner } from './neural-ranker.js';
import { formatDateYmd } from './tokenizer.js';
import type { ReadBlockPart } from './memory-engine/types.js';

export async function handleSearch(req: Req, res: Res, { pathname, method }: RouteCtx): Promise<boolean> {
  if (pathname === '/api/search' && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
    const limit = Number(url.searchParams.get('limit') || 10) || 10;
    const excludeSessionId = (url.searchParams.get('excludeSessionId') || '').trim() || null;
    const dateFrom = (url.searchParams.get('dateFrom') || '').trim() || null;
    const dateTo = (url.searchParams.get('dateTo') || '').trim() || null;
    const sortByRaw = (url.searchParams.get('sortBy') || '').trim();
    const sortBy = sortByRaw === 'time_asc' || sortByRaw === 'time_desc' ? sortByRaw : 'relevance';
    const result = await hybridSearchChunks(q, { limit, excludeSessionId, dateFrom, dateTo, sortBy });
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
    const override: { baseUrl?: string; apiKey?: string; model?: string; dimension?: number } = {};
    if (typeof body?.embeddingBaseUrl === 'string' && body.embeddingBaseUrl.trim()) {
      override.baseUrl = body.embeddingBaseUrl.trim();
    }
    if (typeof body?.embeddingApiKey === 'string' && body.embeddingApiKey.trim()) {
      override.apiKey = body.embeddingApiKey.trim();
    }
    if (typeof body?.embeddingModel === 'string' && body.embeddingModel.trim()) {
      override.model = body.embeddingModel.trim();
    }
    if (typeof body?.embeddingDimension === 'number' && Number.isFinite(body.embeddingDimension) && body.embeddingDimension > 0) {
      override.dimension = Math.floor(body.embeddingDimension);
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
      typeof body?.embeddingApiKey === 'string'
      && body.embeddingApiKey.trim()
      && typeof body?.embeddingBaseUrl === 'string'
      && override.baseUrl
      && sameOriginUrl(override.baseUrl, body.embeddingBaseUrl.trim())
    ) {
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

  /* ---------- 5 Unified Read-Only Memory Endpoints (for Hermes Plugin & Clients) ---------- */

  if (pathname === '/api/memory/search' && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
    if (!q) {
      json(res, 400, { ok: false, error: '缺少搜索关键词 q' });
      return true;
    }
    const entity = (url.searchParams.get('entity') || '').trim() || null;
    const dateFrom = (url.searchParams.get('dateFrom') || '').trim() || null;
    const dateTo = (url.searchParams.get('dateTo') || '').trim() || null;
    const includeSuperseded = url.searchParams.get('includeSuperseded') === '1' || url.searchParams.get('includeSuperseded') === 'true';
    const limit = Math.max(1, Math.min(15, Number(url.searchParams.get('limit') || 8) || 8));
    const excludeSessionId = (url.searchParams.get('excludeSessionId') || '').trim() || null;

    const rec = await recallForTurn({
      query: q,
      explicitEntity: entity,
      dateFrom,
      dateTo,
      includeSuperseded,
      maxBlocks: limit,
      excludeSessionId,
    });
    json(res, 200, {
      ok: true,
      query: q,
      payload: rec.payload || { fetch: { truncatedBlock: 'memory_read_block(blockId)', attachment: 'memory_read_attachment(attachmentId)' }, blocks: [] },
      items: rec.items,
      debugHits: rec.debugHits,
    });
    return true;
  }

  if (pathname === '/api/memory/timeline' && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const dateFrom = (url.searchParams.get('dateFrom') || '').trim() || null;
    const dateTo = (url.searchParams.get('dateTo') || '').trim() || null;
    const sessionId = (url.searchParams.get('sessionId') || '').trim() || null;
    const entity = (url.searchParams.get('entity') || '').trim() || null;
    const includeSuperseded = url.searchParams.get('includeSuperseded') !== '0' && url.searchParams.get('includeSuperseded') !== 'false';
    const order = url.searchParams.get('order') === 'desc' ? 'desc' : 'asc';
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit') || 20) || 20));
    const excludeSessionId = (url.searchParams.get('excludeSessionId') || '').trim() || null;

    const entries = listTimelineBlocks({
      dateFrom,
      dateTo,
      sessionId,
      entity,
      includeSuperseded,
      order,
      limit,
      excludeSessionId,
    });
    json(res, 200, { ok: true, entries });
    return true;
  }

  const blockReadMatch = pathname.match(/^\/api\/memory\/blocks\/([\w-]+)$/);
  if (blockReadMatch && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const offsetRaw = url.searchParams.get('offset');
    const limitRaw = url.searchParams.get('limit');
    const partRaw = (url.searchParams.get('part') || 'all').trim().toLowerCase();
    const part: ReadBlockPart =
      partRaw === 'user' || partRaw === 'assistant' || partRaw === 'reasoning' ? partRaw : 'all';
    const neighborsRaw = (url.searchParams.get('neighbors') || '').trim().toLowerCase();
    const includeNeighbors = neighborsRaw === '1' || neighborsRaw === 'true';
    const match = (url.searchParams.get('match') || '').trim().slice(0, 160) || undefined;
    const excludeSessionId = (url.searchParams.get('excludeSessionId') || '').trim() || null;

    const result = readBlockFull(blockReadMatch[1], {
      part,
      offset: offsetRaw !== null && offsetRaw !== '' ? Number(offsetRaw) : undefined,
      limit: limitRaw !== null && limitRaw !== '' ? Number(limitRaw) : undefined,
      match,
      includeNeighbors,
      excludeSessionId,
    });
    if (!result) {
      json(res, 404, { error: '历史问答 Block 不存在' });
      return true;
    }
    json(res, 200, { ok: true, ...result });
    return true;
  }

  if (pathname === '/api/memory/attachments/search' && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const q = (url.searchParams.get('q') || '').trim().slice(0, 160);
    if (!q) {
      json(res, 400, { error: '缺少搜索关键词 q' });
      return true;
    }
    const kind = (url.searchParams.get('kind') || '').trim() || null;
    const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit') || 8) || 8));
    const excludeSessionId = (url.searchParams.get('excludeSessionId') || '').trim() || null;

    const hits = searchBlockAttachments(q, { kind, limit, excludeSessionId });
    json(res, 200, { ok: true, query: q, hits });
    return true;
  }

  const attReadMatch = pathname.match(/^\/api\/memory\/attachments\/([\w-]+)$/);
  if (attReadMatch && method === 'GET') {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const offsetRaw = url.searchParams.get('offset');
    const limitRaw = url.searchParams.get('limit');
    const focus = (url.searchParams.get('focus') || '').trim() || undefined;
    const match = (url.searchParams.get('match') || '').trim().slice(0, 160) || undefined;
    const excludeSessionId = (url.searchParams.get('excludeSessionId') || '').trim() || null;

    const resAtt = readBlockAttachment(attReadMatch[1], {
      offset: offsetRaw !== null && offsetRaw !== '' ? Number(offsetRaw) : undefined,
      limit: limitRaw !== null && limitRaw !== '' ? Number(limitRaw) : 8000,
      focus,
      match,
      excludeSessionId,
    });
    if (!resAtt) {
      json(res, 404, { error: '外部附件快照不存在' });
      return true;
    }
    json(res, 200, {
      ok: true,
      attachmentId: resAtt.meta.id,
      sessionId: resAtt.meta.sessionId,
      blockId: resAtt.meta.blockId,
      kind: resAtt.meta.kind,
      title: resAtt.meta.title,
      bytes: resAtt.meta.bytes,
      sourceDate: formatDateYmd(resAtt.meta.createdAt) || '',
      totalChars: resAtt.totalChars,
      shownStart: resAtt.shownStart,
      shownEnd: resAtt.shownEnd,
      hasMore: resAtt.hasMore,
      nextOffset: resAtt.nextOffset,
      ...(resAtt.verifiedFull !== undefined ? { verifiedFull: resAtt.verifiedFull } : {}),
      ...(resAtt.matchQuery !== undefined ? { matchQuery: resAtt.matchQuery } : {}),
      ...(resAtt.totalMatches !== undefined ? { totalMatches: resAtt.totalMatches } : {}),
      text: resAtt.text,
    });
    return true;
  }

  if (pathname === '/api/memory/extract' && method === 'POST') {
    const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
    const sid = typeof body?.sessionId === 'string' ? body.sessionId.trim() : null;
    const limit = Math.max(1, Math.min(50, Number(body?.limit || 10) || 10));
    const result = await runStructExtractionQueue({ sessionId: sid, limit });
    json(res, 200, { ok: true, ...result, status: getSearchIndexStatus() });
    return true;
  }

  /* ---------- v2.1 Continual Learning Feedback & Learner Studio Endpoints ---------- */

  if (pathname === '/api/memory/feedback' && method === 'POST') {
    const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
    const userNodeId = typeof body?.userNodeId === 'string' ? body.userNodeId.trim() : '';
    const blockId = typeof body?.blockId === 'string' ? body.blockId.trim() : '';
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    const rawLabel = Number(body?.label);
    if (!userNodeId || !blockId || (rawLabel !== 1 && rawLabel !== -1 && rawLabel !== 0)) {
      json(res, 400, { ok: false, error: '参数无效：需要 userNodeId、blockId 与 label (1 | -1 | 0)' });
      return true;
    }
    const rawReason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    const reason = rawReason === 'outdated' || rawReason === 'irrelevant' ? rawReason : '';
    const resFb = recordFeedback({
      userNodeId,
      sessionId,
      blockId,
      label: rawLabel as 1 | -1 | 0,
      reason,
      queryText: typeof body?.queryText === 'string' ? body.queryText : undefined,
    });
    json(res, 200, {
      ok: true,
      feedback: {
        userNodeId: resFb.record.userNodeId,
        blockId: resFb.record.blockId,
        label: resFb.record.label,
        reason: resFb.record.reason,
        wasMissed: resFb.record.wasMissed,
      },
      triggerAdded: resFb.triggerAdded,
      blockDeactivated: resFb.blockDeactivated,
      blockReactivated: resFb.blockReactivated,
      learner: getLearnerStatus(),
    });
    return true;
  }

  if (pathname === '/api/memory/learner' && method === 'GET') {
    json(res, 200, { ok: true, ...getLearnerStatus() });
    return true;
  }

  if (pathname === '/api/memory/learner/train' && method === 'POST') {
    const status = trainMemoryLearner({ force: true });
    json(res, 200, { ok: true, ...status });
    return true;
  }

  if (pathname === '/api/memory/learner/reset' && method === 'POST') {
    const status = resetMemoryLearner();
    json(res, 200, { ok: true, ...status });
    return true;
  }

  return false;
}
