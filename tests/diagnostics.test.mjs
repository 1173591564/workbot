/**
 * 错误可诊断：每个响应带一个短编号，用户看得到、日志里 grep 得到。
 *
 * 起因很朴素：用户只发一句「它报错了」，服务端日志里既没有时间也没有关联字段，
 * 只能靠猜是哪一次请求。现在一条链路是：
 *   界面上的「（编号 ab12cd）」 ← 响应头 X-Request-Id ← 日志行 `[req ab12cd] POST /api/chat → 400 …`
 *
 * 验收：
 *   - 任何响应都带 X-Request-Id，出错时正文里也有 requestId；
 *   - 编号写进服务端日志，且带方法、路径、状态码与原因；
 *   - 已知错误记一行（不带栈），未知错误带栈——日志要能读，也要能查；
 *   - 前端把编号拼进用户看到的错误文本里。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { TOKEN, startChatbot, startFakeHermes, streamText, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright)';

test('出错时：响应头与正文都有编号，日志里能用它查到那一行', { timeout: 30_000 }, async (t) => {
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });

  // 已知错误（400：深度模式不支持附件）
  const res = await bot.chat({ message: '带个附件', deep: true, files: [{ name: 'a.txt', fileId: 'x' }] });
  assert.equal(res.status, 400);
  const header = res.headers.get('x-request-id');
  assert.match(header || '', /^[0-9a-f]{6}$/, `每个响应都要带编号，实际：${header}`);
  const body = await res.json();
  assert.equal(body.requestId, header, '正文里的编号必须和响应头一致');
  assert.match(body.error, /附件/);

  // 日志里同一行：编号 + 方法 + 路径 + 状态码 + 原因
  const logged = await waitFor(() => {
    const line = bot.log.split('\n').find((l) => l.includes(`[req ${header}]`));
    return line || false;
  }, { what: '日志里出现这个编号' });
  assert.match(logged, /POST \/api\/chat/);
  assert.match(logged, /→ 400/);
  assert.match(logged, /附件/);

  // 成功响应也带编号（排查「用户说慢」这种问题时同样要能对上）
  const ok = await fetch(`${bot.base}/api/sessions`, { headers: bot.headers });
  assert.match(ok.headers.get('x-request-id') || '', /^[0-9a-f]{6}$/);
});

test('流里的错误事件也带编号，日志一行说完（不带栈）', { timeout: 30_000 }, async (t) => {
  // 上游直接 500：服务端会包成 UserError（已知），不该在日志里刷一坨栈
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'boom' }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });

  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstream.address().port}` },
  });

  // 一轮对话已经开始流式输出（200 已发），上游再出错只能落在流里的 error 事件上
  const res = await bot.chat({ message: '会失败的一句' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('x-request-id') || '', /^[0-9a-f]{6}$/);
  const events = (await res.text())
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
  const failure = events.find((e) => e.type === 'error');
  assert.ok(failure, `流里要有 error 事件，实际：${events.map((e) => e.type).join(',')}`);
  const requestId = failure.requestId;
  assert.match(requestId || '', /^[0-9a-f]{6}$/, '错误事件要带编号');
  const line = await waitFor(() => bot.log.split('\n').find((l) => l.includes(`[req ${requestId}]`)) || false, {
    what: '日志行',
  });
  // 已知错误：一行搞定，不要把栈刷进生产日志
  assert.equal(line.includes('    at '), false, `已知错误不该带栈：${line}`);
});

test('界面上：报错文本带编号，用户念得出来', { skip, timeout: 60_000 }, async (t) => {
  // 上游 401 → 服务端包成「Key 无效（401）」，这是用户真会遇到的形状
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid key' }));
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
  const page = await context.newPage();
  await page.goto(bot.base);
  await page.waitForSelector('#messages .welcome');

  await page.fill('#input', '这句会失败');
  await page.click('#btnSend');

  const text = await waitFor(async () => {
    const all = await page.evaluate(() => document.body.innerText);
    return /编号 [0-9a-f]{6}/.test(all) ? all.match(/[^\n]*编号 [0-9a-f]{6}[^\n]*/)[0] : false;
  }, { timeout: 20_000, what: '界面出现带编号的错误' });
  assert.match(text, /Key 无效/, '原有的人话要保留，编号只是附加');
});
