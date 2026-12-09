import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gate, sseEvents, startChatbot, startFakeHermes, streamText, waitFor } from './helpers.mjs';

/* 文件引擎兜底路径的端到端：ORM_ENGINE=file 强制落 data/workbot.db.json。
   生产 Node 22+ 走 sqlite，但兜底引擎必须能独立扛起完整生命周期——
   它是旧 Node 部署和 sqlite  experimental 变动时的唯一退路。 */
const RESUME = {
  title: '简历编辑',
  components: [
    { id: 'root', type: 'Column', children: ['h', 'p1', 'p2', 'b1'] },
    { id: 'h', type: 'Heading', text: '简历' },
    { id: 'p1', type: 'TextArea', label: '段落 1', bind: '/resume/p1' },
    { id: 'p2', type: 'TextArea', label: '段落 2', bind: '/resume/p2' },
    { id: 'b1', type: 'Button', label: '重写所选', action: 'rewrite_selected', context: { paragraph: { path: '/resume/p1' } }, variant: 'primary' },
  ],
  data: { resume: { p1: '第一段原文', p2: '第二段原文' } },
};
const reply = (payload) => `好的。\n\n\`\`\`surface\n${JSON.stringify(payload)}\n\`\`\`\n`;
const patch = (data) => `\`\`\`surface\n${JSON.stringify({ patch: { data } })}\n\`\`\`\n`;
const OPEN = reply(RESUME);
const actionBody = (over = {}) => ({
  eventId: 'evt-file-eng-1', baseRevision: 1, action: 'rewrite_selected',
  sourceComponentId: 'b1', context: { paragraph: '第一段原文' }, ...over,
});

const readDbJson = (home) => JSON.parse(readFileSync(join(home, 'data', 'workbot.db.json'), 'utf8'));

test('file engine e2e: full lifecycle persists rows and recovers from a crash', { timeout: 30_000 }, async (t) => {
  const held = gate();
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    if (i === 2) await held.opened;   // 第三个请求(手动重试前那次)不需要闸门——闸门是给崩溃那次
    streamText(res, i === 0 ? OPEN : patch({ '/resume/p1': `第${i}次重写` }));
  });
  // 关键差异：强制文件引擎
  const bot = await startChatbot(t, { hermesUrl: hermes.url, env: { ORM_ENGINE: 'file' } });

  // 1. 开工台 → 写穿透落到 db.json
  const events = await sseEvents(await bot.chat({ message: '帮我改简历', deep: true }));
  const end = events.find((e) => e.type === 'end');
  const sessionId = events.find((e) => e.type === 'session').sessionId;
  const surfaceId = end.surfaceId;
  assert.ok(existsSync(join(bot.home, 'data', 'workbot.db.json')), '文件引擎产物必须存在');
  assert.ok(!existsSync(join(bot.home, 'data', 'workbot.db')), '强制 file 时不许碰 sqlite');

  let db = readDbJson(bot.home);
  const nodeRows = Object.values(db.tables.nodes).filter((n) => n.sessionId === sessionId);
  assert.equal(nodeRows.length, 2, '用户+助手两行必须落盘');
  assert.ok(Object.values(db.tables.surfaces).some((s) => s.id === surfaceId), '工作台行必须落盘');

  // 2. 动作跑通一轮
  const actionEvents = await sseEvents(await bot.action(surfaceId, actionBody()));
  assert.equal(actionEvents.find((e) => e.type === 'action_end')?.state, 'done');
  db = readDbJson(bot.home);
  const sfRow = db.tables.surfaces[surfaceId];
  assert.equal(sfRow.revision, 2, '版本必须穿透落盘');
  const actionRows = Object.values(db.tables.actions).filter((a) => a.surfaceId === surfaceId);
  assert.equal(actionRows.length, 1);
  assert.equal(actionRows[0].state, 'done');

  // 3. 动作执行中途 SIGKILL 崩溃：重启后从文件引擎完整重建，中断动作落为 unverified 且不自动重跑
  const crashed = await bot.action(surfaceId, actionBody({
    eventId: 'evt-file-eng-crash',
    baseRevision: 2,
    context: { paragraph: '第1次重写' },
  }));
  assert.equal(crashed.status, 200);
  await waitFor(() => hermes.requests.length === 3, { what: '第二个动作抵达 hermes' });
  await bot.stop('SIGKILL');
  crashed.text().catch(() => {});
  held.release();

  await bot.start();
  const { surface } = await bot.surface(surfaceId);
  assert.equal(surface.revision, 2);
  assert.equal(surface.data.resume.p1, '第1次重写');
  const crashedRow = surface.actions.find((a) => a.eventId === 'evt-file-eng-crash');
  assert.equal(crashedRow?.state, 'unverified', '文件引擎崩溃恢复后未完成动作必须标为 unverified');
  assert.equal(hermes.requests.length, 3, '崩溃恢复不得自动重跑中断动作');
  const { session } = await bot.session(sessionId);
  assert.equal(session.messages.length >= 3, true, '会话树必须从文件引擎重建');

  await bot.stop();
});
