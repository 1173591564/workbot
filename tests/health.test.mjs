/**
 * /api/health 的版本三元组 —— 部署自检与三方对版全靠它。
 *
 * 之前 health 只有 {ok, hasKey, webSearch, node}：部署完 curl 一眼看不出线上是新版还是旧版，
 * 用户报问题也问不清「连的是哪次部署」。这里锁住 version / commit / builtAt 的存在与形状，
 * 防止以后重构时被顺手删掉。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startChatbot } from './helpers.mjs';

test('health: 版本三元组齐全且形状正确', { timeout: 20_000 }, async (t) => {
  const bot = await startChatbot(t, { hermesUrl: 'http://127.0.0.1:9' });
  const res = await fetch(`${bot.base}/api/health`, { headers: bot.headers });
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.ok, true);
  assert.ok(body.version === null || /^\d+\.\d+\.\d+/.test(body.version), `version 形状：${body.version}`);
  assert.equal(body.version, '0.1.0', 'version 取自 package.json（测试助手会把它拷进临时目录）');
  assert.ok(body.commit === null || /^[0-9a-f]{7,12}$/.test(body.commit), `commit 形状：${body.commit}`);
  assert.ok(
    body.builtAt === null || !Number.isNaN(Date.parse(body.builtAt)),
    `builtAt 必须是可解析时间：${body.builtAt}`,
  );
  assert.match(body.node, /^v\d+/, 'node 版本仍在（老字段不能删）');
});
