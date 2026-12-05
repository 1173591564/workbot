import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { userContent } from '../lib/sessions.js';
import { extractMissingFileIds, stripMissingFileIds } from '../lib/http-chat.js';
import { UserError } from '../lib/deepseek.js';
import { sseEvents, startChatbot, startFakeHermes } from './helpers.mjs';

test('userContent: user_data 图片直发 file_id；旧版图片保留占位；未知非图片文档不误判', () => {
  const modern = userContent('看看这张图', [
    { name: 'shot.png', fileId: 'file-u1', purpose: 'user_data', isImage: true },
  ]);
  assert.deepEqual(modern, [
    { type: 'file', file_id: 'file-u1' },
    { type: 'text', text: '看看这张图' },
  ]);

  const legacy = userContent('之前那张图呢', [
    { name: 'old.png', fileId: 'file-old', purpose: 'text_recognition', imageDropped: true },
  ]);
  assert.equal(typeof legacy, 'string');
  assert.match(legacy, /之前发过一张图片：old\.png/);

  const unknownDoc = userContent('总结文档', [
    { name: 'notes.rtf', fileId: 'file-doc1', purpose: 'text_recognition' },
  ]);
  assert.deepEqual(unknownDoc, [
    { type: 'file', file_id: 'file-doc1' },
    { type: 'text', text: '总结文档' },
  ]);
});

test('extractMissingFileIds / stripMissingFileIds: 提取 400 失效 file_id 并精准降级', () => {
  const err = new UserError(
    'DeepSeek 返回 400：.messages: the following file_ids do not exist or are not created under your account: file-api-111, file-api-222 (request_id: req-1)',
    400,
  );
  const ids = extractMissingFileIds(err);
  assert.deepEqual([...ids], ['file-api-111', 'file-api-222']);

  assert.equal(extractMissingFileIds(new UserError('bad request', 400)), null);
  assert.equal(extractMissingFileIds(new UserError('file_ids do not exist: file-x', 500)), null);

  const msgs = [
    {
      role: 'user',
      content: [
        { type: 'file', file_id: 'file-api-111' },
        { type: 'file', file_id: 'file-live-999' },
        { type: 'text', text: '第一问' },
      ],
    },
    { role: 'assistant', content: '收到' },
    {
      role: 'user',
      content: [{ type: 'file', file_id: 'file-api-222' }],
    },
  ];
  const cleaned = stripMissingFileIds(msgs, ids);
  assert.deepEqual(cleaned[0].content, [
    { type: 'file', file_id: 'file-live-999' },
    { type: 'text', text: '第一问\n（历史附件已失效，无法读取）' },
  ]);
  assert.equal(cleaned[2].content, '（历史附件已失效，无法读取）');
});

test('HTTP E2E: user_data 图片跨多轮、重新生成延续 file_id，失效 file_id 400 自动降级重试', { timeout: 25_000 }, async (t) => {
  const seenRequests = [];
  let failDeadOnce = true;
  const deadId = 'file-dead-999';

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);

    if (req.url === '/files' && req.method === 'POST') {
      const text = raw.toString('latin1');
      const pidx = text.indexOf('name="purpose"');
      const fidx = text.indexOf('name="file"');
      assert.ok(pidx >= 0 && fidx > pidx, 'purpose 必须排在 file 之前');
      const purpose = /purpose"\r?\n\r?\n([^\r]*)/.exec(text)?.[1];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        id: 'file-api-red-01',
        object: 'file',
        bytes: raw.length,
        filename: 'red.png',
        purpose,
      }));
    }

    if (req.url === '/chat/completions' && req.method === 'POST') {
      const parsed = JSON.parse(raw.toString('utf8'));
      seenRequests.push(parsed.messages);

      // 若请求携带了故意构造的失效 file_id，首调按官方格式回 400
      const hasDead = parsed.messages.some(
        (m) => Array.isArray(m.content) && m.content.some((p) => p.file_id === deadId),
      );
      if (hasDead && failDeadOnce) {
        failDeadOnce = false;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: {
            message: `.messages: the following file_ids do not exist or are not created under your account: ${deadId} (request_id: r1)`,
            type: 'invalid_request_error',
          },
        }));
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '这是红色。' }, finish_reason: 'stop' }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }

    res.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });

  const hermes = await startFakeHermes(t, () => {});
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstream.address().port}` },
  });

  // 1. 上传图片（purpose=user_data）
  const up = await fetch(`${bot.base}/api/files`, {
    method: 'POST',
    headers: {
      ...bot.headers,
      'X-Filename': 'red.png',
      'X-Purpose': 'user_data',
      'Content-Type': 'application/octet-stream',
    },
    body: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  }).then((r) => r.json());
  assert.equal(up.purpose, 'user_data');
  assert.equal(up.fileId, 'file-api-red-01');

  // 2. 首轮发图片：上游应拿到 { type: 'file', file_id } 且无 base64 image_url
  const t1 = await sseEvents(await bot.chat({
    message: '记住这张图',
    files: [{ name: 'red.png', fileId: up.fileId, purpose: 'user_data', isImage: true }],
  }));
  const sessionId = t1.find((e) => e.type === 'session').sessionId;
  const user1Id = t1.find((e) => e.type === 'user').id;
  assert.deepEqual(seenRequests[0].at(-1).content, [
    { type: 'file', file_id: 'file-api-red-01' },
    { type: 'text', text: '记住这张图' },
  ]);

  // 3. 第二轮纯文字追问：历史第一问必须仍带 { type: 'file', file_id }
  await sseEvents(await bot.chat({ sessionId, message: '刚才图是什么颜色' }));
  const histUser1 = seenRequests[1].find((m) => m.role === 'user');
  assert.deepEqual(histUser1.content, [
    { type: 'file', file_id: 'file-api-red-01' },
    { type: 'text', text: '记住这张图' },
  ]);

  // 4. 对第一问点击「重新生成」：也必须继续带着 { type: 'file', file_id }
  await sseEvents(await bot.chat({ sessionId, regenFrom: user1Id, message: '记住这张图' }));
  assert.deepEqual(seenRequests[2].at(-1).content, [
    { type: 'file', file_id: 'file-api-red-01' },
    { type: 'text', text: '记住这张图' },
  ]);

  // 5. 携带失效 file_id 提问：自动发 notice 并剥离后二次重试成功
  const deadEvts = await sseEvents(await bot.chat({
    message: '用失效文件',
    files: [{ name: 'expired.png', fileId: deadId, purpose: 'user_data', isImage: true }],
  }));
  assert.ok(deadEvts.some((e) => e.type === 'notice' && /失效/.test(e.text)), '应提示用户历史附件已失效');
  assert.ok(deadEvts.some((e) => e.type === 'end' && e.assistantId), '重试后应正常落库并结束');
});
