/**
 * 多设备在线提示。
 *
 * 现状问题：手机和电脑开着同一条会话时，另一边的改动不会自己出现，
 * 用户看到的是「内容自己变了」（回前台整树重画）或者一直是旧的，没有任何解释。
 *
 * 验收：
 *   - 另一台设备往这条会话里发了一轮 → 几秒内出现提示条，写明「发来了几条新提问」；
 *   - **不自动重画**：点「查看」之前，屏幕上的消息数不变（用户可能正在读上面的内容）；
 *   - 点「查看」→ 追上服务端的真相，提示条消失，之后不再重复弹；
 *   - 自己发消息不会被误报成「另一台设备」；
 *   - 忽略（×）之后同一次改动不再弹。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { TOKEN, startChatbot, startFakeHermes, streamText, sseEvents, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright)';

async function setup(t) {
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, `回答 ${i}：好。`));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  await context.addInitScript((token) => localStorage.setItem('ds.token', token), TOKEN);
  // 轮询间隔调到 400ms，测试不用真等 6 秒
  await context.addInitScript(() => { window.__SESSION_WATCH_MS = 400; });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(bot.base);
  await page.waitForSelector('#input');
  return { hermes, bot, browser, page, errors };
}

/**
 * 页面里发一轮（本机的正常使用）。
 * 等到助手那条真的落进 DOM 再返回——只看发送键的状态会在「还没开始」时就通过，
 * 接着用同一个会话打外部请求就会撞上服务端的并发保护（409）。
 */
async function sendHere(page, text, expectMsgs) {
  await page.fill('#input', text);
  await page.click('#btnDeep');
  await page.click('#btnSend');
  // 必须等助手消息真正落库拿到 data-id（只数 .msg 会在流式占位刚挂出时就提前返回）
  await waitFor(() => page.evaluate((n) => document.querySelectorAll('.msg[data-id]').length >= n, expectMsgs), {
    timeout: 30_000, what: '这一轮的消息落库并渲染出来',
  });
  // 等本轮结束后的基线对账 / 哨兵请求落定，避免它在「另一台设备」写入后才返回从而把远端消息吃进基线
  await page.waitForResponse(
    (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/sessions' && r.ok(),
    { timeout: 10_000 },
  );
  await page.waitForTimeout(50);
}

/** 当前最新的一条会话 id（页面刚发完一轮，服务端按 updatedAt 排序） */
const latestSessionId = async (bot) => {
  const { sessions } = await fetch(`${bot.base}/api/sessions`, { headers: bot.headers }).then((r) => r.json());
  return sessions[0]?.id || '';
};

const msgCount = (page) => page.evaluate(() => document.querySelectorAll('.msg').length);
const notice = (page) => page.evaluate(() => {
  const bar = document.querySelector('#remoteNotice');
  return { hidden: !bar || bar.hidden, text: bar?.querySelector('#remoteNoticeText')?.textContent || '' };
});

test('另一台设备更新 → 提示条；点「查看」才追上，不自动重画', { skip, timeout: 120_000 }, async (t) => {
  const { bot, page, errors } = await setup(t);

  await sendHere(page, '第一问', 2);
  const sessionId = await latestSessionId(bot);
  assert.ok(sessionId, '应当已经开出一条会话');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.msg').length >= 2), { what: '本机消息渲染出来' });
  const before = await msgCount(page);
  assert.deepEqual(await notice(page), { hidden: true, text: '另一台设备更新了这条对话' });

  // 「另一台设备」：直接打服务端的 chat 接口，同一条会话
  const res = await bot.chat({ sessionId, message: '另一台设备上问的', deep: true });
  assert.equal(res.status, 200);
  await sseEvents(res);

  // 几秒内出现提示条
  await waitFor(async () => (await notice(page)).hidden === false, { timeout: 20_000, what: '提示条出现' });
  const bar = await notice(page);
  assert.match(bar.text, /另一台设备/);
  assert.match(bar.text, /1 条新提问/, `应说清来了几条，实际：${bar.text}`);

  // 没点「查看」之前，屏幕上的消息数一个都不许变
  assert.equal(await msgCount(page), before, '不该自动重画：用户可能正在读上面的内容');

  // 点「查看」→ 追上
  await page.click('#remoteNoticeApply');
  await waitFor(() => page.evaluate((n) => document.querySelectorAll('.msg').length > n, before), { what: '追上服务端内容' });
  await waitFor(async () => (await notice(page)).hidden === true, { what: '提示条消失' });

  // 稳定之后不再重复弹
  await page.waitForTimeout(1500);
  assert.equal((await notice(page)).hidden, true, '同一次改动不该反复提示');
  assert.deepEqual(errors, []);
});

test('自己发消息不误报；忽略之后同一次改动不再弹', { skip, timeout: 120_000 }, async (t) => {
  const { bot, page } = await setup(t);

  await sendHere(page, '第一问', 2);
  await sendHere(page, '第二问', 4);   // 自己连发两轮：一次都不该弹
  await page.waitForTimeout(1600);
  assert.equal((await notice(page)).hidden, true, '自己发的消息不该被当成「另一台设备」');

  const sessionId = await latestSessionId(bot);
  await sseEvents(await bot.chat({ sessionId, message: '别处问的', deep: true }));
  await waitFor(async () => (await notice(page)).hidden === false, { timeout: 20_000, what: '提示条出现' });

  // 忽略：收起并且不再弹同一次
  await page.click('#remoteNoticeClose');
  await waitFor(async () => (await notice(page)).hidden === true, { what: '点忽略后收起' });
  await page.waitForTimeout(1600);
  assert.equal((await notice(page)).hidden, true, '忽略过的改动不该换个姿势再弹');
});
