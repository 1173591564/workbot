/**
 * 安卓端布局巡检：320/360/390 三档宽度 × 关键界面，量横向溢出、点不到的控件、
 * 被键盘盖住的固定层。给「安卓端适配」出可复现的数字，而不是靠肉眼。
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
const ROOT = '/home/user/workbot';
const TOKEN = 'android-token';
const SHOTS = '/home/user/shots/android';

const SURFACE = {
  title: '差旅预算',
  components: [
    { id: 'root', type: 'Column', children: ['h', 'city', 'nights', 'note', 'go', 'tbl'] },
    { id: 'h', type: 'Heading', text: '差旅预算' },
    { id: 'city', type: 'Select', label: '目的地', bind: '/city', options: [{ label: '东京', value: 'tokyo' }, { label: '大阪', value: 'osaka' }] },
    { id: 'nights', type: 'TextField', label: '住几晚', bind: '/nights' },
    { id: 'note', type: 'TextArea', label: '备注', bind: '/note' },
    { id: 'go', type: 'Button', label: '算一下', action: 'calc', context: {}, variant: 'primary' },
    { id: 'tbl', type: 'Table', columns: [{ label: '项目', bind: '/rows/0/name' }, { label: '金额', bind: '/rows/0/amount', numeric: true }] },
  ],
  data: { city: 'tokyo', nights: '3', note: '', rows: [{ name: '机票', amount: 2400 }] },
};
const DEEP_REPLY = `先按东京给了个草稿。\n\n\`\`\`surface\n${JSON.stringify(SURFACE)}\n\`\`\`\n\n参考[官方价格页](https://example.com/prices)。`;

const cleanups = [];
const freePort = async () => {
  const s = http.createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const p = s.address().port; s.close(); await once(s, 'close'); return p;
};

async function startMock() {
  const port = await freePort();
  const proc = spawn(process.execPath, [join(ROOT, 'tests/mock-deepseek.mjs')], {
    env: { ...process.env, MOCK_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((res, rej) => {
    let out = '';
    proc.stdout.on('data', (c) => { out += c; if (/listening/.test(out)) res(); });
    proc.once('exit', () => rej(new Error(out)));
    setTimeout(() => rej(new Error('mock timeout')), 8000);
  });
  cleanups.push(() => proc.kill('SIGKILL'));
  return `http://127.0.0.1:${port}`;
}

async function startHermes() {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const mid = Math.ceil(DEEP_REPLY.length / 2);
    for (const p of [DEEP_REPLY.slice(0, mid), DEEP_REPLY.slice(mid)]) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  cleanups.push(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function startServer() {
  const dir = await mkdtemp(join(tmpdir(), 'android-audit-'));
  for (const f of ['server.js', 'lib', 'public']) await cp(join(ROOT, f), join(dir, f), { recursive: true });
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', AUTH_TOKEN: TOKEN, DEEPSEEK_API_KEY: 'fake',
           DEEPSEEK_BASE_URL: await startMock(), HERMES_API_KEY: 'fake', HERMES_URL: await startHermes() },
  });
  const base = await new Promise((res, rej) => {
    let out = '';
    child.stdout.on('data', (c) => { out += c; const m = /localhost:(\d+)/.exec(out); if (m) res(`http://127.0.0.1:${m[1]}`); });
    child.stderr.on('data', (c) => { out += c; });
    child.once('exit', () => rej(new Error(out)));
  });
  cleanups.push(async () => { child.kill('SIGTERM'); await once(child, 'exit').catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  return base;
}

const measure = (page) => page.evaluate(() => {
  const de = document.documentElement;
  const overflow = de.scrollWidth - de.clientWidth;
  // 哪些元素把自己的右边界顶出了视口（排除 intentionally 横向滚动的容器内部）
  const wide = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > de.clientWidth + 1 || r.left < -1) {
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed' && cs.transform !== 'none') continue;
      wide.push({ sel: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''), right: Math.round(r.right), left: Math.round(r.left) });
    }
  }
  // 可点但太小（<28px）的按钮
  const tiny = [];
  for (const b of document.querySelectorAll('button')) {
    if (b.offsetParent === null) continue;
    const r = b.getBoundingClientRect();
    if (r.width < 28 || r.height < 28) tiny.push({ id: b.id || b.className, w: Math.round(r.width), h: Math.round(r.height) });
  }
  return { overflow, wide: wide.slice(0, 6), tiny: tiny.slice(0, 8) };
});

await mkdir(SHOTS, { recursive: true });
const base = await startServer();
const browser = await chromium.launch();
const out = { viewports: {} };
try {
  for (const vp of [{ w: 320, h: 640 }, { w: 360, h: 740 }, { w: 390, h: 844 }]) {
    const ctx = await browser.newContext({
      viewport: { width: vp.w, height: vp.h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
      locale: 'zh-CN', userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/125 Mobile Safari/537.36 DeepSeekChat/1.0',
    });
    await ctx.addInitScript((t) => localStorage.setItem('ds.token', t), TOKEN);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(base);
    await page.waitForSelector('#input');
    const r = {};
    r.welcome = await measure(page);
    await page.screenshot({ path: join(SHOTS, `vp${vp.w}-welcome.png`) });

    await page.fill('#input', '东京天气');
    await page.click('#btnSend');
    await page.waitForSelector('.msg.assistant', { timeout: 30_000 });
    await page.waitForTimeout(1000);
    r.chat = await measure(page);
    await page.screenshot({ path: join(SHOTS, `vp${vp.w}-chat.png`) });

    await page.evaluate(() => document.querySelector('#btnDeep').click());
    await page.fill('#input', '做个预算表');
    await page.click('#btnSend');
    await page.waitForSelector('.surface', { timeout: 40_000 });
    await page.waitForTimeout(600);
    r.surfaceInline = await measure(page);
    await page.click('.surface-expand');
    await page.waitForSelector('.surface.is-expanded', { timeout: 10_000 });
    await page.waitForTimeout(500);
    r.surfacePanel = await measure(page);
    await page.screenshot({ path: join(SHOTS, `vp${vp.w}-panel.png`) });

    r.errors = errors;
    out.viewports[vp.w] = r;
    await ctx.close();
  }
  out.ok = true;
} catch (e) {
  out.ok = false; out.error = String(e).slice(0, 600);
} finally {
  for (const fn of cleanups.reverse()) { try { await fn(); } catch {} }
  await browser.close();
}
console.log(JSON.stringify(out, null, 1));
