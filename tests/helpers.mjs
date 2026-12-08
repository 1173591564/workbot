/**
 * 测试用的小工具：假 hermes + 真实 server.js 子进程。
 * 深度链路（聊天轮与工作台动作轮）都走同一个假 hermes，
 * 断言直接打在它收到的请求上（提示词、线程 id、调用次数）。
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
export const TOKEN = 'surface-test';

/** 假 hermes：记录每个请求，由 respond(entry, index, res) 决定回什么 */
export async function startFakeHermes(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url?.includes('/api/sessions/') && req.url?.includes('/messages')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'not found' }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const entry = {
      session: req.headers['x-hermes-session-id'],
      body,
      text: body.messages?.[0]?.content ?? '',
    };
    requests.push(entry);
    try {
      await respond(entry, requests.length - 1, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

/** 按真 hermes 的形态把一段文本分两片吐出去 */
export function streamText(res, content) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const mid = Math.ceil(content.length / 2);
  for (const piece of [content.slice(0, mid), content.slice(mid)]) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

/** 手动放行的闸门：hold() 挂起，release() 放行 */
export function gate() {
  let release;
  const opened = new Promise((resolve) => { release = resolve; });
  return { opened, release: () => release() };
}

/**
 * 起一个真实的 server.js（数据落在临时目录）。
 * stop('SIGKILL') 模拟崩溃；start() 用同一份数据重新拉起。
 */
export async function startChatbot(t, { hermesUrl, env = {}, home = null }) {
  const dir = home || (await mkdtemp(join(tmpdir(), 'chatbot-surface-test-')));
  if (!home) {
    // package.json 要带上：/api/health 的 version 取自它（生产也是整仓部署）
    for (const file of ['server.js', 'lib', 'public', 'package.json']) {
      await cp(join(ROOT, file), join(dir, file), { recursive: true });
    }
  }
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
  let child = null;
  let base = null;
  let output = '';

  const start = async () => {
    output = '';   // 重启后端口会变：只认这次启动的输出
    child = spawn(process.execPath, ['server.js'], {
      cwd: dir,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: '0',
        AUTH_TOKEN: TOKEN,
        DEEPSEEK_API_KEY: 'fake-key',
        HERMES_API_KEY: 'fake-key',
        HERMES_URL: hermesUrl,
        // 屏蔽宿主 .env 可能带入的真实 Embedding / Reranker 密钥，防止零配置测试误打真实外部 API
        EMBEDDING_BASE_URL: '',
        EMBEDDING_API_KEY: '',
        EMBEDDING_MODEL: '',
        RERANK_BASE_URL: '',
        RERANK_API_KEY: '',
        RERANK_MODEL: '',
        // 默认关闭后台异步画像提炼与流前 Agentic 子循环，避免无关用例向假模型发出额外请求；专项测试显式开启
        PROFILE_AUTO_EXTRACT: '0',
        AGENTIC_RECALL: '0',
        ...env,
      },
    });
    base = await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        output += chunk;
        const match = /http:\/\/localhost:(\d+)/.exec(output);
        if (match) resolve(`http://127.0.0.1:${match[1]}`);
      });
      child.stderr.on('data', (chunk) => { output += chunk; });
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`Chatbot failed to start: ${output}`)));
    });
  };

  const stop = async (signal = 'SIGTERM') => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill(signal);
    await exited;
  };

  await start();
  t.after(async () => {
    await stop();
    if (!home) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  return {
    home: dir,
    headers,
    get base() { return base; },
    /** 服务进程的 stdout+stderr（诊断相关断言要看日志） */
    get log() { return output; },
    start,
    stop,
    chat: (body) => fetch(`${base}/api/chat`, { method: 'POST', headers, body: JSON.stringify(body) }),
    action: (surfaceId, body) => fetch(`${base}/api/surfaces/${surfaceId}/actions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }),
    surface: (surfaceId) => fetch(`${base}/api/surfaces/${surfaceId}`, { headers }).then((res) => res.json()),
    session: (sessionId) => fetch(`${base}/api/sessions/${sessionId}`, { headers }).then((res) => res.json()),
    exportAll: () => fetch(`${base}/api/export`, { headers }).then((res) => res.json()),
    importAll: (body) => fetch(`${base}/api/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }).then((res) => res.json()),
    rewind: (sessionId, nodeId) => fetch(`${base}/api/sessions/${sessionId}/rewind`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ nodeId }),
    }),
  };
}

/** 解析一整段 SSE 响应体 */
export async function sseEvents(res) {
  const text = await res.text();
  return text.split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)));
}

export async function waitFor(check, { timeout = 5000, interval = 25, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
