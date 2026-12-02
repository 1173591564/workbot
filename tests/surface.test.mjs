import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate, sleep, sseEvents, startChatbot, startFakeHermes, streamText, waitFor } from './helpers.mjs';

/* 简历工作台：两个可编辑段落 + 一个「重写所选」按钮（参数指向段落 1）。
   岗位比较类的结构完全不同（Table + Choice），这里故意不写——工作台结构由模型决定，
   服务端没有任何模板。 */
const RESUME = {
  title: '简历编辑',
  components: [
    { id: 'root', type: 'Column', children: ['h', 'p1', 'p2', 'b1'] },
    { id: 'h', type: 'Heading', text: '简历' },
    { id: 'p1', type: 'TextArea', label: '段落 1', bind: '/resume/p1' },
    { id: 'p2', type: 'TextArea', label: '段落 2', bind: '/resume/p2' },
    {
      id: 'b1',
      type: 'Button',
      label: '重写所选',
      action: 'rewrite_selected',
      context: { paragraph: { path: '/resume/p1' } },
      variant: 'primary',
    },
  ],
  data: { resume: { p1: '第一段原文', p2: '第二段原文' } },
};
const reply = (payload) => `好的。\n\n\`\`\`surface\n${JSON.stringify(payload)}\n\`\`\`\n`;
// 真实模型的动作回复多数只有围栏、没有正文——故意不带 prose，
// 让所有动作测试都走「围栏独占」这条曾经崩过的路径
const patch = (data) => `\`\`\`surface\n${JSON.stringify({ patch: { data } })}\n\`\`\`\n`;
const OPEN = reply(RESUME);

const openWorkbench = async (bot) => {
  const events = await sseEvents(await bot.chat({ message: '帮我改简历', deep: true }));
  const end = events.find((event) => event.type === 'end');
  return {
    sessionId: events.find((event) => event.type === 'session').sessionId,
    userNodeId: events.find((event) => event.type === 'user').id,
    assistantId: end.assistantId,
    surfaceId: end.surfaceId,
    snapshot: end.surface,
    events,
  };
};

const actionBody = (over = {}) => ({
  eventId: 'evt-round-1',
  baseRevision: 1,
  action: 'rewrite_selected',
  sourceComponentId: 'b1',
  context: { paragraph: '第一段原文' },
  ...over,
});

test('workbench: open, then two action rounds patch only what the model touched', { timeout: 20_000 }, async (t) => {
  const replies = [
    OPEN,
    patch({ '/resume/p1': '第一段：重写 1' }),
    patch({ '/resume/p1': '第一段：重写 2' }),
    '第二段已经够短了，不用改。',
  ];
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, replies[Math.min(i, replies.length - 1)]));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });

  const { sessionId, assistantId, surfaceId, snapshot, events } = await openWorkbench(bot);
  assert.equal(surfaceId, 'sf-' + surfaceId.slice(3));
  assert.equal(snapshot.revision, 1);
  assert.equal(snapshot.anchorNodeId, assistantId);
  assert.deepEqual(snapshot.data, RESUME.data);
  assert.equal(events.find((event) => event.type === 'end').content, '好的。');
  // 首轮提示词带的是「可以开工作台」的完整协议；补丁规则留给动作轮
  assert.match(hermes.requests[0].text, /"type":"TextArea"/);
  assert.doesNotMatch(hermes.requests[0].text, /只写要改的路径/);

  // 第一轮：用户改了段落 2 但没提交（草稿随动作带上，服务端不落草稿）
  const round1 = await sseEvents(await bot.action(surfaceId, actionBody({
    drafts: [{ path: '/resume/p2', value: '第二段：我的草稿', baseRev: 0 }],
  })));
  const end1 = round1.find((event) => event.type === 'action_end');
  assert.equal(end1.state, 'done');
  assert.deepEqual(end1.changedPaths, ['/resume/p1']);
  assert.equal(end1.surface.revision, 2);
  assert.equal(end1.surface.data.resume.p1, '第一段：重写 1');
  assert.equal(end1.surface.data.resume.p2, '第二段原文');
  assert.equal(end1.surface.fieldRev['/resume/p1'], 2);
  assert.equal(end1.surface.fieldRev['/resume/p2'], undefined);
  // 动作与聊天共用同一个 hermes 线程；动作提示词带参数、草稿、当前状态和补丁规则
  assert.equal(hermes.requests[1].session, hermes.requests[0].session);
  assert.match(hermes.requests[1].text, /\[工作台动作\]/);
  assert.match(hermes.requests[1].text, /"paragraph":"第一段原文"/);
  assert.match(hermes.requests[1].text, /- \/resume\/p2：第二段：我的草稿/);
  assert.match(hermes.requests[1].text, /p1 TextArea 「段落 1」 bind=\/resume\/p1/);
  assert.match(hermes.requests[1].text, /"patch"/);

  // 第二轮：同一份草稿仍然有效（服务端从没碰过段落 2）
  const round2 = await sseEvents(await bot.action(surfaceId, actionBody({
    eventId: 'evt-round-2',
    baseRevision: 2,
    context: { paragraph: '第一段：重写 1' },
    drafts: [{ path: '/resume/p2', value: '第二段：我的草稿', baseRev: 0 }],
  })));
  const end2 = round2.find((event) => event.type === 'action_end');
  assert.equal(end2.state, 'done');
  assert.equal(end2.surface.revision, 3);
  assert.equal(end2.surface.data.resume.p1, '第一段：重写 2');
  assert.equal(end2.surface.data.resume.p2, '第二段原文');
  assert.equal(hermes.requests[2].session, hermes.requests[0].session);

  // 已有活跃工作台时，聊天轮先提醒「别重画、别打补丁」；补丁规则只在动作轮给
  const chat = await sseEvents(await bot.chat({ sessionId, message: '第二段也改短一点', deep: true }));
  assert.equal(chat.find((event) => event.type === 'end').surfaceId, undefined);
  assert.match(hermes.requests[3].text, /不要重画它/);
  assert.doesNotMatch(hermes.requests[3].text, /只写要改的路径/);

  // 会话详情带着工作台快照；动作轮在消息树里留下了自己的节点
  const { session, surfaces } = await bot.session(sessionId);
  assert.equal(surfaces.length, 1);
  assert.equal(surfaces[0].surfaceId, surfaceId);
  assert.equal(surfaces[0].revision, 3);
  assert.deepEqual(session.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  // 动作痕迹是人话一行：参数在工作台的动作记录里，聊天树里不再塞原始 JSON
  assert.equal(session.messages[2].content, '[工作台动作] 重写所选');
  assert.equal(session.messages[3].content, '（已更新工作台）');
});

test('workbench: a fence-only reply opens the workbench and frees the session lock', { timeout: 20_000 }, async (t) => {
  // 回归：围栏独占的回复曾崩在占位符的 TDZ 上——工作台没建成，执行锁泄漏，
  // 这个会话之后的深度消息全部 409
  const fenceOnlyOpen = `\`\`\`surface\n${JSON.stringify(RESUME)}\n\`\`\`\n`;
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0 ? fenceOnlyOpen : '继续说。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });

  const events = await sseEvents(await bot.chat({ message: '帮我改简历', deep: true }));
  const end = events.find((event) => event.type === 'end');
  assert.ok(end.surfaceId, '围栏独占的回复也要能开出工作台');
  assert.equal(end.content, '（已生成工作台）');
  const sessionId = events.find((event) => event.type === 'session').sessionId;

  // 锁必须已经放掉：同一个会话还能继续发深度消息
  const followUp = await bot.chat({ sessionId, message: '继续', deep: true });
  assert.equal(followUp.status, 200);
  await sseEvents(followUp);

  // 占位痕迹落进了消息树（刷新后还在）
  const { session } = await bot.session(sessionId);
  assert.equal(session.messages[1].content, '（已生成工作台）');
});

test('workbench: a patch smuggled into a plain chat turn is ignored', { timeout: 20_000 }, async (t) => {
  const hermes = await startFakeHermes(t, (entry, i, res) => {
    if (i === 0) return streamText(res, OPEN);
    if (i === 1) return streamText(res, patch({ '/resume/p1': '对话里偷改' }));
    return streamText(res, patch({ '/resume/p1': '第一段：按钮改的' }));
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { sessionId, surfaceId } = await openWorkbench(bot);

  // 模型在普通对话里硬塞补丁：忽略、明说、工作台一个字节都不变
  const chat = await sseEvents(await bot.chat({ sessionId, message: '顺便把第一段改短', deep: true }));
  assert.equal(chat.find((event) => event.type === 'end').surfaceId, undefined);
  assert.ok(chat.some((event) => event.type === 'notice' && /补丁已忽略/.test(event.text)));
  assert.equal(chat.find((event) => event.type === 'end').content, '（补丁已忽略）');
  const { surface } = await bot.surface(surfaceId);
  assert.equal(surface.revision, 1);
  assert.equal(surface.data.resume.p1, '第一段原文');
  assert.equal(surface.actions.length, 0);

  // 工作台只能被动作轮更新
  const round = await sseEvents(await bot.action(surfaceId, actionBody()));
  const end = round.find((event) => event.type === 'action_end');
  assert.equal(end.state, 'done');
  assert.equal(end.surface.revision, 2);
  assert.equal(end.surface.data.resume.p1, '第一段：按钮改的');
});

test('workbench: stale versions are refused and a replayed eventId is not rerun', { timeout: 20_000 }, async (t) => {
  const replies = [OPEN, patch({ '/resume/p1': '第一段：重写 1' }), patch({ '/resume/p1': '第一段：重写 2' })];
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, replies[Math.min(i, replies.length - 1)]));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { surfaceId } = await openWorkbench(bot);

  const first = await sseEvents(await bot.action(surfaceId, actionBody()));
  const done = first.find((event) => event.type === 'action_end');
  assert.equal(done.state, 'done');
  assert.equal(hermes.requests.length, 2);

  // 同一个 eventId 重放：回放已受理的那一条，不再跑 hermes
  const replay = await bot.action(surfaceId, actionBody());
  assert.equal(replay.status, 200);
  const replayBody = await replay.json();
  assert.equal(replayBody.duplicate, true);
  assert.equal(replayBody.action.id, done.actionId);
  assert.equal(replayBody.action.state, 'done');
  assert.equal(replayBody.surface.revision, 2);
  assert.equal(hermes.requests.length, 2);

  // 草稿基于旧版本（服务端在 r2 改过段落 1）：冲突，不执行
  const staleDraft = await bot.action(surfaceId, actionBody({
    eventId: 'evt-stale-draft',
    baseRevision: 2,
    context: { paragraph: '第一段：重写 1' },
    drafts: [{ path: '/resume/p1', value: '我自己改的第一段', baseRev: 1 }],
  }));
  assert.equal(staleDraft.status, 409);
  const staleBody = await staleDraft.json();
  assert.deepEqual(staleBody.stale, ['/resume/p1']);
  assert.equal(staleBody.snapshot.revision, 2);
  assert.equal(hermes.requests.length, 2);

  // 客户端还停在 r1：动作参数指向的字段已经被服务端改过，同样不执行
  const staleBase = await bot.action(surfaceId, actionBody({ eventId: 'evt-stale-base', baseRevision: 1 }));
  assert.equal(staleBase.status, 409);
  assert.deepEqual((await staleBase.json()).stale, ['/resume/p1']);

  // 参数对不上服务端解析结果（被篡改或过期）：不执行
  const tampered = await bot.action(surfaceId, actionBody({
    eventId: 'evt-tampered',
    baseRevision: 2,
    context: { paragraph: '别的段落' },
  }));
  assert.equal(tampered.status, 409);
  assert.deepEqual((await tampered.json()).stale, ['/resume/p1']);

  // 未声明的动作 / 参数：400
  assert.equal((await bot.action(surfaceId, actionBody({ eventId: 'evt-unknown', action: 'drop_everything' }))).status, 400);
  assert.equal((await bot.action(surfaceId, actionBody({ eventId: 'evt-extra', context: { paragraph: '第一段：重写 1', extra: 1 } }))).status, 400);
  assert.equal(hermes.requests.length, 2);

  // 确认冲突后（草稿 baseRev 跟到 r2）才能继续；参数要按「快照 + 草稿」填
  const fresh = await sseEvents(await bot.action(surfaceId, actionBody({
    eventId: 'evt-fresh',
    baseRevision: 2,
    context: { paragraph: '我自己改的第一段' },
    drafts: [{ path: '/resume/p1', value: '我自己改的第一段', baseRev: 2 }],
  })));
  assert.equal(fresh.find((event) => event.type === 'action_end').state, 'done');
  assert.equal(hermes.requests.length, 3);
});

test('workbench: rewind archives it and an archived workbench refuses actions', { timeout: 20_000 }, async (t) => {
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0 ? OPEN : patch({ '/resume/p1': '不该发生' })));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { sessionId, userNodeId, surfaceId } = await openWorkbench(bot);

  const rewound = await bot.rewind(sessionId, userNodeId);
  assert.equal(rewound.status, 200);
  assert.deepEqual((await rewound.json()).archivedSurfaces, [surfaceId]);

  const refused = await bot.action(surfaceId, actionBody());
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).snapshot.status, 'archived');
  assert.equal(hermes.requests.length, 1);

  const { surface, running } = await bot.surface(surfaceId);
  assert.equal(surface.status, 'archived');
  assert.equal(surface.archivedReason, 'anchor-rewound');
  assert.equal(running, null);
  // 归档的工作台不再出现在当前分支里
  assert.deepEqual((await bot.session(sessionId)).surfaces, []);
});

test('workbench: an action queued behind a running turn runs when the lock frees', { timeout: 20_000 }, async (t) => {
  const held = gate();
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    if (i === 0) return streamText(res, OPEN);
    if (i === 1) await held.opened;
    return streamText(res, i === 1 ? '岗位看完了。' : patch({ '/resume/p1': '第一段：排队后重写' }));
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { sessionId, surfaceId } = await openWorkbench(bot);

  // 第二个聊天轮占住锁
  const chatTurn = bot.chat({ sessionId, message: '顺便看看岗位', deep: true });
  await waitFor(() => hermes.requests.length === 2, { what: 'the chat turn to reach hermes' });

  // 锁被聊天轮占着：动作先落库排队，立刻返回 202
  const queued = await bot.action(surfaceId, actionBody());
  assert.equal(queued.status, 202);
  const queuedBody = await queued.json();
  assert.equal(queuedBody.action.state, 'queued');
  assert.equal(queuedBody.running, null);
  assert.equal(hermes.requests.length, 2);

  // 同一把锁：排队期间发聊天消息会被拒绝，回退也不行
  assert.equal((await bot.chat({ sessionId, message: '插一句', deep: true })).status, 409);
  assert.equal((await bot.rewind(sessionId, 'any-node')).status, 409);

  held.release();
  await sseEvents(await chatTurn);

  // 放锁后自动接着跑，没人盯着也跑完
  const finished = await waitFor(async () => {
    const { surface } = await bot.surface(surfaceId);
    return surface.actions[0].state === 'done' ? surface : null;
  }, { what: 'the queued action to finish' });
  assert.equal(finished.revision, 2);
  assert.equal(finished.data.resume.p1, '第一段：排队后重写');
  assert.equal(hermes.requests.length, 3);
  assert.equal(hermes.requests[2].session, hermes.requests[0].session);
  assert.match(hermes.requests[2].text, /\[工作台动作\]/);
});

test('workbench: a crash during an action leaves it 待核实 and never reruns it', { timeout: 20_000 }, async (t) => {
  const held = gate();
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    if (i === 1) await held.opened;
    streamText(res, i === 0 ? OPEN : patch({ '/resume/p1': '第一段：崩溃后手动重试' }));
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { surfaceId } = await openWorkbench(bot);

  const running = await bot.action(surfaceId, actionBody());
  assert.equal(running.status, 200);
  await waitFor(() => hermes.requests.length === 2, { what: 'the action to reach hermes' });
  await bot.stop('SIGKILL');
  running.text().catch(() => {});

  await bot.start();
  const { surface } = await bot.surface(surfaceId);
  assert.equal(surface.actions.length, 1);
  assert.equal(surface.actions[0].state, 'unverified');
  assert.match(surface.actions[0].error, /待核实/);
  assert.equal(surface.revision, 1);
  await sleep(300);
  assert.equal(hermes.requests.length, 2, '重启后不能自动重跑');

  // 工作台本身还能用：用户确认后手动再来一次
  const retry = await sseEvents(await bot.action(surfaceId, actionBody({ eventId: 'evt-after-crash' })));
  assert.equal(retry.find((event) => event.type === 'action_end').state, 'done');
  assert.equal(hermes.requests.length, 3);
  const after = (await bot.surface(surfaceId)).surface;
  assert.deepEqual(after.actions.map((a) => a.state), ['unverified', 'done']);
  assert.equal(after.data.resume.p1, '第一段：崩溃后手动重试');
});

test('workbench: a full workbench instead of a patch fails the action without touching the surface', { timeout: 20_000 }, async (t) => {
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0 ? OPEN : reply(RESUME)));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { surfaceId } = await openWorkbench(bot);

  const events = await sseEvents(await bot.action(surfaceId, actionBody()));
  const end = events.find((event) => event.type === 'action_end');
  assert.equal(end.state, 'failed');
  assert.match(end.error, /只接受补丁/);
  assert.equal(end.surface.revision, 1);
  assert.deepEqual(end.surface.data, RESUME.data);
});

test('workbench: scripts:false 的深发不带脚本岛协议，声明式协议保留', async (t) => {
  const hermes = await startFakeHermes(t, () => OPEN);
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  // 默认（不带 scripts 字段）：提示词里带脚本岛协议
  await sseEvents(await bot.chat({ message: '一', deep: true }));
  assert.match(hermes.requests[0].text, /wb\.onState/);
  // 输入框旁关掉「交互应用」：学不到脚本协议，声明式协议还在
  await sseEvents(await bot.chat({ message: '二', deep: true, scripts: false }));
  assert.doesNotMatch(hermes.requests[1].text, /wb\.onState/);
  assert.match(hermes.requests[1].text, /"type":"TextArea"/);
});

test('workbench: a fence-only reply opens the workbench and frees the session lock', { timeout: 20_000 }, async (t) => {
  // 回归：围栏独占的回复曾崩在占位符的 TDZ 上——工作台没建成，执行锁泄漏，
  // 这个会话之后的深度消息全部 409
  const fenceOnlyOpen = `\`\`\`surface\n${JSON.stringify(RESUME)}\n\`\`\`\n`;
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0 ? fenceOnlyOpen : '继续说。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });

  const events = await sseEvents(await bot.chat({ message: '帮我改简历', deep: true }));
  const end = events.find((event) => event.type === 'end');
  assert.ok(end.surfaceId, '围栏独占的回复也要能开出工作台');
  assert.equal(end.content, '（已生成工作台）');
  const sessionId = events.find((event) => event.type === 'session').sessionId;

  // 锁必须已经放掉：同一个会话还能继续发深度消息
  const followUp = await bot.chat({ sessionId, message: '继续', deep: true });
  assert.equal(followUp.status, 200);
  await sseEvents(followUp);

  // 占位痕迹落进了消息树（刷新后还在）
  const { session } = await bot.session(sessionId);
  assert.equal(session.messages[1].content, '（已生成工作台）');
});

test('workbench: a patch smuggled into a plain chat turn is ignored', { timeout: 20_000 }, async (t) => {
  const hermes = await startFakeHermes(t, (entry, i, res) => {
    if (i === 0) return streamText(res, OPEN);
    if (i === 1) return streamText(res, patch({ '/resume/p1': '对话里偷改' }));
    return streamText(res, patch({ '/resume/p1': '第一段：按钮改的' }));
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { sessionId, surfaceId } = await openWorkbench(bot);

  // 模型在普通对话里硬塞补丁：忽略、明说、工作台一个字节都不变
  const chat = await sseEvents(await bot.chat({ sessionId, message: '顺便把第一段改短', deep: true }));
  assert.equal(chat.find((event) => event.type === 'end').surfaceId, undefined);
  assert.ok(chat.some((event) => event.type === 'notice' && /补丁已忽略/.test(event.text)));
  assert.equal(chat.find((event) => event.type === 'end').content, '（补丁已忽略）');
  const { surface } = await bot.surface(surfaceId);
  assert.equal(surface.revision, 1);
  assert.equal(surface.data.resume.p1, '第一段原文');
  assert.equal(surface.actions.length, 0);

  // 工作台只能被动作轮更新
  const round = await sseEvents(await bot.action(surfaceId, actionBody()));
  const end = round.find((event) => event.type === 'action_end');
  assert.equal(end.state, 'done');
  assert.equal(end.surface.revision, 2);
  assert.equal(end.surface.data.resume.p1, '第一段：按钮改的');
});

test('workbench: stale versions are refused and a replayed eventId is not rerun', { timeout: 20_000 }, async (t) => {
  const replies = [OPEN, patch({ '/resume/p1': '第一段：重写 1' }), patch({ '/resume/p1': '第一段：重写 2' })];
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, replies[Math.min(i, replies.length - 1)]));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { surfaceId } = await openWorkbench(bot);

  const first = await sseEvents(await bot.action(surfaceId, actionBody()));
  const done = first.find((event) => event.type === 'action_end');
  assert.equal(done.state, 'done');
  assert.equal(hermes.requests.length, 2);

  // 同一个 eventId 重放：回放已受理的那一条，不再跑 hermes
  const replay = await bot.action(surfaceId, actionBody());
  assert.equal(replay.status, 200);
  const replayBody = await replay.json();
  assert.equal(replayBody.duplicate, true);
  assert.equal(replayBody.action.id, done.actionId);
  assert.equal(replayBody.action.state, 'done');
  assert.equal(replayBody.surface.revision, 2);
  assert.equal(hermes.requests.length, 2);

  // 草稿基于旧版本（服务端在 r2 改过段落 1）：冲突，不执行
  const staleDraft = await bot.action(surfaceId, actionBody({
    eventId: 'evt-stale-draft',
    baseRevision: 2,
    context: { paragraph: '第一段：重写 1' },
    drafts: [{ path: '/resume/p1', value: '我自己改的第一段', baseRev: 1 }],
  }));
  assert.equal(staleDraft.status, 409);
  const staleBody = await staleDraft.json();
  assert.deepEqual(staleBody.stale, ['/resume/p1']);
  assert.equal(staleBody.snapshot.revision, 2);
  assert.equal(hermes.requests.length, 2);

  // 客户端还停在 r1：动作参数指向的字段已经被服务端改过，同样不执行
  const staleBase = await bot.action(surfaceId, actionBody({ eventId: 'evt-stale-base', baseRevision: 1 }));
  assert.equal(staleBase.status, 409);
  assert.deepEqual((await staleBase.json()).stale, ['/resume/p1']);

  // 参数对不上服务端解析结果（被篡改或过期）：不执行
  const tampered = await bot.action(surfaceId, actionBody({
    eventId: 'evt-tampered',
    baseRevision: 2,
    context: { paragraph: '别的段落' },
  }));
  assert.equal(tampered.status, 409);
  assert.deepEqual((await tampered.json()).stale, ['/resume/p1']);

  // 未声明的动作 / 参数：400
  assert.equal((await bot.action(surfaceId, actionBody({ eventId: 'evt-unknown', action: 'drop_everything' }))).status, 400);
  assert.equal((await bot.action(surfaceId, actionBody({ eventId: 'evt-extra', context: { paragraph: '第一段：重写 1', extra: 1 } }))).status, 400);
  assert.equal(hermes.requests.length, 2);

  // 确认冲突后（草稿 baseRev 跟到 r2）才能继续；参数要按「快照 + 草稿」填
  const fresh = await sseEvents(await bot.action(surfaceId, actionBody({
    eventId: 'evt-fresh',
    baseRevision: 2,
    context: { paragraph: '我自己改的第一段' },
    drafts: [{ path: '/resume/p1', value: '我自己改的第一段', baseRev: 2 }],
  })));
  assert.equal(fresh.find((event) => event.type === 'action_end').state, 'done');
  assert.equal(hermes.requests.length, 3);
});

test('workbench: rewind archives it and an archived workbench refuses actions', { timeout: 20_000 }, async (t) => {
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0 ? OPEN : patch({ '/resume/p1': '不该发生' })));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { sessionId, userNodeId, surfaceId } = await openWorkbench(bot);

  const rewound = await bot.rewind(sessionId, userNodeId);
  assert.equal(rewound.status, 200);
  assert.deepEqual((await rewound.json()).archivedSurfaces, [surfaceId]);

  const refused = await bot.action(surfaceId, actionBody());
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).snapshot.status, 'archived');
  assert.equal(hermes.requests.length, 1);

  const { surface, running } = await bot.surface(surfaceId);
  assert.equal(surface.status, 'archived');
  assert.equal(surface.archivedReason, 'anchor-rewound');
  assert.equal(running, null);
  // 归档的工作台不再出现在当前分支里
  assert.deepEqual((await bot.session(sessionId)).surfaces, []);
});

test('workbench: an action queued behind a running turn runs when the lock frees', { timeout: 20_000 }, async (t) => {
  const held = gate();
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    if (i === 0) return streamText(res, OPEN);
    if (i === 1) await held.opened;
    return streamText(res, i === 1 ? '岗位看完了。' : patch({ '/resume/p1': '第一段：排队后重写' }));
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { sessionId, surfaceId } = await openWorkbench(bot);

  // 第二个聊天轮占住锁
  const chatTurn = bot.chat({ sessionId, message: '顺便看看岗位', deep: true });
  await waitFor(() => hermes.requests.length === 2, { what: 'the chat turn to reach hermes' });

  // 锁被聊天轮占着：动作先落库排队，立刻返回 202
  const queued = await bot.action(surfaceId, actionBody());
  assert.equal(queued.status, 202);
  const queuedBody = await queued.json();
  assert.equal(queuedBody.action.state, 'queued');
  assert.equal(queuedBody.running, null);
  assert.equal(hermes.requests.length, 2);

  // 同一把锁：排队期间发聊天消息会被拒绝，回退也不行
  assert.equal((await bot.chat({ sessionId, message: '插一句', deep: true })).status, 409);
  assert.equal((await bot.rewind(sessionId, 'any-node')).status, 409);

  held.release();
  await sseEvents(await chatTurn);

  // 放锁后自动接着跑，没人盯着也跑完
  const finished = await waitFor(async () => {
    const { surface } = await bot.surface(surfaceId);
    return surface.actions[0].state === 'done' ? surface : null;
  }, { what: 'the queued action to finish' });
  assert.equal(finished.revision, 2);
  assert.equal(finished.data.resume.p1, '第一段：排队后重写');
  assert.equal(hermes.requests.length, 3);
  assert.equal(hermes.requests[2].session, hermes.requests[0].session);
  assert.match(hermes.requests[2].text, /\[工作台动作\]/);
});

test('workbench: a crash during an action leaves it 待核实 and never reruns it', { timeout: 20_000 }, async (t) => {
  const held = gate();
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    if (i === 1) await held.opened;
    streamText(res, i === 0 ? OPEN : patch({ '/resume/p1': '第一段：崩溃后手动重试' }));
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { surfaceId } = await openWorkbench(bot);

  const running = await bot.action(surfaceId, actionBody());
  assert.equal(running.status, 200);
  await waitFor(() => hermes.requests.length === 2, { what: 'the action to reach hermes' });
  await bot.stop('SIGKILL');
  running.text().catch(() => {});

  await bot.start();
  const { surface } = await bot.surface(surfaceId);
  assert.equal(surface.actions.length, 1);
  assert.equal(surface.actions[0].state, 'unverified');
  assert.match(surface.actions[0].error, /待核实/);
  assert.equal(surface.revision, 1);
  await sleep(300);
  assert.equal(hermes.requests.length, 2, '重启后不能自动重跑');

  // 工作台本身还能用：用户确认后手动再来一次
  const retry = await sseEvents(await bot.action(surfaceId, actionBody({ eventId: 'evt-after-crash' })));
  assert.equal(retry.find((event) => event.type === 'action_end').state, 'done');
  assert.equal(hermes.requests.length, 3);
  const after = (await bot.surface(surfaceId)).surface;
  assert.deepEqual(after.actions.map((a) => a.state), ['unverified', 'done']);
  assert.equal(after.data.resume.p1, '第一段：崩溃后手动重试');
});

test('workbench: a full workbench instead of a patch fails the action without touching the surface', { timeout: 20_000 }, async (t) => {
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0 ? OPEN : reply(RESUME)));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { surfaceId } = await openWorkbench(bot);

  const events = await sseEvents(await bot.action(surfaceId, actionBody()));
  const end = events.find((event) => event.type === 'action_end');
  assert.equal(end.state, 'failed');
  assert.match(end.error, /只接受补丁/);
  assert.equal(end.surface.revision, 1);
  assert.deepEqual(end.surface.data, RESUME.data);
});

test('workbench: workbenchScripts 开关决定模型学不学得到脚本岛协议', async (t) => {
  const hermes = await startFakeHermes(t, () => OPEN);
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  // 默认开：提示词里带脚本岛协议
  await sseEvents(await bot.chat({ message: '一', deep: true }));
  assert.match(hermes.requests[0].text, /wb\.onState/);
  // 关掉：学不到脚本协议，但声明式协议还在
  await fetch(`${bot.base}/api/config`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ workbenchScripts: false }),
  });
  await sseEvents(await bot.chat({ message: '二', deep: true }));
  assert.doesNotMatch(hermes.requests[1].text, /wb\.onState/);
  assert.match(hermes.requests[1].text, /"type":"TextArea"/);
});
