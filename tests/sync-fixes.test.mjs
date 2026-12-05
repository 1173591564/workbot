import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { gate, sseEvents, startChatbot, startFakeHermes, streamText, waitFor } from './helpers.mjs';

test('turn-lock: >20 files fails with 400 JSON and does not leak lock; DELETE returns 409 during fast turn', { timeout: 20_000 }, async (t) => {
  const held = gate();
  let upstreamHits = 0;
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    upstreamHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '开始' }, finish_reason: null }] })}\n\n`);
    await held.opened;
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '结束' }, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });

  const hermes = await startFakeHermes(t, () => {});
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstream.address().port}` },
  });

  // 1. 先建一个会话
  const created = await fetch(`${bot.base}/api/sessions`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({}),
  }).then((r) => r.json());
  const sessionId = created.session.id;

  // 2. 传 21 个附件必须在写 SSE 头与占锁之前直接回 400 JSON
  const tooMany = await bot.chat({
    sessionId,
    message: '太多附件',
    files: Array.from({ length: 21 }, (_, i) => ({ name: `f${i}.txt`, fileId: `id-${i}` })),
  });
  assert.equal(tooMany.status, 400);
  const errBody = await tooMany.json();
  assert.match(errBody.error, /最多带 20 个附件/);

  // 3. 锁没有泄漏：紧接着发正常快速消息应能正常进入上游
  const fastReq = bot.chat({ sessionId, message: '正常发问' });
  await waitFor(() => upstreamHits === 1, { what: 'fast turn to reach upstream' });

  // 4. 快速通道运行中 DELETE 会话必须 409
  const delDuring = await fetch(`${bot.base}/api/sessions/${sessionId}`, {
    method: 'DELETE',
    headers: bot.headers,
  });
  assert.equal(delDuring.status, 409);

  held.release();
  await sseEvents(await fastReq);

  // 5. 结束后 DELETE 正常成功
  const delAfter = await fetch(`${bot.base}/api/sessions/${sessionId}`, {
    method: 'DELETE',
    headers: bot.headers,
  });
  assert.equal(delAfter.status, 200);
});

test('rewind tombstone floor: rejects stale hermesGen and prevents backup re-import thread collision', { timeout: 20_000 }, async (t) => {
  const surfaceReply = `好的。\n\n\`\`\`surface\n${JSON.stringify({
    title: '代际工作台',
    components: [
      { id: 'root', type: 'Column', children: ['h', 'b'] },
      { id: 'h', type: 'Heading', text: '测试' },
      { id: 'b', type: 'Button', label: '执行', action: 'run_step', context: {} },
    ],
    data: {},
  })}\n\`\`\`\n`;

  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0 ? surfaceReply : '收到。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });

  const first = await sseEvents(await bot.chat({ message: '第一问', deep: true }));
  const sessionId = first.find((e) => e.type === 'session').sessionId;
  const userNodeId = first.find((e) => e.type === 'user').id;
  const surfaceId = first.find((e) => e.type === 'end').surfaceId;

  const detail0 = await bot.session(sessionId);
  assert.equal(detail0.session.hermesGen, 0);

  const backupGen0 = await bot.exportAll();

  const rewound = await bot.rewind(sessionId, userNodeId);
  assert.equal(rewound.status, 200);
  const rewindBody = await rewound.json();
  assert.equal(rewindBody.hermesGen, 1);

  const staleChat = await bot.chat({ sessionId, message: '旧客户端发问', deep: true, hermesGen: 0 });
  assert.equal(staleChat.status, 409);
  const staleRewind = await fetch(`${bot.base}/api/sessions/${sessionId}/rewind`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ nodeId: userNodeId, hermesGen: 0 }),
  });
  assert.equal(staleRewind.status, 409);

  const nextChat = await sseEvents(await bot.chat({ sessionId, message: '新线发问', deep: true, hermesGen: 1 }));
  assert.ok(nextChat.find((e) => e.type === 'end').assistantId);

  const del = await fetch(`${bot.base}/api/sessions/${sessionId}`, { method: 'DELETE', headers: bot.headers });
  assert.equal(del.status, 200);
  const reimport = await bot.importAll(backupGen0);
  assert.equal(reimport.imported, 1);

  const restored = await bot.session(sessionId);
  assert.ok(restored.session.hermesGen >= 2, `re-imported session must advance past sealed gen, got ${restored.session.hermesGen}`);
  assert.equal(restored.session.hermesId, `cb-${sessionId}-r${restored.session.hermesGen}`);
  const oldAction = await bot.action(surfaceId, {
    eventId: 'evt-old-gen-1',
    baseRevision: 1,
    action: 'run_step',
    sourceComponentId: 'b',
    context: {},
  });
  assert.equal(oldAction.status, 409);
});
