/**
 * 深度模式三项增强回归：
 *   1. 深度模式附件（图片走 Hermes 原生 image_url、纯文本/代码内联为 <attachment>、二进制 PDF 返回 400 且不漏锁）
 *   2. 服务重启 mid-run 孤儿深度任务自动从 Hermes 补回落库（含工作台与 session_meta 过滤，绝不重发提问）
 *   3. 深度任务完成提醒（后台页签标题闪动 + Notification 调用 + 回到前台恢复标题）
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { extractRecoveredReply } from '../lib/workbench.js';
import { gate, startChatbot, startFakeHermes, streamText } from './helpers.mjs';

async function readSse(res) {
  const text = await res.text();
  return text
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => {
      try { return JSON.parse(l.slice(5).trim()); } catch { return null; }
    })
    .filter(Boolean);
}

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('deep-attachments: 图片走 image_url、文本走 <attachment>、不支持的二进制返回 400 且不漏锁', { timeout: 30_000 }, async (t) => {
  const hermes = await startFakeHermes(t, (_entry, _idx, res) => {
    streamText(res, '已收到图片与文本附件。');
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });

  // 1) 不支持的二进制文档（如无 image/textContent 的 PDF）在占锁前返回 400
  const badRes = await bot.chat({
    deep: true,
    message: '帮我分析这个 PDF',
    files: [{ name: 'report.pdf', fileId: 'file-pdf-1', purpose: 'rich_layout_recognition' }],
  });
  assert.equal(badRes.status, 400);
  const badBody = await badRes.json();
  assert.match(badBody.error, /report\.pdf/);

  // 2) 同时带图片与纯文本文件发送深度对话
  const okRes = await bot.chat({
    deep: true,
    message: '结合图片和说明分析一下',
    files: [
      { name: 'shot.png', isImage: true, image: TINY_PNG },
      { name: 'notes.md', textContent: '# 需求\n请重点关注延迟指标' },
    ],
  });
  assert.equal(okRes.status, 200);
  const evts = await readSse(okRes);
  const sessionId = evts.find((e) => e.type === 'session')?.sessionId;
  assert.ok(sessionId, '应创建深度会话');

  // 校验发往 Hermes 的真实多模态载荷
  assert.equal(hermes.requests.length, 1);
  const msgContent = hermes.requests[0].body.messages[0].content;
  assert.ok(Array.isArray(msgContent), '带图片时发往 Hermes 的 content 必须是多模态数组');
  const textPart = msgContent.find((p) => p.type === 'text');
  const imgPart = msgContent.find((p) => p.type === 'image_url');
  assert.ok(textPart?.text.includes('<attachment name="notes.md">'), '纯文本附件应以 <attachment> 块内联');
  assert.ok(textPart?.text.includes('请重点关注延迟指标'));
  assert.equal(imgPart?.image_url?.url, TINY_PNG, '图片应原样作为 image_url 发给 Hermes');

  // 校验落库节点已剥离 base64 与全文，只保留轻量元数据
  const detail = await (await fetch(`${bot.base}/api/sessions/${sessionId}`, { headers: bot.headers })).json();
  const userMsg = detail.session.messages.find((m) => m.role === 'user');
  assert.equal(userMsg.files.length, 2);
  assert.equal(userMsg.files[0].name, 'shot.png');
  assert.equal(userMsg.files[0].isImage, true);
  assert.equal(userMsg.files[0].deepInline, true);
  assert.equal('image' in userMsg.files[0], false, '图片 base64 不得落库');
  assert.equal(userMsg.files[1].name, 'notes.md');
  assert.equal(userMsg.files[1].deepInline, true);
  assert.equal('textContent' in userMsg.files[1], false, '全文附件不得落库');
});

test('deep-recover: extractRecoveredReply 正确处理 session_meta、秒级时间戳、旧轮次与工具进行中', () => {
  const startedAt = Date.UTC(2026, 11, 6, 10, 0, 0);
  const sec = (offsetSec) => Math.floor(startedAt / 1000) + offsetSec + 0.25;

  // 工具仍在执行（最后非 meta 是 tool）→ 未完成
  assert.deepEqual(
    extractRecoveredReply([
      { role: 'user', content: '查一下', timestamp: sec(1) },
      { role: 'tool', content: 'result', timestamp: sec(2) },
    ], startedAt),
    { done: false },
  );

  // assistant 带 tool_calls → 未完成
  assert.deepEqual(
    extractRecoveredReply([
      { role: 'user', content: '查一下', timestamp: sec(1) },
      { role: 'assistant', content: '先搜一下', tool_calls: [{ id: 'c1' }], finish_reason: 'tool_calls', timestamp: sec(2) },
    ], startedAt),
    { done: false },
  );

  // 旧轮次残留回答（早于 startedAt 60 秒）→ 忽略，不得误判
  assert.deepEqual(
    extractRecoveredReply([
      { role: 'user', content: '上一轮', timestamp: sec(-90) },
      { role: 'assistant', content: '旧回答', finish_reason: 'stop', timestamp: sec(-60) },
    ], startedAt),
    { done: false },
  );

  // 正常完成且末尾带 session_meta（真 Hermes 实测格式）→ 精准提取 content + reasoning_content
  assert.deepEqual(
    extractRecoveredReply([
      { role: 'user', content: '总结一下', timestamp: sec(1) },
      { role: 'tool', content: 'ok', timestamp: sec(2) },
      { role: 'assistant', content: '最终结论', reasoning_content: '思考过程', finish_reason: 'stop', timestamp: sec(5) },
      { role: 'session_meta', content: null, timestamp: sec(5.2) },
    ], startedAt),
    { done: true, content: '最终结论', reasoning: '思考过程' },
  );
});

test('deep-recover: 服务 mid-run 被 SIGKILL 重启后自动从 Hermes 补回回答与工作台，且不重发提问', { timeout: 30_000 }, async (t) => {
  const hold = gate();
  let chatCalls = 0;
  let recoveredReady = false;
  let hermesSidSeen = '';
  const startedAtSec = Math.floor(Date.now() / 1000) + 1;

  const surfaceFence = [
    '调研已完成，结论如下。',
    '',
    '```surface',
    JSON.stringify({
      title: '重启找回的面板',
      components: [
        { id: 'root', type: 'Column', children: ['h1'] },
        { id: 'h1', type: 'Heading', text: '已恢复' },
      ],
      data: {},
    }),
    '```',
  ].join('\n');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      chatCalls += 1;
      hermesSidSeen = String(req.headers['x-hermes-session-id'] || '');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '开始执行…' } }] })}\n\n`);
      await hold.opened;
      try { res.end(); } catch { /* 客户端已被 SIGKILL */ }
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/messages')) {
      const data = recoveredReady
        ? [
            { role: 'user', content: '跑一个长任务', timestamp: startedAtSec },
            { role: 'assistant', content: surfaceFence, reasoning_content: '后台跑完了', finish_reason: 'stop', timestamp: startedAtSec + 3 },
            { role: 'session_meta', content: null, timestamp: startedAtSec + 3.1 },
          ]
        : [
            { role: 'user', content: '跑一个长任务', timestamp: startedAtSec },
            { role: 'tool', content: 'running', timestamp: startedAtSec + 1 },
          ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', session_id: hermesSidSeen, data }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    hold.release();
    server.close();
    server.closeAllConnections();
  });
  const hermesUrl = `http://127.0.0.1:${server.address().port}`;

  const bot = await startChatbot(t, {
    hermesUrl,
    env: { DEEP_RECOVER_POLL_MS: '60', DEEP_RECOVER_MAX_MS: '8000' },
  });

  // 1) 发起深度请求，拿到 sessionId 与 user 事件后立刻 SIGKILL 模拟进程崩溃
  const chatReq = await bot.chat({ deep: true, message: '跑一个长任务' });
  assert.equal(chatReq.status, 200);
  const reader = chatReq.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let sessionId = '';
  while (!sessionId) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (const line of buf.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try {
        const evt = JSON.parse(line.slice(5).trim());
        if (evt.type === 'session') sessionId = evt.sessionId;
      } catch { /* partial */ }
    }
  }
  assert.ok(sessionId);
  // 等第一个流片写出确认进入 chatDeep 且写入 inflight_deep 记录
  await new Promise((r) => setTimeout(r, 120));
  await bot.stop('SIGKILL');
  hold.release();

  // 2) 重启 Workbot：初始应处于 recovering 状态（deepRunning != null）
  await bot.start();
  const mid = await (await fetch(`${bot.base}/api/sessions/${sessionId}`, { headers: bot.headers })).json();
  assert.ok(mid.session.deepRunning?.recovering, '重启后应自动进入 recovering 状态');

  // 3) Hermes 侧完成任务：等待恢复器自动落库
  recoveredReady = true;
  let final = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 80));
    const cur = await (await fetch(`${bot.base}/api/sessions/${sessionId}`, { headers: bot.headers })).json();
    if (!cur.session.deepRunning) {
      final = cur;
      break;
    }
  }
  assert.ok(final, '恢复轮询应在超时前完成并释放锁');
  const assistant = final.session.messages.find((m) => m.role === 'assistant');
  assert.ok(assistant, '应补回助手回答节点');
  assert.match(assistant.content, /调研已完成，结论如下/);
  assert.equal(assistant.reasoning, '后台跑完了');
  assert.equal(final.surfaces.length, 1, '恢复回答里的工作台也应自动创建');
  assert.equal(final.surfaces[0].title, '重启找回的面板');
  assert.equal(chatCalls, 1, '重启恢复只读拉取消息，绝不得重复 POST /v1/chat/completions');
});

const pw = loadPlaywright();
test(
  'deep-ui (browser): 深度模式附件芯片展示与后台页签完成通知',
  { skip: !pw && '未安装 playwright', timeout: 45_000 },
  async (t) => {
    const hermes = await startFakeHermes(t, (_entry, _idx, res) => {
      streamText(res, '深度模式已看图并读完文本！');
    });
    const bot = await startChatbot(t, { hermesUrl: hermes.url });

    const browser = await pw.chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();

    // 注入 Notification mock 与 hidden 控制钩子，验证后台完成通知与标题恢复
    await page.addInitScript(() => {
      localStorage.setItem('ds.token', 'surface-test');
      const sent = [];
      window.__sentNotifications = sent;
      window.__forceHidden = false;
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => window.__forceHidden,
      });
      class FakeNotification {
        constructor(title, opts) {
          sent.push({ title, opts });
        }
        close() {}
        static permission = 'granted';
        static requestPermission() { return Promise.resolve('granted'); }
      }
      window.Notification = FakeNotification;
    });

    await page.goto(bot.base);
    await page.waitForSelector('.welcome');

    // 开启深度模式并附加图片 + 文本文件
    await page.click('#btnDeep');
    const pngBytes = Buffer.from(TINY_PNG.split(',')[1], 'base64');
    await page.setInputFiles('#filePicker', [
      { name: 'ui.png', mimeType: 'image/png', buffer: pngBytes },
      { name: 'spec.md', mimeType: 'text/markdown', buffer: Buffer.from('hello deep text') },
    ]);
    await page.waitForFunction(() => document.querySelectorAll('#attachStrip .chip:not(.uploading)').length === 2);

    // 模拟切到后台页签并发送
    await page.evaluate(() => { window.__forceHidden = true; });
    await page.fill('#input', '看看这两个附件');
    await page.click('#btnSend');

    await page.waitForFunction(() => document.querySelector('.msg.assistant .prose')?.textContent?.includes('深度模式已看图并读完文本'));

    // 校验深度附件芯片展示（图片 + 已附文本）
    const chipTexts = await page.$$eval('.msg.user .msg-files .chip', (els) => els.map((e) => e.textContent.trim()));
    assert.ok(chipTexts.some((s) => s.includes('ui.png') && s.includes('图片')), `图片芯片应标「图片」：${chipTexts}`);
    assert.ok(chipTexts.some((s) => s.includes('spec.md') && s.includes('已附文本')), `文本芯片应标「已附文本」：${chipTexts}`);

    // 校验后台通知与标题提醒 + 回到前台恢复标题
    const notifState = await page.evaluate(() => ({
      title: document.title,
      sent: window.__sentNotifications,
    }));
    assert.match(notifState.title, /^✓ 深度任务已完成/, `后台完工应更新标题栏：${notifState.title}`);
    assert.equal(notifState.sent.length, 1, '已授权时应发出一条桌面通知');

    await page.evaluate(() => {
      window.__forceHidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const restoredTitle = await page.evaluate(() => document.title);
    assert.ok(!restoredTitle.startsWith('✓'), `回到前台应恢复原标题：${restoredTitle}`);
  },
);
