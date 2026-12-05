import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { paths } from './config.js';
import { UserError } from './deepseek.js';

const PUBLIC_DIR = path.join(paths.ROOT, 'public');

/** 路由层统一的请求/响应形状：node 原生 http，url 一定存在 */
export type Req = IncomingMessage & { url: string };
export type Res = ServerResponse;
/** 路由上下文：pathname/method 之外，各模块可以带自己的字段 */
export interface RouteCtx {
  pathname: string;
  method: string;
  [k: string]: any;
}

export function json(res: Res, status: number, data: unknown): boolean {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
  return true;
}

export async function readJsonBody(req: Req, limit = 2_000_000): Promise<Record<string, any>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      // 这个上限最常被图片撞到：base64 会把原始字节放大约 1.37 倍
      const mb = Math.round(limit / 1024 / 1024);
      throw new UserError(
        `请求体超过 ${mb}MB。多半是图片太大——请换小一点的图，或先用截图/压缩再发。`,
        413
      );
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed: any;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new UserError('请求体不是合法的 JSON', 400);
  }
  // 根值必须是对象——'null'/'[...]'/'42' 都是合法 JSON,
  // 但端点一律按对象访问字段,放过去就是 TypeError 500
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UserError('请求体必须是 JSON 对象', 400);
  }
  return parsed;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

/* ---------------- 静态资源版本号 ----------------
   开发期最容易踩的坑：改了 css/js，浏览器还在用缓存里的旧文件。
   这里在返回 index.html 时，把 /style.css 之类改写成 /style.css?v=<mtime>，
   文件一变 URL 就变，浏览器只能重新拉，无需用户手动清缓存。
   --------------------------------------------------- */

function assetVersion(relPath: string): string {
  try {
    const st = fs.statSync(path.join(PUBLIC_DIR, relPath));
    return Math.floor(st.mtimeMs).toString(36);
  } catch (e) {
    return '0';
  }
}

/**
 * ES 模块图共用的版本号：public/ 下任何一个 .js 变了，入口 /app.js 和它所有相对 import 的
 * URL 都跟着变。只给 app.js 自己的 mtime 不够——surface-renderer.js 改了而 app.js 没改时，
 * 手机 WebView 会拿着缓存里的入口去 import 旧版模块。
 */
function moduleVersion(): string {
  try {
    let max = 0;
    for (const f of fs.readdirSync(PUBLIC_DIR)) {
      if (!f.endsWith('.js')) continue;
      const st = fs.statSync(path.join(PUBLIC_DIR, f));
      if (st.mtimeMs > max) max = st.mtimeMs;
    }
    return Math.floor(max).toString(36);
  } catch (e) {
    return '0';
  }
}

/** 把 `from './x.js'` / `import('./x.js')` 改写成带 `?v=…` 的形式 */
function injectModuleVersions(js: string): string {
  const v = moduleVersion();
  return js.replace(/(\bfrom\s*['"]|\bimport\s*\(\s*['"])(\.\/[\w.-]+\.js)(['"])/g,
    (_m: string, head: string, spec: string, tail: string) => `${head}${spec}?v=${v}${tail}`);
}

function injectVersions(html: string): string {
  return html
    .replace(/(href="\/style\.css)(")/g, '$1?v=' + assetVersion('style.css') + '$2')
    .replace(/(src="\/app\.js)(")/g, '$1?v=' + moduleVersion() + '$2')
    .replace(/(src="\/temml\.js)(")/g, '$1?v=' + assetVersion('temml.js') + '$2')
    .replace(/(href="\/Temml-Local\.css)(")/g, '$1?v=' + assetVersion('Temml-Local.css') + '$2');
}

export function serveStatic(req: Req, res: Res, urlPath: string): void {
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    // 畸形转义（/%ZZ、/a%2）：直接当 404，不要让异常冒到顶层变成 500
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Bad Request');
    return;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  // 防目录穿越：用「目录 + 分隔符」比对，否则 public_evil/ 也能过
  const target = path.normalize(path.join(PUBLIC_DIR, rel));
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    // 开发期不做强缓存：每次都用 ETag 校验，内容没变只回 304，
    // 改了文件立刻生效，避免"改了代码但浏览器还在用旧版"。
    const etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }).end();
      return;
    }
    // HTML 走注入：把资源引用加上版本号，改了文件浏览器必然重新拉
    if (ext === '.html') {
      fs.readFile(target, 'utf8', (e2, html) => {
        if (e2) { res.writeHead(500).end('Internal Error'); return; }
        const body = Buffer.from(injectVersions(html), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': body.length,
        });
        res.end(body);
      });
      return;
    }

    // 带 ?v= 内容版本号的资源：immutable 长缓存——URL 随内容变化，缓存不可能陈旧，
    // 二次启动零网络直接命中；无版本号的资源维持 no-cache 校验兜底
    const versioned = /[?&]v=/.test(req.url || '');
    // 模块脚本：相对 import 也要带版本号，否则改了子模块手机 WebView 还在跑旧的
    if (ext === '.js') {
      fs.readFile(target, 'utf8', (e2, js) => {
        if (e2) { res.writeHead(500).end('Internal Error'); return; }
        const body = Buffer.from(injectModuleVersions(js), 'utf8');
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
          ETag: etag,
          'Content-Length': body.length,
        });
        res.end(body);
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
      ETag: etag,
    });
    fs.createReadStream(target).pipe(res);
  });
}

/* ---------------- 路由 ---------------- */

