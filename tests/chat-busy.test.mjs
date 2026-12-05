/**
 * 「这条会话正在处理上一条消息」在界面上的表现。
 *
 * 服务端已经用会话级锁拦住了并发（见 tests/session-lock.test.mjs），
 * 但拦下来之后界面怎么收场才决定体验：
 *   - 不能留一条「刷新就消失」的幽灵提问（服务端一个字都没落库）；
 *   - 那句话要还回输入框，用户等对方答完按一下就能接着说；
 *   - 说清是谁在用（另一台设备/另一个标签页），别只丢一个 HTTP 409。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { TOKEN, gate, startChatbot, startFakeHermes, streamText, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright)';

test('另一台设备正在答：这条不发出去，话还回输入框', { skip, timeout: 90_000 }, async (t) => {
  const gates = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    const g = gate();
    gates.push(g);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    await g.opened;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好，收到。' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });

  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstream.address().port}` },
  });

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  await context.addInitScript((token) => localStorage.setItem('ds.token', token), TOKEN);
  const openPage = async () => {
    const page = await context.newPage();
    await page.goto(bot.base);
    await page.waitForSelector('#messages .welcome, .msg');
    return page;
  };

  // 电脑这一端：先问一句，上游卡住不放行 → 会话被占着
  const desktop = await openPage();
  await desktop.fill('#input', '电脑上问的');
  await desktop.click('#btnSend');
  await waitFor(() => gates.length === 1, { what: '电脑那轮到了上游' });

  // 手机这一端：同一个 token / 同一个会话，就着刚才那条会话再问一句
  const { sessions } = await fetch(`${bot.base}/api/sessions`, { headers: bot.headers }).then((r) => r.json());
  const sessionId = sessions[0].id;
  const phone = await openPage();
  await phone.evaluate((id) => localStorage.setItem('ds.sessionId', JSON.stringify(id)), sessionId);
  await phone.reload();
  await phone.waitForSelector('.msg', { timeout: 15_000 });

  // 手机上能看到的只是电脑那一问（服务端已落库）；这就是"发送前"的基线
  const before = await phone.$$eval('.msg', (els) => els.length);
  // 提示要说人话，且不是「生成失败」那种（先挂等待再点发送，避免慢机器上错过 2.6s 短 toast）
  const toastShown = phone.waitForSelector('.toast.show', { timeout: 15_000 });
  await phone.fill('#input', '手机上同时问的');
  await phone.click('#btnSend');
  await toastShown;
  const toastText = await phone.$eval('#toast', (el) => el.textContent || '');
  assert.match(toastText, /正在处理上一条消息/, `要有解释，实际：${toastText}`);

  // 话还回输入框
  await waitFor(async () => (await phone.$eval('#input', (el) => el.value)) === '手机上同时问的', {
    timeout: 5000, what: '草稿回到输入框',
  });

  // 不留幽灵提问：屏幕上一条消息都没有（服务端一个字都没落库）
  assert.equal(await phone.$$eval('.msg', (els) => els.length), before, '不该留一条刷新就消失的提问');
  const leaked = await phone.$$eval('.msg', (els) => els.filter((e) => (e.textContent || '').includes('手机上同时问的')).length);
  assert.equal(leaked, 0, '这句话不能出现在对话里——服务端根本没落库');

  // 放行电脑那轮，它正常答完；会话里没有 user → user
  gates[0].release();
  await desktop.waitForFunction(() => document.querySelectorAll('.msg').length >= 2, { timeout: 20_000 });
  const { session } = await bot.session(sessionId);
  const roles = (session.messages || []).map((m) => m.role);
  assert.deepEqual(roles, ['user', 'assistant'], `链子要交替，实际：${roles.join(' → ')}`);
});
