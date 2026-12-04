/**
 * 部署自检脚本（scripts/selfcheck.mjs）。
 *
 * 它存在的意义是「出问题时先看这个，而不是先重启」。所以测试要钉住的是判断本身：
 * 缺 key 必须拦（✗），端口被占但里面蹲着一个能用的实例不能拦（✓），
 * 令牌对不上必须拦——「跑起来」和「能用」是两件事。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TOKEN, startChatbot, startFakeHermes, streamText } from './helpers.mjs';

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'selfcheck.mjs');

/** 干净的临时部署目录：只有 .env + data/，不导入仓库代码 */
async function makeRoot(t, env) {
  const dir = await mkdtemp(join(tmpdir(), 'selfcheck-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (env) {
    await writeFile(
      join(dir, '.env'),
      Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n',
    );
  }
  return dir;
}

/** 跑自检（--json），返回 { code, report, text } */
function runSelfcheck(args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      // 只带最必要的环境：继承 process.env 会把测试机上的 key 漏进来，结论就假了
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.once('error', reject);
    child.once('exit', (code) => {
      let report = null;
      try { report = JSON.parse(out); } catch { report = null; }
      resolve({ code, report, out, err });
    });
  });
}

const GOOD_ENV = {
  AUTH_TOKEN: 'a-very-long-and-random-token-value',
  DEEPSEEK_API_KEY: 'sk-test',
  HERMES_API_KEY: 'hk-test',
  HERMES_URL: 'http://127.0.0.1:9999',
};

async function freePort() {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

test('配置齐全：自检通过、退出码 0', { timeout: 30_000 }, async (t) => {
  const root = await makeRoot(t, GOOD_ENV);
  const port = await freePort();
  const { code, report } = await runSelfcheck(['--root', root, '--port', String(port), '--json']);
  assert.ok(report, '必须吐得出 JSON');
  assert.equal(code, 0, `不该有问题：${JSON.stringify(report.blocks)}`);
  assert.equal(report.ok, true);
  const titles = report.all.map((r) => r.title).join(' | ');
  assert.match(titles, /端口 \d+ 可用/);
  assert.match(titles, /data 目录可写/);
});

test('缺 key / 令牌太短 / 深度通道半配：都说得清楚', { timeout: 30_000 }, async (t) => {
  const root = await makeRoot(t, { AUTH_TOKEN: 'short', HERMES_API_KEY: 'hk-only' });
  const port = await freePort();
  const { code, report } = await runSelfcheck(['--root', root, '--port', String(port), '--json']);
  assert.equal(code, 1);
  const blocks = report.blocks.map((b) => b.title).join(' | ');
  const warns = report.warns.map((w) => w.title).join(' | ');
  assert.match(blocks, /没有 DeepSeek API key/);
  assert.match(blocks, /HERMES_API_KEY 却没有 HERMES_URL/, '半配要按「起不来」算，不是提醒');
  assert.match(warns, /AUTH_TOKEN 偏短/);
});

test('端口被别的程序占着：拦下来，并指出怎么查占用者', { timeout: 30_000 }, async (t) => {
  const root = await makeRoot(t, GOOD_ENV);
  const blocker = net.createServer();
  blocker.listen(0, '0.0.0.0');
  await once(blocker, 'listening');
  t.after(() => blocker.close());
  const { port } = blocker.address();

  const { code, report } = await runSelfcheck(['--root', root, '--port', String(port), '--json']);
  assert.equal(code, 1);
  const block = report.blocks.find((b) => /被别的程序占着/.test(b.title));
  assert.ok(block, `应该报端口占用：${JSON.stringify(report.blocks)}`);
  assert.match(block.hint || '', /lsof/, '要告诉用户怎么查');
});

test('已经在跑：用同一个令牌验一次鉴权，令牌对不上就拦', { timeout: 60_000 }, async (t) => {
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const root = await makeRoot(t, { ...GOOD_ENV, AUTH_TOKEN: TOKEN });
  const port = Number(new URL(bot.base).port);

  const good = await runSelfcheck(['--root', root, '--port', String(port), '--json']);
  const titles = good.report.all.map((r) => r.title).join(' | ');
  assert.match(titles, /已在运行/, '端口被占但里面是能用的实例，不该算问题');
  assert.match(titles, /鉴权通过/);
  assert.equal(good.code, 0, `能用的实例不该被拦：${JSON.stringify(good.report.blocks)}`);

  // 换一个令牌：服务是活的，但这个令牌进不去
  const wrongRoot = await makeRoot(t, { ...GOOD_ENV, AUTH_TOKEN: 'a-wrong-token-but-long-enough' });
  const wrong = await runSelfcheck(['--root', wrongRoot, '--port', String(port), '--json']);
  assert.equal(wrong.code, 1);
  assert.match(wrong.report.blocks.map((b) => b.title).join(' | '), /令牌进不去|鉴权失败/);
});

test('人读的输出能一眼看懂', { timeout: 30_000 }, async (t) => {
  const root = await makeRoot(t, GOOD_ENV);
  const port = await freePort();
  const { out } = await runSelfcheck(['--root', root, '--port', String(port)]);
  assert.match(out, /部署自检 · /);
  assert.match(out, /✓/);
  assert.match(out, /自检通过/);
});
