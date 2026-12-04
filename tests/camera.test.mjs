/**
 * 拍照直传（手机）。
 *
 * 背景：壳侧（NativeBridge.java）一直有 `takePhoto` / `pickFile`，回调走
 * `window.__nativeResolve(...)`——但**页面侧从来没实现过这个函数**，
 * 整条原生通路等于死的：壳拍完照喊一个不存在的函数，什么也不会发生。
 *
 * 验收：
 *   - 壳内点「拍照」走原生相机，payload 变 File，进附件条并上传；
 *   - 大文件走分块（readChunk），拼回来字节数对得上，临时文件被删；
 *   - 用户取消不弹错误；老壳没有 takePhoto 时退回 `<input capture>`；
 *   - 浏览器（触屏）点相机弹文件选择器——桌面不显示这个按钮。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TOKEN, startChatbot, startFakeHermes, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright）';

/** 1x1 PNG：能过 canvas 压缩，也够小 */
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** 假 DeepSeek：只实现 POST /files，记录每次收到的字节数 */
async function startUploadSink(t) {
  const uploads = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    if (req.url.startsWith('/files') && req.method === 'POST') {
      uploads.push(raw.length);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `file-${uploads.length}`, object: 'file' }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${server.address().port}`, uploads };
}

async function open(t, { init = null, arg = null, mobile = true } = {}) {
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好的。' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  const sink = await startUploadSink(t);
  const bot = await startChatbot(t, { hermesUrl: hermes.url, env: { DEEPSEEK_BASE_URL: sink.url } });

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext(mobile
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN' }
    : { viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
  await context.addInitScript((token) => localStorage.setItem('ds.token', token), TOKEN);
  // 注意 addInitScript 的第二个参数才是注入函数的入参——漏传的话函数里全是 undefined，
  // 表现是「点了没反应」（我就是这么被坑了一次）
  if (init) await context.addInitScript(init, arg);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(bot.base);
  await page.waitForSelector('#input');
  return { page, errors, sink };
}

const chips = (page) => page.evaluate(() => [...document.querySelectorAll('#attachStrip .chip')].map((c) => ({
  name: c.querySelector('.c-name')?.textContent || '',
  size: c.querySelector('.c-size')?.textContent || '',
  error: c.classList.contains('is-error'),
})));

test('「+」在触屏上先给选项，桌面上直接开文件框', { skip, timeout: 90_000 }, async (t) => {
  const touch = await open(t);
  assert.equal(await touch.page.isVisible('#attachMenu'), false, '菜单默认关着');
  await touch.page.click('#btnAttach');
  await touch.page.waitForSelector('#attachMenu:not([hidden])');
  assert.equal(await touch.page.isVisible('#attachMenuCamera'), true, '手机上要能拍照');
  assert.equal(await touch.page.isVisible('#attachMenuFile'), true, '也能选文件');
  // 再点一次收起；点别处也收起
  await touch.page.click('#btnAttach');
  await touch.page.waitForSelector('#attachMenu', { state: 'hidden' });
  await touch.page.click('#btnAttach');
  await touch.page.waitForSelector('#attachMenu:not([hidden])');
  await touch.page.click('#input');
  await touch.page.waitForSelector('#attachMenu', { state: 'hidden' });

  // 桌面：没有相机，不该多一层菜单，直接弹文件框
  const desktop = await open(t, { mobile: false });
  const [chooser] = await Promise.all([
    desktop.page.waitForEvent('filechooser'),
    desktop.page.click('#btnAttach'),
  ]);
  assert.equal(chooser.isMultiple(), true, '桌面还是多选');
  assert.equal(await desktop.page.isVisible('#attachMenu'), false, '桌面上不该弹菜单');
});

test('壳内拍照：原生相机结果进附件条并上传', { skip, timeout: 90_000 }, async (t) => {
  const { page, errors, sink } = await open(t, { arg: PNG_1PX, init: (png) => {
    window.__photoCalls = 0;
    window.AndroidBridge = {
      getVersionName: () => '9.9.9-test',
      takePhoto: (cb) => {
        window.__photoCalls += 1;
        // 壳侧是异步的（读文件 + base64），必须等回调，不能同步返回
        setTimeout(() => window.__nativeResolve(cb, {
          ok: true,
          payloads: [{ name: 'photo_1.jpg', mime: 'image/png', size: 68, data: png, chunked: false }],
        }), 30);
      },
    };
  } });

  await waitFor(() => page.evaluate(() => typeof window.__nativeResolve === 'function'), { what: '页面注册了壳回调入口' });

  await page.click('#btnAttach');
  await page.click('#attachMenuCamera');
  await waitFor(async () => (await chips(page)).length === 1, { what: '照片进附件条' });
  const [chip] = await chips(page);
  assert.equal(chip.name, 'photo_1.jpg');
  assert.equal(chip.error, false, '上传不该失败');

  await waitFor(() => sink.uploads.length === 1, { what: '转发到上传接口' });
  assert.equal(await page.evaluate(() => window.__photoCalls), 1, '点一次只调一次相机');
  assert.deepEqual(errors, []);
});

test('壳内大图：分块读回来拼成一个文件，临时文件删掉', { skip, timeout: 120_000 }, async (t) => {
  const SIZE = 5 * 1024 * 1024;   // > 4MB 才会分两块
  const { page, errors, sink } = await open(t, { arg: SIZE, init: (size) => {
    window.__readCalls = [];
    window.__tempDeleted = false;
    window.AndroidBridge = {
      takePhoto: (cb) => setTimeout(() => window.__nativeResolve(cb, {
        ok: true,
        payloads: [{ name: 'big.jpg', mime: 'image/jpeg', size, path: '/files/uploads/big.jpg', chunked: true }],
      }), 20),
      readChunk: (path, offset, length) => {
        window.__readCalls.push([offset, length]);
        const n = Math.min(length, size - offset);
        const bytes = new Uint8Array(n).fill(7);
        let s = '';
        for (let i = 0; i < n; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(s);
      },
      deleteTemp: () => { window.__tempDeleted = true; },
    };
  } });

  await page.click('#btnAttach');
  await page.click('#attachMenuCamera');
  await waitFor(() => sink.uploads.length === 1, { timeout: 60_000, what: '大图上传完成' });

  // 上传到服务端的字节数应当就是原图大小（multipart 再多几百字节信封）
  const uploaded = sink.uploads[0];
  assert.ok(Math.abs(uploaded - SIZE) < 2048, `上传字节数不对：${uploaded} vs ${SIZE}`);

  const calls = await page.evaluate(() => window.__readCalls);
  assert.equal(calls.length, 2, '5MB / 4MB 分块 = 两块');
  assert.deepEqual(calls[0], [0, 4 * 1024 * 1024]);
  assert.equal(await page.evaluate(() => window.__tempDeleted), true, '读完要删临时文件，不然壳里越攒越多');
  assert.deepEqual(errors, []);
});

test('用户取消不弹错误；老壳没有 takePhoto 时退回文件选择器', { skip, timeout: 90_000 }, async (t) => {
  // 取消
  const cancelled = await open(t, { init: () => {
    window.AndroidBridge = {
      takePhoto: (cb) => setTimeout(() => window.__nativeResolve(cb, { ok: false, error: '已取消' }), 20),
    };
  } });
  await cancelled.page.click('#btnAttach');
  await cancelled.page.click('#attachMenuCamera');
  await cancelled.page.waitForTimeout(600);
  assert.deepEqual(await chips(cancelled.page), [], '取消后不该留下空附件');
  const toastText = await cancelled.page.evaluate(() => document.querySelector('#toast')?.textContent || '');
  assert.doesNotMatch(toastText, /相机打不开/, '取消是正常操作，不该报错');

  // 老壳：只有 copyText，没有 takePhoto → 退回 <input capture>
  const legacy = await open(t, { init: () => {
    window.AndroidBridge = { copyText: () => {} };
  } });
  await legacy.page.click('#btnAttach');
  const [chooser] = await Promise.all([
    legacy.page.waitForEvent('filechooser'),
    legacy.page.click('#attachMenuCamera'),
  ]);
  assert.equal(chooser.isMultiple(), false, '拍照一次只该选一张');

  // 浏览器里选一张图 → 进附件条并上传
  const dir = await mkdtemp(join(tmpdir(), 'camera-'));
  const png = join(dir, 'from-gallery.png');
  await writeFile(png, Buffer.from(PNG_1PX, 'base64'));
  await chooser.setFiles(png);
  await waitFor(async () => (await chips(legacy.page)).length === 1, { what: '选图后进附件条' });
  await waitFor(() => legacy.sink.uploads.length === 1, { what: '图片上传完成' });
});
