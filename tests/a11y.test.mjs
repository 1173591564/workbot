/**
 * 无障碍与横屏：两件都只看「实际渲染出来的东西」，不看代码注释。
 *
 * 横屏那一条的由来：手机横过来是 844×390，宽度过了 820 的断点就被当成桌面，
 * 侧栏常驻 252px 吃掉三成宽度，纵向只有 390 还要放一条回合；
 * 更糟的是 JS 用宽度、CSS 用宽度，两边对「窄」的定义还不一样，于是会出
 * 「点了菜单没反应 / 遮罩在不该在的时候盖上来」这种只在横屏复现的 bug。
 *
 * 无障碍那三条是底线：状态变化要能听到（aria-live）、流式期间别逐字插播（aria-busy）、
 * 键盘焦点看得见（focus-visible 的 outline 真的被算进了布局样式）。
 * 顺带按 WCAG 算一遍次要文字与背景的对比度——纸墨设计里最容易翻车的就是这两级灰。
 */
import assert from 'node:assert/strict';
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

async function openPage(t, bot, viewport) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, locale: 'zh-CN' });
  await context.addInitScript((token) => localStorage.setItem('ds.token', token), TOKEN);
  const page = await context.newPage();
  await page.goto(bot.base);
  await page.waitForSelector('#messages .welcome');
  return { page, context };
}

const bootBot = async (t) => {
  const http = await import('node:http');
  const { once } = await import('node:events');
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好的，这是回答。' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, '好的，这是回答。'));
  return startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstream.address().port}` },
  });
};

test('横屏手机：侧栏变浮层、菜单能开关、输入框仍在视野里', { skip, timeout: 90_000 }, async (t) => {
  const bot = await bootBot(t);
  const { page } = await openPage(t, bot, { width: 844, height: 390 });

  // 侧栏默认收起（横向被推出屏幕），聊天区从左边开始
  const sidebarBox = await page.$eval('#sidebar', (el) => el.getBoundingClientRect().toJSON());
  assert.ok(sidebarBox.right <= 1, `横屏时侧栏不该常驻，实际右边界 ${sidebarBox.right}`);

  // 菜单按钮在，点开是浮层 + 遮罩（不是把正文挤窄）
  await page.click('#btnMenu');
  await page.waitForSelector('#app.mobile-open');
  // 侧栏是 transform 过渡进来的，别在动画中途断言
  await waitFor(async () => {
    const left = await page.$eval('#sidebar', (el) => el.getBoundingClientRect().left);
    return Math.abs(left) < 1;
  }, { what: '侧栏滑到位' });
  assert.equal(await page.$eval('.scrim', (el) => getComputedStyle(el).display !== 'none'), true, '要有遮罩');

  // 点遮罩收起
  await page.click('.scrim');
  await waitFor(async () => !(await page.evaluate(() => document.querySelector('#app').classList.contains('mobile-open'))), {
    what: '遮罩点击后收起',
  });

  // 输入框和发送键都在视野内（390 高最容易把 composer 顶出屏幕）
  const composer = await page.$eval('.composer-wrap', (el) => el.getBoundingClientRect().toJSON());
  assert.ok(composer.bottom <= 391, `输入区不能被顶出屏幕，实际 bottom=${composer.bottom}`);
  assert.ok(composer.height > 40, '输入区要有实际高度');

  // 竖向空间被压掉之后，发完一轮消息输入框仍不被顶出视口，且消息区保持可滚动可见
  await page.fill('#input', '横屏问一句');
  await page.click('#btnSend');
  await page.waitForSelector('.msg.assistant .prose p', { timeout: 30_000 });
  const after = await page.evaluate(() => ({
    composerBottom: document.querySelector('.composer-wrap').getBoundingClientRect().bottom,
    msgHeight: document.querySelector('.msg.assistant').getBoundingClientRect().height,
  }));
  assert.ok(after.composerBottom <= 391, `回复后输入区仍不能被顶出横屏视口，实际 bottom=${after.composerBottom}`);
  assert.ok(after.msgHeight > 0 && after.msgHeight < 390, `单条短回复不该占满整个 390px 横屏高度，实际 ${after.msgHeight}px`);
});

test('读屏：状态行会播报，流式期间正文不逐字插播', { skip, timeout: 90_000 }, async (t) => {
  // 上游卡住，好观察「正在生成」这个中间态
  const gates = [];
  const http = await import('node:http');
  const { once } = await import('node:events');
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    const g = gate();
    gates.push(g);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    await g.opened;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '回答好了。' } }] })}\n\n`);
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
  const { page } = await openPage(t, bot, { width: 390, height: 844 });

  const hint = await page.$eval('#hintText', (el) => ({
    role: el.getAttribute('role'),
    live: el.getAttribute('aria-live'),
  }));
  assert.deepEqual(hint, { role: 'status', live: 'polite' }, '状态行要能被播报');

  await page.fill('#input', '问一句');
  await page.click('#btnSend');
  await waitFor(async () => (await page.$eval('#hintText', (el) => el.textContent)) === '正在生成…', {
    what: '状态文字切到「正在生成」',
  });
  assert.equal(await page.$eval('#messages', (el) => el.getAttribute('aria-busy')), 'true', '流式期间要标 busy');

  await waitFor(() => gates.length === 1, { what: '上游收到这一轮' });
  gates[0].release();
  await page.waitForSelector('.msg.assistant .prose p', { timeout: 30_000 });
  await waitFor(async () => (await page.$eval('#messages', (el) => el.getAttribute('aria-busy'))) === 'false', {
    what: '答完解除 busy',
  });
});

test('首屏骨架：加载时有东西可看，画出消息后自己消失', { skip, timeout: 60_000 }, async (t) => {
  const bot = await bootBot(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  await context.addInitScript((token) => localStorage.setItem('ds.token', token), TOKEN);
  const page = await context.newPage();

  // 把入口脚本卡住：此刻 DOM 里应当已经有骨架（不是白屏）。
  // 用「拦住 → 断言 → 放行」而不是 sleep 几百毫秒，慢机器上才不 flaky。
  let letThrough;
  const hold = new Promise((resolve) => { letThrough = resolve; });
  // 注意脚本是带版本号请求的（/app.js?v=xxx），glob 写 '**/app.js' 匹配不到——
  // 这里自己判一次，顺便把这条坑记下来
  await page.route('**/*', async (route) => {
    if (!route.request().url().includes('/app.js')) return route.continue();
    await hold;
    await route.continue();
  });

  const nav = page.goto(bot.base, { waitUntil: 'commit' });
  await page.waitForSelector('.boot-skeleton');
  const lines = await page.$$eval('.boot-skeleton .boot-line', (els) => els.length);
  assert.ok(lines >= 3, `骨架要有几行占位，实际 ${lines}`);
  // 外壳是静态 HTML（#input 一直在），能证明「还没启动」的是骨架本身还在——
  // app.js 一跑起来，渲染层就会把 #messages 整块换掉
  await page.waitForTimeout(300);
  assert.equal((await page.$$('.boot-skeleton')).length, 1, '入口脚本被拦住时骨架必须还在');

  letThrough();
  await nav;
  await page.waitForSelector('#input');
  await waitFor(async () => (await page.$$('.boot-skeleton')).length === 0, { what: '启动后骨架消失' });
});

test('键盘焦点看得见；次要文字对比度过线', { skip, timeout: 60_000 }, async (t) => {
  const bot = await bootBot(t);
  const { page } = await openPage(t, bot, { width: 1100, height: 800 });

  await page.focus('#btnCollapse');
  const ring = await page.$eval('#btnCollapse', (el) => {
    const cs = getComputedStyle(el);
    return { width: cs.outlineWidth, style: cs.outlineStyle, color: cs.outlineColor };
  });
  assert.equal(ring.style, 'solid', `聚焦时要有可见轮廓，实际 ${JSON.stringify(ring)}`);
  assert.equal(ring.width, '2px');

  // WCAG 对比度：正文/次要/弱化三级文字对背景都要 >= 4.5（正常字号）
  const ratios = await page.evaluate(() => {
    const parse = (color) => {
      const m = color.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const [r, g, b, a = '1'] = m[1].split(',').map((x) => parseFloat(x));
      return { r, g, b, a };
    };
    const lum = ({ r, g, b }) => {
      const f = (v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const ratio = (fg, bg) => {
      const a = lum(fg);
      const b = lum(bg);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };
    const bg = parse(getComputedStyle(document.body).backgroundColor);
    const probe = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const fg = parse(getComputedStyle(el).color);
      return { selector, ratio: Number(ratio(fg, bg).toFixed(2)) };
    };
    return [probe('#hintText'), probe('.composer-hint'), probe('.model-pick select')].filter(Boolean);
  });
  assert.equal(ratios.length, 3, '三个对比度探针选择器必须全部命中，不能因改名而静默跳过');
  for (const { selector, ratio } of ratios) {
    assert.ok(ratio >= 4.5, `${selector} 对比度只有 ${ratio}，低于 4.5`);
  }
});
