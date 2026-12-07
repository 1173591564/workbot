import { errorField, errorMessage } from './errors.js';
import {
  getConfig,
  publicConfig,
  setConfig,
} from './config.js';
import {
  UserError,
  MODELS,
} from './deepseek.js';
import { browserPreviewEnabled } from './hermes.js';
import { SurfaceError } from './surfaces.js';
import {
  json,
  readJsonBody,
  serveStatic,
} from './http-util.js';
import type { Req, Res } from './http-util.js';
import { handleFiles } from './http-files.js';
import { handleSessions } from './http-sessions.js';
import { handleSurfaces } from './http-surfaces.js';
import { handleUsage } from './http-usage.js';
import { handleSearch } from './http-search.js';
import { scheduleVectorBackfill } from './search-index.js';
import { handleChat } from './http-chat.js';
import { buildInfo } from './build-info.js';
import crypto from 'node:crypto';

export async function handleRequest(req: Req, res: Res, { authToken }: { authToken: string | null }) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;
  const method = req.method || 'GET';
  // 每个请求给一个短编号：用户截图里能看到，日志里能 grep 到——「出错了」才有下一步。
  // 6 位十六进制足够区分「同一分钟内的几条请求」，也短到能念出来。
  const reqId = crypto.randomBytes(3).toString('hex');
  res.setHeader('X-Request-Id', reqId);

  try {
    /* ---------- 鉴权：所有 /api/* 一律校验 ---------- */
    if (pathname.startsWith('/api/')) {
      const h = req.headers.authorization || '';
      if (h !== 'Bearer ' + authToken) {
        return json(res, 401, { error: '需要访问令牌' });
      }
    }

    /* ---------- 配置 ---------- */
    if (pathname === '/api/config' && method === 'GET') {
      return json(res, 200, { ...publicConfig(), models: MODELS, browserPreview: browserPreviewEnabled() });
    }

    if (pathname === '/api/config' && method === 'POST') {
      const patch = await readJsonBody(req);
      const next = setConfig(patch);
      if (next.embeddingBaseUrl && next.embeddingModel) scheduleVectorBackfill(150);
      return json(res, 200, { ...next, models: MODELS, browserPreview: browserPreviewEnabled() });
    }

    if (pathname === '/api/test-key' && method === 'POST') {
      const cfg = getConfig();
      if (!cfg.apiKey) throw new UserError('还没填 API Key');
      const r = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
      }).catch((e) => {
        throw new UserError(`连接失败：${e.message}`, 502);
      });
      if (r.status === 401) throw new UserError('Key 无效（401）', 401);
      if (!r.ok) throw new UserError(`DeepSeek 返回 ${r.status}`, 400);
      return json(res, 200, { ok: true });
    }

    if (await handleFiles(req, res, { pathname, method })) return;
    if (await handleSessions(req, res, { pathname, method })) return;
    if (await handleSurfaces(req, res, { pathname, method })) return;
    if (await handleUsage(req, res, { pathname, method })) return;
    if (await handleSearch(req, res, { pathname, method })) return;
    if (await handleChat(req, res, { pathname, method })) return;

    if (pathname === '/api/health') {
      const cfg = getConfig();
      const info = buildInfo();
      return json(res, 200, {
        ok: true,
        hasKey: !!cfg.apiKey,
        webSearch: cfg.webSearch,
        node: process.version,
        // 版本三元组：部署后用 curl 一眼看出线上是不是刚发的那版
        version: info.version,
        commit: info.commit,
        builtAt: info.builtAt,
      });
    }

    /* ---------- 静态文件 ---------- */
    if (method === 'GET' || method === 'HEAD') {
      return serveStatic(req, res, pathname);
    }

    res.writeHead(405).end('Method Not Allowed');
  } catch (err) {
    if (res.headersSent) {
      // SSE 已经开始，只能补一个错误事件再收尾
      console.warn(`[req ${reqId}] ${method} ${pathname} → 流中断：${errorMessage(err)}`);
      try {
        res.write(`data: ${JSON.stringify({ type: 'error', message: errorMessage(err), requestId: reqId })}\n\n`);
        res.write('data: {"type":"end"}\n\n');
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    // 已知错误 = 我们自己抛的、文案是给用户看的；其余一律 500 并带栈进日志
    const known = err instanceof UserError || err instanceof SurfaceError
      || errorField<boolean>(err, 'isUserError') === true;
    const status = known
      ? (err instanceof UserError || err instanceof SurfaceError ? err.status : errorField<number>(err, 'status')) || 400
      : 500;
    // 已知错误只记一行（不带栈，日志可读）；未知错误要栈，否则只能靠猜
    const line = `[req ${reqId}] ${method} ${pathname} → ${status} ${errorMessage(err)}`;
    if (known) console.warn(line);
    else console.error(line, err);
    const body: { error: string; requestId: string; stale?: unknown; snapshot?: unknown } = {
      error: errorMessage(err, '服务器内部错误'),
      requestId: reqId,
    };
    // 工作台冲突/归档时把最新快照一并带回，前端不用再发一次请求
    const stale = errorField<unknown>(err, 'stale');
    const snapshot = errorField<unknown>(err, 'snapshot');
    if (stale) body.stale = stale;
    if (snapshot) body.snapshot = snapshot;
    json(res, status, body);
  }
}
