/**
 * /api/health 的版本三元组 —— 部署自检与三方对版全靠它。
 *
 * 之前 health 只有 {ok, hasKey, webSearch, node}：部署完 curl 一眼看不出线上是新版还是旧版，
 * 用户报问题也问不清「连的是哪次部署」。这里锁住 version / commit / builtAt 的存在与形状，
 * 防止以后重构时被顺手删掉。
 */
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startChatbot } from './helpers.mjs';

const ROOT = join(import.meta.dirname, '..');

test('health: 版本三元组齐全且形状正确', { timeout: 20_000 }, async (t) => {
  const bot = await startChatbot(t, { hermesUrl: 'http://127.0.0.1:9' });
  const res = await fetch(`${bot.base}/api/health`, { headers: bot.headers });
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.ok, true);
  assert.ok(body.version === null || /^\d+\.\d+\.\d+/.test(body.version), `version 形状：${body.version}`);
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(body.version, pkg.version, 'version 取自 package.json（测试助手会把它拷进临时目录）');
  assert.ok(body.commit === null || /^[0-9a-f]{7,12}$/.test(body.commit), `commit 形状：${body.commit}`);
  assert.ok(
    body.builtAt === null || !Number.isNaN(Date.parse(body.builtAt)),
    `builtAt 必须是可解析时间：${body.builtAt}`,
  );
  assert.match(body.node, /^v\d+/, 'node 版本仍在（老字段不能删）');
});

test('health: 无 package.json version 与 .git 时从 lib/build-meta.json 兜底读取版本三元组', { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'chatbot-meta-test-'));
  for (const file of ['server.js', 'lib', 'public']) {
    await cp(join(ROOT, file), join(dir, file), { recursive: true });
  }
  // 仅保留 ESM 声明，不含 version，模拟无完整 package.json / 无 .git 的容器环境
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(
    join(dir, 'lib', 'build-meta.json'),
    JSON.stringify({ version: '0.9.9', commit: 'abc1234', builtAt: '2026-12-06T00:00:00.000Z' }),
  );

  const bot = await startChatbot(t, {
    home: dir,
    hermesUrl: 'http://127.0.0.1:9',
    env: { GIT_COMMIT: '', SOURCE_COMMIT: '' },
  });
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const res = await fetch(`${bot.base}/api/health`, { headers: bot.headers });
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.ok, true);
  assert.equal(body.version, '0.9.9', '应从 lib/build-meta.json 读到 version');
  assert.equal(body.commit, 'abc1234', '应从 lib/build-meta.json 读到 commit');
  assert.ok(!Number.isNaN(Date.parse(body.builtAt)), `builtAt 应可解析：${body.builtAt}`);
});
