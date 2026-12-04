import { getConfig } from './config.js';
import { UserError } from './deepseek.js';
import { json } from './http-util.js';
import type { Req, Res, RouteCtx } from './http-util.js';


export async function handleFiles(req: Req, res: Res, { pathname, method }: RouteCtx) {
  /* ---------- 文件上传：转发到官方 Files API ---------- */
  if (pathname === '/api/files' && method === 'POST') {
    const cfg = getConfig();
    if (!cfg.apiKey) throw new UserError('还没填 API Key', 400);

    // 浏览器发来的是原始字节 + 文件名/purpose 头，这里重新组 multipart。
    // 官方要求 purpose 字段必须排在 file 之前，否则 400。
    // 文件名是 encodeURIComponent 过的，解不开就退回默认名，别让一条脏头把请求打挂
    let filename = 'file';
    try {
      filename = decodeURIComponent(String(req.headers['x-filename'] || 'file')).slice(0, 180) || 'file';
    } catch {
      /* 保留默认 */
    }
    const PURPOSES = ['user_data', 'text_recognition', 'rich_layout_recognition'];
    const wantPurpose = String(req.headers['x-purpose'] || 'text_recognition');
    const purpose = PURPOSES.includes(wantPurpose) ? wantPurpose : 'text_recognition';
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 100 * 1024 * 1024) throw new UserError('文件超过 100 MiB', 413);
      chunks.push(c);
    }
    if (!chunks.length) throw new UserError('空文件', 400);

    const form = new FormData();
    form.append('purpose', purpose);
    form.append('file', new Blob([Buffer.concat(chunks)]), filename);

    const r = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      body: form,
    }).catch((e) => {
      throw new UserError(`上传失败：${e.message}`, 502);
    });

    const text = await r.text();
    let data: { error?: { message?: string }; id?: string; filename?: string; bytes?: number; purpose?: string } = {};
    try {
      data = JSON.parse(text);
    } catch {
      /* 非 JSON */
    }
    if (!r.ok) {
      const msg = data.error?.message || text.slice(0, 300) || `HTTP ${r.status}`;
      throw new UserError(`文件解析失败（${r.status}）：${msg}`, r.status === 413 ? 413 : 400);
    }
    // 上游 200 但形状错误（代理/异常后端）不能当成功——fileId undefined 会让
    // 客户端静默丢掉附件,纯附件消息无声消失
    if (typeof data.id !== 'string' || !data.id) {
      throw new UserError('文件解析服务返回了无效响应（缺文件 id）', 502);
    }
    return json(res, 200, {
      fileId: data.id,
      filename: data.filename || filename,
      bytes: data.bytes || size,
      purpose: data.purpose || purpose,
    });
  }

  return false;
}
