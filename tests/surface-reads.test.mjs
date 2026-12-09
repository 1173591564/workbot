/**
 * 脚本岛最小下发（沙箱方案 B）。
 *
 * 以前岛拿到的是整份 `data`：一只只会画滑块的脚本，也能读到用户简历、手机号、
 * 别的岛写进去的输入。现在按 `reads ∪ edits` 切：
 *   - 契约：reads 必须是合法路径、去重、有上限、不许碰凭据路径；
 *   - 缺省：没声明 reads 就等于只读 edits（安全默认，不是「不写就全给」）；
 *   - 切片：只带声明过的路径，路径不存在就跳过（不造空壳）；
 *   - 浏览器：岛里 Object.keys(state.data) 只有声明过的，读没声明的键会在岛头部
 *     报「未在 Script.reads 里声明」——不让它默默空白；
 *   - WORKBENCH_SCRIPT_READS=legacy 退回旧行为（线上应急开关）。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
  normalizeSurface,
  scriptReadPaths,
  sliceData,
} from '../public/surface-contract.js';
import { TOKEN, startChatbot, startFakeHermes, streamText, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright）';

const script = (extra = {}) => ({
  id: 's',
  type: 'Script',
  code: 'wb.onState(function(s){ document.body.textContent = "ok"; });',
  edits: [],
  ...extra,
});

/* ---------------- 契约 ---------------- */

test('契约：reads 的合法性与上限', () => {
  const ok = normalizeSurface({
    title: 't',
    components: [{ id: 'root', type: 'Column', children: ['s'] }, script({ reads: ['/weights', '/jobs/0/company'] })],
    data: { weights: { salary: 1 }, jobs: [{ company: 'A' }] },
  });
  assert.equal(ok.ok, true, ok.errors?.join('; '));
  assert.deepEqual(ok.surface.components.find((c) => c.id === 's').reads, ['/weights', '/jobs/0/company']);

  const bad = (reads) => normalizeSurface({
    title: 't',
    components: [{ id: 'root', type: 'Column', children: ['s'] }, script({ reads })],
    data: { weights: {} },
  }).surface?.components.find((c) => c.id === 's')?.reads;

  assert.equal(bad(['weights']), undefined, '不带前导斜杠不算路径');
  assert.equal(bad(['/ok', '/ok']), undefined, '重复路径直接拒');
  assert.equal(bad([1]), undefined, '非字符串直接拒');
  assert.equal(bad(Array.from({ length: 25 }, (_, i) => `/k${i}`)), undefined, '超过 24 条直接拒');
  assert.deepEqual(bad(['/apiKey', '/weights']), ['/weights'], '凭据外观的路径被丢掉，但整份工作台不作废');
  // 不写 reads 是合法的（老工作台、纯写型脚本都这样），只是读不到东西
  assert.equal(bad(undefined), undefined);
});

test('缺省：没声明 reads 时只能读自己 edits 的路径', () => {
  assert.deepEqual(scriptReadPaths({ edits: ['/a', '/b'] }), ['/a', '/b']);
  assert.deepEqual(scriptReadPaths({ edits: [], reads: [] }), []);
  assert.deepEqual(scriptReadPaths({ edits: ['/a'], reads: ['/x', '/a'] }), ['/x', '/a'], 'reads ∪ edits 去重');
});

test('切片：只带声明过的路径，路径不存在就跳过', () => {
  const data = { weights: { salary: 7, commute: 3 }, jobs: [{ company: 'A' }, { company: 'B' }], note: '私货' };

  assert.deepEqual(sliceData(data, ['/weights']), { weights: { salary: 7, commute: 3 } });
  assert.deepEqual(sliceData(data, ['/weights/salary']), { weights: { salary: 7 } }, '只声明一项就只给一项');
  const arrSlice = sliceData(data, ['/jobs/1/company']);
  assert.equal(0 in arrSlice.jobs, false, '未声明的下标 0 不应泄露');
  assert.equal(arrSlice.jobs.length, 2, '保留下标位置');
  assert.deepEqual(arrSlice.jobs[1], { company: 'B' }, '数组按下标切');
  assert.deepEqual(sliceData(data, ['/missing', '/weights']), { weights: { salary: 7, commute: 3 } }, '不存在的路径跳过，不造空壳');
  assert.deepEqual(sliceData(data, []), {}, '什么都没声明 = 什么都看不到');
  assert.deepEqual(sliceData(null, ['/a']), {});

  // 切片是深拷贝：岛改自己的副本不会串到宿主
  const sliced = sliceData(data, ['/weights']);
  sliced.weights.salary = 999;
  assert.equal(data.weights.salary, 7);
});

/* ---------------- 浏览器 ---------------- */

const PROBE_CODE = `
(function () {
  wb.onState(function (state) {
    var keys = Object.keys(state.data).sort().join(',');
    var missing = typeof state.data.jobs;
    document.body.innerHTML = '';
    var p = document.createElement('p');
    p.id = 'keys';
    p.textContent = keys;
    var q = document.createElement('p');
    q.id = 'missing';
    q.textContent = String(missing);
    document.body.append(p, q);
  });
})();`;

const SURFACE = {
  title: '最小下发',
  components: [
    { id: 'root', type: 'Column', children: ['s'] },
    // 只声明读 /weights：/jobs 和 /note 都不该到岛里
    { id: 's', type: 'Script', title: '探针', height: 200, code: PROBE_CODE, edits: [], reads: ['/weights'] },
  ],
  data: { weights: { salary: 7 }, jobs: [{ company: 'A' }], note: '私货：用户手机号 13800000000' },
};

async function openIsland(t, env = {}) {
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, `好。\n\n\`\`\`surface\n${JSON.stringify(SURFACE)}\n\`\`\`\n`));
  const bot = await startChatbot(t, { hermesUrl: hermes.url, env });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  await context.addInitScript((token) => localStorage.setItem('ds.token', token), TOKEN);
  const page = await context.newPage();
  const errors = [];
  /* addInitScript 会注入**每一个** frame，包括沙箱岛——岛没有 allow-same-origin，
     注入的 localStorage.setItem 必然抛 SecurityError。这是测试脚手架自己的噪音，
     不是产品问题（真机上没人往岛里注脚本）。 */
  page.on('pageerror', (err) => {
    const text = String(err);
    if (/sandboxed and lacks the 'allow-same-origin'/.test(text)) return;
    errors.push(text);
  });
  await page.goto(bot.base);
  await page.waitForSelector('#input');
  await page.fill('#input', '看看这个');
  await page.click('#btnDeep');
  await page.click('#btnSend');
  await page.waitForSelector('.s-script', { timeout: 40_000 });
  const frame = page.frameLocator('.s-script-frame');
  await frame.locator('#keys').waitFor({ timeout: 20_000 });
  return { page, frame, errors };
}

test('浏览器：岛只拿到 declared 的路径，读未声明的键会在岛头部报出来', { skip, timeout: 120_000 }, async (t) => {
  const { page, frame, errors } = await openIsland(t);

  assert.equal(await frame.locator('#keys').textContent(), 'weights', '只有声明过的 /weights 送到了岛里');
  // 读 /jobs → undefined，并且宿主在头部说清原因
  assert.equal(await frame.locator('#missing').textContent(), 'undefined');
  await waitFor(() => page.evaluate(() => /未在 Script\.reads 里声明/.test(document.querySelector('.s-script-error')?.textContent || '')), {
    what: '岛头部报出未声明的读取',
  });
  assert.match(await page.textContent('.s-script-error'), /\/jobs/);
  assert.deepEqual(errors, []);
});

test('浏览器：WORKBENCH_SCRIPT_READS=legacy 退回整份 data（应急开关）', { skip, timeout: 120_000 }, async (t) => {
  const { page, frame } = await openIsland(t, { WORKBENCH_SCRIPT_READS: 'legacy' });
  assert.equal(await frame.locator('#keys').textContent(), 'jobs,note,weights', 'legacy 下还是旧行为');
  assert.equal(await page.isVisible('.s-script-error'), false, '全量下发时不该报「未声明」');
});
