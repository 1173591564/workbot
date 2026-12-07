/**
 * 侧栏面板多标签的浏览器回归：工作台与参考引用页的切换、存活性、聚焦。
 *
 * 覆盖：
 *   - 深度会话(正文内联链接)：标签条双标签、切换时工作台 display:none 但 DOM 不重建、
 *     草稿与展开态跨切换存活、Esc 关面板；
 *   - 快速会话(annotations 位置化引用)：正文角标点按 → 面板打开且同号卡片高亮聚焦。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { TOKEN, startChatbot, startFakeHermes, streamText } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright）';

const SURFACE = {
  title: '资料对比',
  components: [
    { id: 'root', type: 'Column', children: ['h', 'p1', 'b1'] },
    { id: 'h', type: 'Heading', text: '资料' },
    { id: 'p1', type: 'TextArea', label: '笔记', bind: '/note' },
    { id: 'b1', type: 'Button', label: '整理', action: 'organize', context: {}, variant: 'primary' },
  ],
  data: { note: '原始笔记' },
};
/* 正文里嵌两条引用：一条 markdown 链接一条裸 URL */
const DEEP_REPLY = `整理好了。依据[官方公告](https://official.example.com/news)与后续报道。

\`\`\`surface
${JSON.stringify(SURFACE)}
\`\`\`

更多细节见 https://blog.example.com/deep-dive 这里的分析。`;

async function openPage(t, bot, { mobile = false } = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext(mobile
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN' }
    : { viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
  await context.addInitScript((token) => {
    localStorage.setItem('ds.token', token);
  }, TOKEN);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (/favicon/.test(msg.text())) return;
    errors.push(msg.text());
  });
  await page.goto(bot.base);
  await page.waitForSelector('#input');
  await page.waitForSelector('.welcome');
  return { context, page, errors };
}

test('panel tabs: workbench and references switch without rebuilding the surface', { skip, timeout: 60_000 }, async (t) => {
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, i === 0 ? DEEP_REPLY : '好的。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { page, errors } = await openPage(t, bot);

  // 深度任务交付工作台 + 正文引用
  await page.click('#btnDeep');
  await page.fill('#input', '整理这些资料');
  await page.click('#btnSend');
  await page.waitForSelector('.surface', { timeout: 30_000 });
  // 等会话重画落地(动作轮结束后的 refresh),触发器是重画时统一挂的
  await page.waitForSelector('.sources-trigger', { timeout: 30_000 });
  const triggerText = await page.textContent('.sources-trigger');
  assert.match(triggerText, /参考来源 · 2/, `内联链接要归并成触发器: ${triggerText}`);

  // 展开工作台 → 标签条双标签,工作台激活
  await page.click('.surface-expand');
  await page.waitForSelector('.surface.is-expanded');
  await page.waitForSelector('#panelStrip:not([hidden])');
  // 焦点跟着进面板——读屏用户得知道「内容换到下面这块去了」
  assert.equal(await page.evaluate(() => document.activeElement?.matches('.panel-tab.is-active')), true, '展开工作台之后焦点要落在面板当前标签上');
  const tabs = await page.$$eval('.panel-tab', (els) => els.map((e) => ({ tab: e.dataset.tab, active: e.classList.contains('is-active') })));
  assert.equal(tabs.length, 3);
  assert.match(tabs[0].tab, /^wb:sf-/, '工作台标签是实例不是页型单例');
  assert.equal(tabs[0].active, true);
  assert.deepEqual(tabs[1], { tab: 'references', active: false });
  assert.deepEqual(tabs[2], { tab: 'memory', active: false });

  // 在工作台里留草稿,验证跨切换存活
  await page.fill('.s-field[data-path="/note"] textarea', '我的草稿笔记');
  const surfaceElBefore = await page.evaluateHandle(() => document.querySelector('.surface'));

  // 切到引用页:工作台藏而不毁,卡片数据真实
  await page.click('.panel-tab[data-tab="references"]');
  await page.waitForSelector('#panelRefs:not([hidden])');
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.surface')).display), 'none');
  const cards = await page.$$eval('.refs-card', (els) => els.map((e) => ({
    num: e.querySelector('.refs-num')?.textContent,
    title: e.querySelector('.refs-title')?.textContent,
    host: e.querySelector('.refs-host')?.textContent,
    href: e.href,
  })));
  assert.equal(cards.length, 2);
  assert.equal(cards[0].num, '1');
  assert.equal(cards[0].title, '官方公告', 'markdown 链接文本当标题');
  assert.equal(cards[0].href, 'https://official.example.com/news');
  assert.equal(cards[1].num, '2');
  assert.match(cards[1].href, /blog\.example\.com\/deep-dive/);

  // 切回工作台:同一个 DOM 元素(零重建),草稿原样在
  await page.click('.panel-tab[data-tab^="wb:"]');
  await page.waitForSelector('.surface.is-expanded');
  const sameEl = await page.evaluate((before) => document.querySelector('.surface') === before, surfaceElBefore);
  assert.equal(sameEl, true, '切换标签不许重建工作台 DOM(脚本岛存活性)');
  assert.equal(await page.inputValue('.s-field[data-path="/note"] textarea'), '我的草稿笔记');

  // Esc 关整个面板：焦点在面板里，收完之后要还给把面板顶开的那张入口卡
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => {
    const strip = document.getElementById('panelStrip');
    return strip && strip.hidden && !document.querySelector('.surface.is-expanded');
  });
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('surface-expand')), true, 'Esc 收面板后焦点要回到入口卡，不能掉到 body');
  assert.deepEqual(errors, []);
});

/* 快速通道：位置化 annotations → 角标 → 点按聚焦同号卡片 */
test('citation superscript opens the panel with the matching card highlighted', { skip, timeout: 60_000 }, async (t) => {
  // 迷你版官方 SSE：正文 + 末帧 annotations（positional url_citation）
  const CONTENT = 'alpha beta gamma delta';
  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    chunk({ content: CONTENT });
    chunk({
      annotations: [
        { type: 'url_citation', url_citation: { url: 'https://one.example.com', title: '来源一', start_index: 0, end_index: 5 } },
        { type: 'url_citation', url_citation: { url: 'https://two.example.com', title: '来源二', start_index: 6, end_index: 10 } },
      ],
    }, 'stop');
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
  const { page, errors } = await openPage(t, bot);

  await page.fill('#input', '引述两句话');
  await page.click('#btnSend');
  await page.waitForSelector('.sources-trigger', { timeout: 30_000 });
  await page.waitForSelector('sup.cite');

  // 角标是打开面板的入口:键盘也得能到、能按
  const citeA11y = await page.evaluate(() => [...document.querySelectorAll('sup.cite')].map((s) => ({
    tab: s.tabIndex,
    role: s.getAttribute('role'),
    label: s.getAttribute('aria-label'),
  })));
  assert.deepEqual(citeA11y.map((c) => c.tab), [0, 0], '角标要能 Tab 到');
  assert.deepEqual(citeA11y.map((c) => c.role), ['button', 'button']);
  assert.match(citeA11y[1].label, /打开参考来源 2/);

  // 点第二个角标 → 面板引用页打开,该回答的第 2 张卡片高亮
  const sups = await page.$$('sup.cite');
  assert.equal(sups.length >= 2, true, '两条引用都要上角标');
  await sups[1].click();
  await page.waitForSelector('#panelRefs:not([hidden])');
  await page.waitForSelector('.refs-card.hit');
  const hit = await page.$eval('.refs-card.hit', (e) => ({
    num: e.querySelector('.refs-num')?.textContent,
    title: e.querySelector('.refs-title')?.textContent,
  }));
  assert.equal(hit.num, '2', '角标与卡片必须同号');
  assert.equal(hit.title, '来源二');
  const tabStates = await page.$$eval('.panel-tab', (els) => els.map((e) => ({ tab: e.dataset.tab, active: e.classList.contains('is-active') })));
  assert.deepEqual(tabStates, [
    { tab: 'references', active: true },
    { tab: 'memory', active: false },
  ], '无工作台的会话包含常驻的引用与工作记忆标签');
  // 焦点进了面板(标签条或引用页,视落点而定),不是留在正文里
  assert.equal(await page.evaluate(() => {
    const a = document.activeElement;
    return !!a && (!!a.closest('#panelStrip') || !!a.closest('#panelRefs'));
  }), true, '点角标打开面板后焦点要进面板');

  // Esc 收面板 → 焦点回到那个角标;再用键盘 Enter 打开一次,同样要还
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('panelStrip')?.hidden === true);
  assert.equal(await page.evaluate((el) => document.activeElement === el, sups[1]), true, 'Esc 之后焦点要回到触发它的角标');

  await sups[0].focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('#panelRefs:not([hidden])');
  assert.equal(await page.evaluate(() => {
    const a = document.activeElement;
    return !!a && (!!a.closest('#panelStrip') || !!a.closest('#panelRefs'));
  }), true, '键盘 Enter 也要能把焦点送进面板');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('panelStrip')?.hidden === true);
  assert.equal(await page.evaluate((el) => document.activeElement === el, sups[0]), true, '键盘打开的那次 Esc 也要把焦点还给角标');

  // 抽屉已死:DOM 里不该再出现
  assert.equal(await page.evaluate(() => !!document.getElementById('sourcesDrawer')), false);
  assert.deepEqual(errors, []);
});

/* 多轮对话多个工作台:每个都是独立标签实例,+ 菜单做全域导航 */
test('multiple workbenches in one session each get their own tab', { skip, timeout: 60_000 }, async (t) => {
  const SECOND = {
    title: '周报生成器',
    components: [
      { id: 'root', type: 'Column', children: ['h', 't1'] },
      { id: 'h', type: 'Heading', text: '周报' },
      { id: 't1', type: 'TextArea', label: '内容', bind: '/content' },
    ],
    data: { content: '周报内容' },
  };
  const replyB = `第二个好了。\n\n\`\`\`surface\n${JSON.stringify(SECOND)}\n\`\`\`\n`;
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, i === 0 ? DEEP_REPLY : replyB));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { page, errors } = await openPage(t, bot);

  // 两轮深度,两个工作台
  await page.click('#btnDeep');
  await page.fill('#input', '整理这些资料');
  await page.click('#btnSend');
  await page.waitForSelector('.surface', { timeout: 30_000 });
  await page.waitForSelector('.sources-trigger', { timeout: 30_000 });
  await page.fill('#input', '再做个周报');
  await page.click('#btnSend');
  await page.waitForFunction(() => document.querySelectorAll('.surface').length === 2, null, { timeout: 30_000 });

  // 打开第一个工作台的入口卡 → 标签实例出现
  await page.click('.surface .surface-expand');
  await page.waitForSelector('#panelStrip:not([hidden])');
  let tabs = await page.$$eval('.panel-tab', (els) => els.map((e) => ({ tab: e.dataset.tab, label: e.textContent.trim() })));
  const wbTabs = tabs.filter((x) => x.tab.startsWith('wb:'));
  assert.equal(wbTabs.length, 1, '只开过的工作台才有标签——条不是全量陈列');
  assert.match(wbTabs[0].label, /资料对比/);

  // + 菜单要列出两个工作台 + 引用页 + 工作记忆页,选第二个
  await page.click('.panel-plus');
  await page.waitForSelector('.panel-plus-menu:not([hidden])');
  const items = await page.$$eval('.panel-plus-item', (els) => els.map((e) => e.textContent.trim()));
  assert.equal(items.length, 4, `两个工作台 + 引用页 + 工作记忆页: ${items.join('|')}`);
  assert.ok(items.some((x) => x.includes('周报生成器')), '第二个工作台在菜单里');
  await page.$$eval('.panel-plus-item', (els) => els.find((e) => e.textContent.includes('周报生成器')).click());
  await page.waitForFunction(() => {
    const expanded = [...document.querySelectorAll('.surface.is-expanded')];
    return expanded.length === 1 && expanded[0].querySelector('.surface-title')?.textContent === '周报生成器';
  }, null, { timeout: 5000 });

  // 此时两个工作台标签都在,激活的是周报;资料对比被收回内联
  tabs = await page.$$eval('.panel-tab', (els) => els.map((e) => ({ tab: e.dataset.tab, active: e.classList.contains('is-active'), label: e.textContent.trim() })));
  assert.equal(tabs.filter((x) => x.tab.startsWith('wb:')).length, 2, '两个实例标签并存');
  const active = tabs.find((x) => x.active);
  assert.match(active.label, /周报生成器/);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.surface.is-expanded').length), 1, '同刻只有一个展开');
  assert.deepEqual(errors, []);
});

/* L2-3 浏览器回归：tool_start 先于正文时流式不左偏 + 长 URL/Formula 下三连同落点正序 [1][2][3] */
test('streaming web search annotations: no 2-char shift, preserves [1][2][3] order under long URL and math', { skip, timeout: 60_000 }, async (t) => {
  const longUrl = 'https://example.com/' + 'x'.repeat(420);
  const bullet1 = `- **Node.js 26.x** 详情见 [公告](${longUrl}) 与 $a + b$ 已发布`;
  const raw = `${bullet1}。\n- **Python 3.15** 已发布。`;
  const end1 = Array.from(bullet1).length;
  const end2 = Array.from(raw).length - 1;

  const upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const sendChunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    sendChunk({
      id: 'x',
      object: 'chat.completion.chunk',
      choices: [{
        index: 0,
        server_tool_event: { type: 'call_started', step: 0, call: { index: 0, action: { type: 'search', queries: ['Node.js'] } } },
        delta: {},
        finish_reason: null,
      }],
    });
    sendChunk({
      id: 'x',
      object: 'chat.completion.chunk',
      choices: [{
        index: 0,
        server_tool_event: { type: 'call_completed', step: 0, call: { index: 0, status: 'completed', sources: [] } },
        delta: {},
        finish_reason: null,
      }],
    });
    sendChunk({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: raw }, finish_reason: null }] });
    sendChunk({
      id: 'x',
      object: 'chat.completion.chunk',
      choices: [{
        index: 0,
        delta: {
          annotations: [
            { type: 'url_citation', url_citation: { url: 'https://s1.example.com', title: 'S1', start_index: 0, end_index: end1 } },
            { type: 'url_citation', url_citation: { url: 'https://s2.example.com', title: 'S2', start_index: 0, end_index: end1 } },
            { type: 'url_citation', url_citation: { url: 'https://s3.example.com', title: 'S3', start_index: 0, end_index: end1 } },
            { type: 'url_citation', url_citation: { url: 'https://s4.example.com', title: 'S4', start_index: end1, end_index: end2 } },
          ],
        },
        finish_reason: 'stop',
      }],
    });
    res.end('data: [DONE]\n\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });

  const hermes = await startFakeHermes(t, async (_e, _i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstream.address().port}` },
  });
  const { page, errors } = await openPage(t, bot);

  await page.fill('#input', '查一下版本');
  await page.click('#btnSend');
  await page.waitForSelector('.sources-trigger', { timeout: 30_000 });
  await page.waitForSelector('sup.cite');

  const checkLayout = async () => page.evaluate(() => {
    const sups = [...document.querySelectorAll('.prose sup.cite')];
    const nums = sups.map((s) => s.textContent);
    const firstLiText = document.querySelector('.prose li')?.textContent || '';
    return { nums, firstLiText };
  });

  const beforeReload = await checkLayout();
  assert.deepEqual(beforeReload.nums, ['1', '2', '3', '4'], '同落点必须按 1 2 3 正序排');
  assert.match(beforeReload.firstLiText, /已发布123。/, '流式后不能左偏 2 字');

  await page.reload();
  await page.waitForSelector('.prose sup.cite');
  const afterReload = await checkLayout();
  assert.deepEqual(afterReload.nums, ['1', '2', '3', '4']);
  assert.match(afterReload.firstLiText, /已发布123。/);
  assert.deepEqual(errors, []);
});

/* L2-4 浏览器回归：PNG 图片走 purpose=user_data 上传，不塞 base64，刷新后芯片仍标「图片」且多轮复用 file_id */
test('image upload: uses purpose=user_data without base64, preserves 图片 chip across reload and turns', { skip, timeout: 60_000 }, async (t) => {
  const uploadPurposes = [];
  const chatBodies = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    if (req.url.startsWith('/files') && req.method === 'POST') {
      const purpose = /name="purpose"\r?\n\r?\n([^\r]*)/.exec(raw.toString('latin1'))?.[1];
      uploadPurposes.push(purpose);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ id: 'file-browser-img-1', object: 'file', bytes: raw.length, filename: 'dot.png', purpose }));
    }
    if (req.url.startsWith('/chat/completions') && req.method === 'POST') {
      chatBodies.push(JSON.parse(raw.toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '看见一张红点图。' }, finish_reason: 'stop' }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    res.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });

  const hermes = await startFakeHermes(t, async (_e, _i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${upstream.address().port}` },
  });
  const { page, errors } = await openPage(t, bot);

  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  );
  await page.setInputFiles('#filePicker', { name: 'dot.png', mimeType: 'image/png', buffer: tinyPng });
  await page.waitForFunction(() => {
    const chip = document.querySelector('#attachStrip .chip');
    return chip && !chip.classList.contains('uploading');
  });

  await page.fill('#input', '这是什么颜色');
  await page.click('#btnSend');
  // 等首轮流式完全收尾（含服务端放锁与 refreshSession），避免刷新瞬间撞上首轮未释放的会话锁
  await page.waitForFunction(() => (
    document.querySelectorAll('.msg.assistant .prose p').length >= 1
    && !document.querySelector('#btnSend')?.classList.contains('stop')
  ));

  assert.deepEqual(uploadPurposes, ['user_data']);
  assert.deepEqual(chatBodies[0].messages.at(-1).content, [
    { type: 'file', file_id: 'file-browser-img-1' },
    { type: 'text', text: '这是什么颜色' },
  ]);

  // 刷新页面后芯片依然显示「图片」
  await page.reload();
  await page.waitForSelector('.msg.user .msg-files .chip .c-size');
  await page.waitForSelector('.msg.assistant .prose p');
  const chipLabel = await page.textContent('.msg.user .msg-files .chip .c-size');
  assert.equal(chipLabel, '图片');

  // 第二轮追问上游仍收到首轮的 file_id
  await page.fill('#input', '再确认一次颜色');
  await page.click('#btnSend');
  await page.waitForFunction(() => {
    const ps = [...document.querySelectorAll('.msg.assistant .prose p')];
    return ps.filter((p) => p.textContent?.includes('看见一张红点图')).length >= 2
      && !document.querySelector('#btnSend')?.classList.contains('stop');
  });
  assert.equal(chatBodies.length, 2, `第二轮应命中上游，实际请求数：${chatBodies.length}`);
  const firstUser = chatBodies[1].messages.find((m) => m.role === 'user');
  assert.deepEqual(firstUser.content, [
    { type: 'file', file_id: 'file-browser-img-1' },
    { type: 'text', text: '这是什么颜色' },
  ]);
  assert.deepEqual(errors, []);
});
