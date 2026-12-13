/**
 * 数据备份 UI（设置面板里的「导出全部数据 / 从备份导入」）。
 *
 * 接口本来就有一对（/api/export、/api/import），但以前只能 curl——手机上搬不走数据。
 * 这里测的是界面那一层：
 *   - 浏览器：点导出确实产生一个 workbot-backup-*.json 下载，内容是完整备份；
 *   - 安卓壳（WebView 里 blob 下载静默失败）：退回剪贴板，并明确告诉用户东西在哪；
 *   - 导入：选文件 → 会话出现在列表里 → 重复导入不产生重复（按 id 去重）；
 *   - 坏文件：不是 JSON / 没有 sessions 字段 → 给一句人话错误，不动现有数据。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TOKEN, startChatbot, startFakeHermes, streamText, sseEvents, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright）';

async function setup(t) {
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, `回答 ${i}：内容。`));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  return { hermes, bot };
}

async function openSettings(page) {
  // 手机上设置入口在侧栏抽屉里，得先把抽屉拉出来
  await page.click('#btnMenu');
  await page.waitForSelector('#app.mobile-open');
  await page.click('#btnSettings');
  await page.click('[data-settings-tab="data"]');
  await page.waitForSelector('#btnExport', { state: 'visible' });
}

async function newPage(t, bot, initScript = null) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN', acceptDownloads: true });
  await context.addInitScript((token) => { localStorage.setItem('ds.token', token); }, TOKEN);
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(bot.base);
  await page.waitForSelector('#input');
  return { page, errors };
}

test('导出：浏览器里落到一个 workbot-backup-*.json，内容是全量备份', { skip, timeout: 90_000 }, async (t) => {
  const { bot } = await setup(t);
  const events = await sseEvents(await bot.chat({ message: '随便聊聊', deep: true }));
  const sessionId = events.find((e) => e.type === 'session').sessionId;

  const { page, errors } = await newPage(t, bot);
  await openSettings(page);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btnExport'),
  ]);
  assert.match(download.suggestedFilename(), /^workbot-backup-\d{8}-\d{4}\.json$/);

  const file = join(await mkdtemp(join(tmpdir(), 'workbot-export-')), 'b.json');
  await download.saveAs(file);
  const parsed = JSON.parse(await readFile(file, 'utf8'));
  assert.ok(Array.isArray(parsed.sessions));
  assert.deepEqual(parsed.sessions.map((s) => s.id), [sessionId]);
  assert.ok(Array.isArray(parsed.surfaces), '工作台要一起带走，否则导入回来是半个产品');
  assert.match(await page.textContent('#toast'), /已导出 1 个对话/);
  assert.deepEqual(errors, []);
});

test('导出（安卓壳）：不去下载，改为复制到剪贴板并说明去处', { skip, timeout: 90_000 }, async (t) => {
  const { bot } = await setup(t);
  await sseEvents(await bot.chat({ message: '随便聊聊', deep: true }));

  const { page } = await newPage(t, bot, () => {
    window.__copied = null;
    window.AndroidBridge = {
      copyText: (text) => { window.__copied = text; },
      getVersionName: () => '9.9.9-test',
    };
  });
  await openSettings(page);
  // 壳内不该产生下载事件：没网盘、没下载栏，用户只会看到一个没反应的按钮
  let downloaded = false;
  page.on('download', () => { downloaded = true; });
  await page.click('#btnExport');
  await page.waitForFunction(() => typeof window.__copied === 'string' && window.__copied.length > 10);

  const copied = await page.evaluate(() => window.__copied);
  const parsed = JSON.parse(copied);
  assert.ok(Array.isArray(parsed.sessions) && parsed.sessions.length === 1);
  assert.match(await page.textContent('#toast'), /剪贴板/);
  assert.equal(downloaded, false);
});

test('导入：会话回到列表；同一个文件再导一次不重复；坏文件给一句人话', { skip, timeout: 120_000 }, async (t) => {
  const { bot } = await setup(t);
  const dir = await mkdtemp(join(tmpdir(), 'workbot-import-'));

  // 造一份备份：一段真实对话导出出来
  const events = await sseEvents(await bot.chat({ message: '要被导走的对话', deep: true }));
  const sessionId = events.find((e) => e.type === 'session').sessionId;
  const backup = await bot.exportAll();
  assert.equal(backup.sessions.length, 1);
  const goodFile = join(dir, 'good.json');
  await writeFile(goodFile, JSON.stringify(backup));

  // 从服务端删掉这条会话，模拟「换了一台干净的机器」
  const del = await fetch(`${bot.base}/api/sessions/${sessionId}`, { method: 'DELETE', headers: bot.headers });
  assert.equal(del.status, 200);
  const list = await fetch(`${bot.base}/api/sessions`, { headers: bot.headers }).then((r) => r.json());
  assert.equal(list.sessions.length, 0);

  const { page, errors } = await newPage(t, bot);
  await openSettings(page);

  await page.setInputFiles('#importFile', goodFile);
  await page.waitForFunction(() => /导入完成/.test(document.querySelector('#toast')?.textContent || ''));
  assert.match(await page.textContent('#toast'), /新增 1 个对话/);
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.session-item').length === 1), { what: '导入的会话出现在列表' });
  assert.equal(await page.getAttribute('.session-item', 'data-id'), sessionId);

  // 再导一次：按 id 去重，不产生重复
  await page.setInputFiles('#importFile', goodFile);
  await page.waitForFunction(() => /新增 0 个对话/.test(document.querySelector('#toast')?.textContent || ''));
  assert.match(await page.textContent('#toast'), /跳过 1 个/);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.session-item').length), 1);

  // 坏文件：不是 JSON
  const badFile = join(dir, 'bad.json');
  await writeFile(badFile, '{ 这不是 json');
  await page.setInputFiles('#importFile', badFile);
  await page.waitForFunction(() => /导入失败/.test(document.querySelector('#toast')?.textContent || ''));
  assert.match(await page.textContent('#toast'), /不是有效的 JSON/);

  // 坏文件：合法 JSON 但不是本产品的备份
  const wrongFile = join(dir, 'wrong.json');
  await writeFile(wrongFile, JSON.stringify({ hello: 'world' }));
  await page.setInputFiles('#importFile', wrongFile);
  await page.waitForFunction(() => /导入失败/.test(document.querySelector('#toast')?.textContent || ''));
  assert.match(await page.textContent('#toast'), /sessions 字段/);

  // 现有数据没被坏文件动过
  const after = await fetch(`${bot.base}/api/sessions`, { headers: bot.headers }).then((r) => r.json());
  assert.deepEqual(after.sessions.map((s) => s.id), [sessionId]);
  assert.deepEqual(errors, []);
});
