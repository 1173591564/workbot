/**
 * 安卓端（WebView 壳）适配巡查：用移动视口 + 模拟的 AndroidBridge 跑一遍真实前端，
 * 把每个界面截下来，顺便断言壳的契约（setTheme / safearea / __handleBack / __flushStorage）。
 *
 * 用法：node scripts/android-shoot.mjs [baseUrl]（SHOTS_DIR 可指定截图目录）
 *   不给 baseUrl 就自己起 mock-deepseek + 假 hermes + 真 server.js。
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ROOT = join(import.meta.dirname, '..');
const SHOTS = process.env.SHOTS_DIR || join(ROOT, 'shots', 'android');
const TOKEN = 'android-token';

const SURFACE = {
  title: '差旅预算',
  components: [
    { id: 'root', type: 'Column', children: ['h', 'city', 'nights', 'note', 'go'] },
    { id: 'h', type: 'Heading', text: '差旅预算' },
    { id: 'city', type: 'Select', label: '目的地', bind: '/city', options: [{ label: '东京', value: 'tokyo' }, { label: '大阪', value: 'osaka' }] },
    { id: 'nights', type: 'TextField', label: '住几晚', bind: '/nights' },
    { id: 'note', type: 'TextArea', label: '备注', bind: '/note' },
    { id: 'go', type: 'Button', label: '算一下', action: 'calc', context: {}, variant: 'primary' },
  ],
  data: { city: 'tokyo', nights: '3', note: '' },
};
const DEEP_REPLY = `先按东京给了个草稿，改完点「算一下」。\n\n\`\`\`surface\n${JSON.stringify(SURFACE)}\n\`\`\`\n\n细节可参考[官方价格页](https://example.com/prices)。`;

const cleanups = [];
const t = { after: (fn) => cleanups.push(fn) };

async function freePort() {
  const srv = http.createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const port = srv.address().port;
  srv.close();
  await once(srv, 'close');
  return port;
}

async function startMockDeepseek() {
  const port = await freePort();
  const proc = spawn(process.execPath, [join(ROOT, 'tests/mock-deepseek.mjs')], {
    env: { ...process.env, MOCK_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', (c) => { out += c; if (/\[mock\] listening/.test(out)) resolve(); });
    proc.stderr.on('data', (c) => { out += c; });
    proc.once('exit', () => reject(new Error(`mock exit: ${out.slice(-400)}`)));
    setTimeout(() => reject(new Error(`mock timeout: ${out.slice(-400)}`)), 10_000);
  });
  cleanups.push(() => proc.kill('SIGKILL'));
  return `http://127.0.0.1:${port}`;
}

async function startHermes() {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const mid = Math.ceil(DEEP_REPLY.length / 2);
    for (const piece of [DEEP_REPLY.slice(0, mid), DEEP_REPLY.slice(mid)]) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function startServer({ baseUrl, hermesUrl }) {
  const dir = await mkdtemp(join(tmpdir(), 'android-shoot-'));
  for (const f of ['server.js', 'lib', 'public']) await cp(join(ROOT, f), join(dir, f), { recursive: true });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', AUTH_TOKEN: TOKEN, DEEPSEEK_API_KEY: 'fake',
           DEEPSEEK_BASE_URL: baseUrl, HERMES_API_KEY: 'fake', HERMES_URL: hermesUrl },
  });
  const base = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (c) => { out += c; const m = /http:\/\/localhost:(\d+)/.exec(out); if (m) resolve(`http://127.0.0.1:${m[1]}`); });
    child.stderr.on('data', (c) => { out += c; });
    child.once('exit', () => reject(new Error(`server exit: ${out.slice(-600)}`)));
  });
  cleanups.push(async () => { child.kill('SIGTERM'); await once(child, 'exit').catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  return base;
}

const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/125.0.0.0 Mobile Safari/537.36 DeepSeekChat/1.0';

async function open(browser, base) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'zh-CN', userAgent: ANDROID_UA,
  });
  await ctx.addInitScript((token) => {
    localStorage.setItem('ds.token', token);
    // 壳注入的 JS 接口（与 android-app/NativeBridge.java 暴露的一致）
    window.__bridgeCalls = [];
    window.AndroidBridge = {
      setTheme(t) { window.__bridgeCalls.push(['setTheme', t]); },
      openUrl(u) { window.__bridgeCalls.push(['openUrl', u]); },
      copyText(t) { window.__bridgeCalls.push(['copyText', t]); },
      getVersionName() { return '1.4.0'; },
      pickFile() {}, takePhoto() {}, readChunk() { return ''; }, deleteTemp() {},
    };
  }, TOKEN);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push(m.text()); });
  await page.goto(base);
  await page.waitForSelector('#input');
  await page.waitForTimeout(200);
  return { ctx, page, errors };
}

const shot = (page, name) => page.screenshot({ path: join(SHOTS, `${name}.png`) });

await mkdir(SHOTS, { recursive: true });
const baseUrl = process.argv[2] || null;
let server = baseUrl;
const browser = await chromium.launch();
const report = {};
try {
  if (!server) server = await startServer({ baseUrl: await startMockDeepseek(), hermesUrl: await startHermes() });
  const { page, errors } = await open(browser, server);

  // 1) 首屏：顶栏必须可点（曾经的坑：空的面板标签条盖住整条顶栏）
  await shot(page, '01-welcome');
  const menuHittable = await page.evaluate(() => {
    const b = document.querySelector('#btnMenu').getBoundingClientRect();
    const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    return { tag: hit?.tagName, id: hit?.id || hit?.closest('[id]')?.id || null, isMenu: !!hit?.closest('#btnMenu') };
  });
  report.menuHittable = menuHittable;
  report.themeCallsAtBoot = await page.evaluate(() => window.__bridgeCalls.filter((c) => c[0] === 'setTheme'));
  await page.click('#btnMenu');
  await page.waitForTimeout(350);
  report.sidebarOpened = await page.evaluate(() => document.querySelector('#app').classList.contains('mobile-open'));
  await shot(page, '02-sidebar');
  await page.mouse.click(385, 500);   // 点在抽屉右侧的遮罩上（抽屉占据左侧）
  await page.waitForTimeout(300);
  report.sidebarClosed = await page.evaluate(() => !document.querySelector('#app').classList.contains('mobile-open'));

  // 2) 主题切换 → 壳必须收到 setTheme（状态栏图标/系统栏底色跟着走）
  await page.evaluate(() => { window.__bridgeCalls.length = 0; });
  await page.click('#btnTheme');
  await page.waitForTimeout(300);
  report.themeCallsAfterToggle = await page.evaluate(() => window.__bridgeCalls.filter((c) => c[0] === 'setTheme'));
  report.themeCallsAtBoot = report.themeCallsAtBoot;
  await shot(page, '07-dark');
  await page.click('#btnTheme');   // 切回浅色，后面的截图按浅色看
  await page.waitForTimeout(250);

  // 3) 退后台落盘钩子必须存在且不抛
  report.hasFlush = await page.evaluate(() => typeof window.__flushStorage);
  report.flushThrew = await page.evaluate(() => { try { window.__flushStorage?.(); return false; } catch (e) { return String(e); } });

  // 4) 设置弹层：小屏上最容易滚不动/关不掉
  await page.evaluate(() => document.querySelector('#btnSettings').click());
  await page.waitForTimeout(400);
  report.shellVersionShown = await page.evaluate(() => {
    const n = document.querySelector('#shellVersion');
    return n && !n.hidden ? n.textContent : null;
  });
  await shot(page, '08-settings');
  await page.evaluate(() => document.querySelector('#btnCloseSettings').click());
  await page.waitForTimeout(250);

  // 5) 一轮快速问答（带引用角标）
  await page.fill('#input', '帮我看看东京天气');
  await page.click('#btnSend');
  await page.waitForSelector('.msg.assistant', { timeout: 30_000 });
  await page.waitForTimeout(1200);
  await shot(page, '03-chat');

  // 6) 深度任务交付工作台 → 展开面板
  await page.evaluate(() => { document.querySelector('#btnDeep').click(); });
  await page.fill('#input', '做个差旅预算表');
  await page.click('#btnSend');
  await page.waitForSelector('.surface', { timeout: 40_000 });
  await page.waitForTimeout(800);
  await shot(page, '04-surface-inline');
  await page.click('.surface-expand');
  await page.waitForSelector('.surface.is-expanded', { timeout: 10_000 });
  await page.waitForTimeout(600);
  await shot(page, '05-surface-panel');

  // 7) 面板开着按返回键：应该关面板，而不是退出 app
  report.backWithPanel = await page.evaluate(() => window.__handleBack?.());
  await page.waitForTimeout(350);
  report.panelClosedByBack = await page.evaluate(() => !document.querySelector('#panelStrip:not([hidden])'));
  await shot(page, '06-after-back');

  // 8) 没有可关的层时才允许退出
  report.backWhenIdle = await page.evaluate(() => window.__handleBack?.());

  report.errors = errors;
  report.ok = true;
} catch (err) {
  report.ok = false;
  report.error = String(err).slice(0, 800);
} finally {
  for (const fn of cleanups.reverse()) {
    try { await fn(); } catch { /* 清理失败不算结果 */ }
  }
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
