import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('a completed deep form can be submitted only against its current assistant turn', { timeout: 15_000 }, async (t) => {
  const requests = [];
  const html = '<label>City <input name="city"></label>';
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ session: req.headers['x-hermes-session-id'], body: JSON.parse(Buffer.concat(chunks)) });
    const content = requests.length === 1 ? `Review the draft.\n\n\`\`\`html-form\n${html}\n\`\`\`\n\nThen continue.` : 'Draft updated.';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const piece of [content.slice(0, 31), content.slice(31)]) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });

  const home = await mkdtemp(join(tmpdir(), 'chatbot-form-test-'));
  for (const file of ['server.js', 'lib', 'public/artifact-contract.js', 'public/surface-contract.js']) {
    await cp(join(import.meta.dirname, '..', file), join(home, file), { recursive: true });
  }
  const child = spawn(process.execPath, ['server.js'], {
    cwd: home,
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0', AUTH_TOKEN: 'form-test',
      DEEPSEEK_API_KEY: 'fake-key', HERMES_API_KEY: 'fake-key',
      HERMES_URL: `http://127.0.0.1:${upstream.address().port}`,
    },
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = /http:\/\/localhost:(\d+)/.exec(output);
      if (match) resolve(`http://127.0.0.1:${match[1]}`);
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`Chatbot failed to start: ${output}`)));
  });
  const headers = { Authorization: 'Bearer form-test', 'Content-Type': 'application/json' };
  const chat = (body) => fetch(`${base}/api/chat`, { method: 'POST', headers, body: JSON.stringify(body) });
  const events = async (res) => {
    assert.equal(res.status, 200);
    return (await res.text()).split('\n')
      .filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  };

  const first = await events(await chat({ message: 'Prepare a draft.', deep: true }));
  const { sessionId } = first.find((event) => event.type === 'session');
  const { assistantId, artifactHtml, content } = first.find((event) => event.type === 'end');
  assert.equal(artifactHtml, html);
  assert.equal(content, 'Review the draft.\n\nThen continue.');
  const { session } = await fetch(`${base}/api/sessions/${sessionId}`, { headers }).then((res) => res.json());
  assert.equal(session.messages.at(-1).artifactHtml, html);
  assert.equal(session.messages.at(-1).content, content);

  const submit = { deep: true, sessionId, artifactResponse: { assistantId, fields: [['city', 'Chengdu']] } };
  assert.equal((await chat({ ...submit, artifactResponse: { assistantId, fields: [['city', { bad: true }]] } })).status, 400);
  assert.equal((await chat({ ...submit, sessionId: 'different-session' })).status, 409);
  assert.equal(requests.length, 1);
  await events(await chat(submit));
  assert.equal(requests[1].session, requests[0].session);
  assert.match(requests[1].body.messages[0].content, /\[\["city","Chengdu"\]\]/);
  assert.equal((await chat(submit)).status, 409);
  assert.equal(requests.length, 2);
});
