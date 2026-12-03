import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { chatDeep } from '../lib/hermes.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7w0AAAAASUVORK5CYII=';
const PNG_URL = `data:image/png;base64,${PNG}`;

test('Hermes screenshot preview uses the final media result without persisting it as text', async (t) => {
  let upstreamContent;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ body, headers: req.headers, url: req.url });
    if (body.stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('data: {"choices":[{"delta":{"content":"ordinary stream"}}]}\n\ndata: [DONE]\n\n');
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: upstreamContent }, finish_reason: 'stop' }] }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = { HERMES_URL: `http://127.0.0.1:${server.address().port}`, HERMES_API_KEY: 'fake-key' };
  const oldEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    server.close();
    server.closeAllConnections();
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const hermesSessionId = 'cb-snapshot-test';
  const text = 'Inspect the current tab.';
  const events = [];
  const emit = (event) => events.push(event);

  upstreamContent = `Captured.\n\n![image](${PNG_URL})`;
  const result = await chatDeep({ text, hermesSessionId, emit, browserPreview: true });
  assert.equal(result.content, 'Captured.');
  assert.deepEqual(events, [
    { type: 'content', text: 'Captured.' },
    { type: 'browser_preview', image: PNG_URL },
  ]);
  assert.equal(requests[0].headers['x-hermes-session-id'], hermesSessionId);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].body.stream, false);
  assert.match(requests[0].body.messages[0].content, /workspace\/cb-snapshot-test\/preview-[\w-]+\.png/);

  events.length = 0;
  upstreamContent = 'Failed.\nMEDIA:/private/missing.png\n![image](data:image/png;base64,PHN2Zy8+)';
  const missing = await chatDeep({ text, hermesSessionId, emit, browserPreview: true });
  assert.equal(missing.content, 'Failed.');
  assert.deepEqual(events.at(-1), { type: 'browser_preview', image: null });

  events.length = 0;
  const oversized = Buffer.from(PNG, 'base64');
  oversized.writeUInt32BE(1001, 16);
  upstreamContent = `![image](data:image/png;base64,${oversized.toString('base64')})`;
  await chatDeep({ text, hermesSessionId, emit, browserPreview: true });
  assert.deepEqual(events.at(-1), { type: 'browser_preview', image: null });

  events.length = 0;
  const normal = await chatDeep({ text, hermesSessionId, emit });
  assert.equal(normal.content, 'ordinary stream');
  assert.equal(requests.at(-1).body.stream, true);
  assert.equal(requests.at(-1).body.messages[0].content, text);
  assert.equal(events.some((event) => event.type === 'browser_preview'), false);
});
