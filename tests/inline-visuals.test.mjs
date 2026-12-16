import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { renderMarkdown, sanitizeSvg } from '../public/markdown.js';
import { TOKEN, startChatbot } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright）';

test('inline visuals unit: sanitizeSvg allows safe diagrams, scopes IDs & blocks XSS vectors', () => {
  const safeDiagram = `<svg viewBox="0 0 640 200" xmlns="http://www.w3.org/2000/svg">
    <title>Web 请求链路</title>
    <defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#888"/></marker></defs>
    <rect x="20" y="40" width="160" height="72" rx="16" fill="#23252a" stroke="#3f434c"/>
    <text x="100" y="74" text-anchor="middle" fill="#f4f4f5" font-size="14">浏览器发请求</text>
    <line x1="180" y1="76" x2="260" y2="76" stroke="#888" marker-end="url(#arr)"/>
  </svg>`;

  const a = sanitizeSvg(safeDiagram);
  const b = sanitizeSvg(safeDiagram);
  assert.ok(a && b, '合法 SVG 应通过净化');
  assert.equal(a.title, 'Web 请求链路');
  assert.notEqual(a.svg, b.svg, '连续渲染两个同 ID SVG 时局部 id 必须带唯一作用域前缀，避免相互污染');
  assert.match(a.svg, /marker-end="url\(#ksvg[a-z0-9]+_arr\)"/, 'url(#id) 引用必须同步改写为带作用域前缀');

  // 危险载荷全部拒收
  assert.equal(sanitizeSvg('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>'), null);
  assert.equal(sanitizeSvg('<svg viewBox="0 0 10 10" onload="alert(1)"><rect width="10" height="10"/></svg>'), null);
  assert.equal(sanitizeSvg('<svg viewBox="0 0 10 10"><foreignObject><body>xss</body></foreignObject></svg>'), null);
  assert.equal(sanitizeSvg('<svg viewBox="0 0 10 10"><use href="https://evil.example/x.svg#a"/></svg>'), null);
  assert.equal(sanitizeSvg('<svg viewBox="0 0 10 10"><path fill="url(https://evil.example/p)"/></svg>'), null);
});

test('inline visuals unit: renderMarkdown upgrades svg fences & standalone images into rich figures', () => {
  // 流式未闭合 svg 显示加载占位
  const streamingHtml = renderMarkdown('先看链路图：\n```svg\n<svg viewBox="0 0 100 40"><rect');
  assert.match(streamingHtml, /svg-card is-streaming/);
  assert.match(streamingHtml, /正在绘制矢量图示/);

  // 闭合 svg 渲染为带工具栏的矢量图卡 + 紧随斜体图注
  const closedHtml = renderMarkdown(
    '```svg\n<svg viewBox="0 0 200 80"><rect x="10" y="10" width="80" height="40" rx="8"/></svg>\n```\n*六步请求链路示意*'
  );
  assert.match(closedHtml, /class="svg-card"/);
  assert.match(closedHtml, /svg-toggle-src/);
  assert.match(closedHtml, /svg-copy/);
  assert.match(closedHtml, /svg-download/);
  assert.match(closedHtml, /六步请求链路示意/);

  // 独立网页配图渲染为引用卡片，解析来源并带 no-referrer
  const figHtml = renderMarkdown(
    '![SWE-agent 的 ACI 专用接口 | 来源: Medium](https://miro.medium.com/v2/aci.png)\n\n正文继续。'
  );
  assert.match(figHtml, /class="md-figure"/);
  assert.match(figHtml, /referrerpolicy="no-referrer"/);
  assert.match(figHtml, /SWE-agent 的 ACI 专用接口/);
  assert.match(figHtml, /来源：Medium/);
});

test('inline visuals Playwright E2E: render SVG diagram + web image figure, toggle source, lightbox & broken image fallback', { skip, timeout: 60_000 }, async (t) => {

  // 一张本地内联 data-url PNG 用于验证正常配图渲染，一个必定 404 的 URL 用于验证裂图自动降级
  const okDataImg = 'data:image/svg+xml;base64,' + Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="520" height="180" viewBox="0 0 520 180">' +
    '<rect width="520" height="180" rx="12" fill="#f8fafc"/>' +
    '<rect x="28" y="54" width="120" height="72" rx="14" fill="#dbeafe" stroke="#3b82f6" stroke-width="2"/>' +
    '<text x="88" y="96" text-anchor="middle" font-size="14" fill="#1e3a8a" font-family="sans-serif">LM Agent</text>' +
    '<rect x="198" y="34" width="150" height="112" rx="14" fill="#ffffff" stroke="#94a3b8" stroke-width="1.5"/>' +
    '<text x="273" y="84" text-anchor="middle" font-size="13" fill="#0f172a" font-family="sans-serif">ACI 翻译层</text>' +
    '<text x="273" y="108" text-anchor="middle" font-size="11" fill="#64748b" font-family="sans-serif">结构化原语与护栏</text>' +
    '<rect x="394" y="54" width="102" height="72" rx="14" fill="#ffedd5" stroke="#ea580c" stroke-width="2"/>' +
    '<text x="445" y="96" text-anchor="middle" font-size="14" fill="#9a3412" font-family="sans-serif">Computer</text>' +
    '<path d="M148 90 H196 M348 90 H392" stroke="#64748b" stroke-width="2"/>' +
    '</svg>'
  ).toString('base64');

  const replyMd = [
    '拿你最熟的场景串一遍——你发出一句话到首字吐出，就是这 6 个环节：',
    '',
    '```svg',
    '<svg viewBox="0 0 680 220" xmlns="http://www.w3.org/2000/svg">',
    '  <title>Web 请求六步链路</title>',
    '  <defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,1 L9,5 L0,9 z" fill="#71717a"/></marker></defs>',
    '  <rect x="20" y="20" width="180" height="70" rx="35" fill="#23252a" stroke="#3f434c" stroke-width="1.2"/>',
    '  <text x="110" y="51" text-anchor="middle" fill="#f4f4f5" font-size="14" font-weight="600">浏览器发请求</text>',
    '  <text x="110" y="71" text-anchor="middle" fill="#a1a1aa" font-size="11">HTTP · TLS · 跨域</text>',
    '  <line x1="204" y1="55" x2="246" y2="55" stroke="#71717a" stroke-dasharray="3 3" marker-end="url(#arrow)"/>',
    '  <rect x="250" y="20" width="180" height="70" rx="35" fill="#23252a" stroke="#3f434c" stroke-width="1.2"/>',
    '  <text x="340" y="51" text-anchor="middle" fill="#f4f4f5" font-size="14" font-weight="600">网络可靠传输</text>',
    '  <text x="340" y="71" text-anchor="middle" fill="#a1a1aa" font-size="11">TCP 握手 · 拆包</text>',
    '  <line x1="434" y1="55" x2="476" y2="55" stroke="#71717a" stroke-dasharray="3 3" marker-end="url(#arrow)"/>',
    '  <rect x="480" y="20" width="180" height="70" rx="35" fill="#23252a" stroke="#3f434c" stroke-width="1.2"/>',
    '  <text x="570" y="51" text-anchor="middle" fill="#f4f4f5" font-size="14" font-weight="600">Nginx 入口网关</text>',
    '  <text x="570" y="71" text-anchor="middle" fill="#a1a1aa" font-size="11">反向代理 · 负载均衡</text>',
    '  <line x1="570" y1="94" x2="570" y2="126" stroke="#71717a" stroke-dasharray="3 3" marker-end="url(#arrow)"/>',
    '  <rect x="480" y="130" width="180" height="70" rx="35" fill="#172554" stroke="#60a5fa" stroke-width="1.5"/>',
    '  <text x="570" y="161" text-anchor="middle" fill="#eff6ff" font-size="14" font-weight="600">后端接请求</text>',
    '  <text x="570" y="181" text-anchor="middle" fill="#93c5fd" font-size="11">Socket · epoll · 异步</text>',
    '  <line x1="476" y1="165" x2="434" y2="165" stroke="#71717a" stroke-dasharray="3 3" marker-end="url(#arrow)"/>',
    '  <rect x="250" y="130" width="180" height="70" rx="35" fill="#23252a" stroke="#3f434c" stroke-width="1.2"/>',
    '  <text x="340" y="161" text-anchor="middle" fill="#f4f4f5" font-size="14" font-weight="600">调内部微服务</text>',
    '  <text x="340" y="181" text-anchor="middle" fill="#a1a1aa" font-size="11">gRPC · 连接池 · 幂等</text>',
    '  <line x1="246" y1="165" x2="204" y2="165" stroke="#71717a" stroke-dasharray="3 3" marker-end="url(#arrow)"/>',
    '  <rect x="20" y="130" width="180" height="70" rx="35" fill="#23252a" stroke="#3f434c" stroke-width="1.2"/>',
    '  <text x="110" y="161" text-anchor="middle" fill="#f4f4f5" font-size="14" font-weight="600">流式吐回前端</text>',
    '  <text x="110" y="181" text-anchor="middle" fill="#a1a1aa" font-size="11">SSE 推送 · 四次挥手</text>',
    '  <script>window.__xss = true;</script>',
    '</svg>',
    '```',
    '',
    `![SWE-agent 的 ACI 专用接口 | 来源: Medium](${okDataImg})`,
    '',
    '![外链不可达降级验证 | 来源: Example](http://127.0.0.1:1/nonexistent-image.png)',
  ].join('\n');

  const ds = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyMd } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  ds.listen(0, '127.0.0.1');
  await once(ds, 'listening');
  t.after(() => ds.close());
  const dsPort = ds.address().port;

  const bot = await startChatbot(t, {
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${dsPort}`, DEEPSEEK_API_KEY: 'sk-test-visual' },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1120, height: 860 } });
  const page = await context.newPage();
  await page.addInitScript((tok) => {
    localStorage.setItem('ds.token', tok);
    localStorage.setItem('ds.theme', 'dark');
  }, TOKEN);
  await page.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.welcome');
  await page.fill('#input', '用图示串一下 Web 请求和 ACI 架构');
  await page.click('#btnSend');

  await page.waitForSelector('.svg-card svg');
  await page.waitForSelector('.md-figure img');
  await page.waitForSelector('.md-figure.is-broken .md-figure-fallback', { timeout: 6000 });

  // 确认 XSS 脚本已被彻底剥离未执行
  const xssRan = await page.evaluate(() => !!(window).__xss || !!document.querySelector('.svg-card script'));
  assert.equal(xssRan, false, 'SVG 内 script 标签必须被彻底剥离且不执行');

  // 切换查看 SVG 源码再切回
  await page.click('.svg-toggle-src');
  assert.equal(await page.isVisible('.svg-src-pre'), true);
  await page.click('.svg-toggle-src');
  assert.equal(await page.isVisible('.svg-canvas'), true);

  // 点击放大灯箱并用 Esc 关闭
  await page.click('.svg-zoom');
  await page.waitForSelector('.media-lightbox');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.media-lightbox', { state: 'detached' });

  // 顺手保存一张截图供视觉自查
  if (process.env.SAVE_VISUAL_SHOT) {
    await page.screenshot({ path: process.env.SAVE_VISUAL_SHOT, fullPage: false });
  }
});
