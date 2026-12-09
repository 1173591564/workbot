/**
 * 工作台的浏览器回归（手机视口 + 触屏）：真实 server.js + 假 hermes + 真 Chromium。
 *
 * 覆盖 issue #1 的验收点：
 *   - 两轮「编辑 → 动作 → 更新」，未提交的草稿原样保留；
 *   - 同一字段被服务端改过 → 冲突条，不静默覆盖；冲突未解决时动作不执行；
 *   - 断线后不重发，轮询/回前台对账拿到结果；
 *   - 两个任务得到结构完全不同的工作台（渲染器没有模板）。
 *
 * 需要 Playwright：PLAYWRIGHT_MODULE=/path/to/node_modules/playwright node --test tests/
 * 没装就跳过（纯协议/服务端测试不依赖浏览器）。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { TOKEN, gate, startChatbot, startFakeHermes, streamText, waitFor } from './helpers.mjs';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright'));
} catch {
  chromium = null;
}
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright）';
const SHOT_DIR = process.env.SURFACE_SHOT_DIR || '';

const RESUME = {
  title: '简历编辑',
  components: [
    { id: 'root', type: 'Column', children: ['h', 'p1', 'p2', 'b1'] },
    { id: 'h', type: 'Heading', text: '简历' },
    { id: 'p1', type: 'TextArea', label: '段落 1', bind: '/resume/p1' },
    { id: 'p2', type: 'TextArea', label: '段落 2', bind: '/resume/p2' },
    {
      id: 'b1',
      type: 'Button',
      label: '重写所选',
      action: 'rewrite_selected',
      context: { paragraph: { path: '/resume/p1' } },
      variant: 'primary',
    },
  ],
  data: { resume: { p1: '第一段原文', p2: '第二段原文' } },
};

/* 岗位比较：Table + Choice + 筛选按钮，和简历类的结构完全不同 */
const JOBS = {
  title: '岗位比较',
  components: [
    { id: 'root', type: 'Column', children: ['head', 'table', 'card', 'actions'] },
    { id: 'head', type: 'Heading', text: { path: '/heading' } },
    { id: 'table', type: 'Table', columns: [{ key: 'company', label: '公司' }, { key: 'salary', label: '薪资' }, { key: 'city', label: '城市' }], rows: { path: '/jobs' } },
    { id: 'card', type: 'Card', title: '筛选条件', children: ['city', 'pick', 'remote'] },
    { id: 'city', type: 'Select', label: '城市', bind: '/filter/city', options: [{ value: 'all', label: '全部' }, { value: '上海', label: '上海' }, { value: '杭州', label: '杭州' }] },
    { id: 'pick', type: 'Choice', label: '意向岗位', bind: '/selected', options: [{ value: 'a', label: 'A 公司' }, { value: 'b', label: 'B 公司' }] },
    { id: 'remote', type: 'Checkbox', label: '只看远程', bind: '/filter/remote' },
    { id: 'actions', type: 'Row', children: ['filter', 'letter'] },
    { id: 'filter', type: 'Button', label: '只看高薪', action: 'filter_salary', context: { min: 30 }, variant: 'primary' },
    { id: 'letter', type: 'Button', label: '生成投递信', action: 'draft_letter', context: { job: { path: '/selected' } } },
  ],
  data: {
    heading: '两个岗位',
    jobs: [{ company: 'A 公司', salary: 35, city: '上海' }, { company: 'B 公司', salary: 28, city: '杭州' }],
    filter: { city: 'all', remote: false },
    selected: 'a',
  },
};

/*
 * 动态选项：options 是数据路径（{ path: '/opts' }），补丁落地时整组 radio 会被重建。
 * 「再加一个」这个动作就是专门用来改选项清单的。
 */
const PICKER = {
  title: '方案选择器',
  components: [
    { id: 'root', type: 'Column', children: ['head', 'pick', 'more'] },
    { id: 'head', type: 'Heading', text: '方案' },
    { id: 'pick', type: 'Choice', label: '方案', bind: '/selected', options: { path: '/opts' } },
    { id: 'more', type: 'Button', label: '再加一个', action: 'more', context: {}, variant: 'primary' },
  ],
  data: { opts: [{ value: 'a', label: '方案 A' }, { value: 'b', label: '方案 B' }], selected: 'a' },
};

const reply = (payload) => `好的。\n\n\`\`\`surface\n${JSON.stringify(payload)}\n\`\`\`\n`;
const patch = (data) => reply({ patch: { data } });

async function openPage(t, bot, { mobile = true, sessionId = null, stallMs = 0 } = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext(mobile
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN' }
    : { viewport: { width: 1280, height: 860 }, locale: 'zh-CN' });
  await context.addInitScript(([token, sid, stall]) => {
    localStorage.setItem('ds.token', token);
    if (sid) localStorage.setItem('ds.sessionId', JSON.stringify(sid));   // app.js 的 LS.set 会 JSON.stringify
    if (stall) globalThis.__SURFACE_STALL_MS = stall;   // 把「静默掉线」的看门狗调短，测试不用真等 45s
  }, [TOKEN, sessionId, stallMs]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // 测试里故意制造的两种网络噪音：过期动作的 409、断网期间轮询失败
    if (/favicon|409 \(Conflict\)|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/.test(text)) return;
    errors.push(text);
  });
  await page.goto(bot.base);
  await page.waitForSelector('#input');
  return { context, page, errors };
}

const field = (path) => `.s-field[data-path="${path}"]`;
/** 截图：仅在显式设置 SURFACE_SHOT_DIR 时写盘，默认零开销 */
const shot = async (page, name) => {
  if (!SHOT_DIR) return;
  await mkdir(SHOT_DIR, { recursive: true });
  await page.waitForTimeout(500);
  await page.evaluate(() => document.querySelector('.surface')?.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(SHOT_DIR, name) });
};
const expandSurface = async (page) => {
  await page.waitForSelector('.surface');
  // 幂等：补丁落地重建视图时展开态会自动恢复，再点就变成收回了
  const already = await page.evaluate(() => document.querySelector('.surface')?.classList.contains('is-expanded'));
  if (!already) await page.click('.surface-expand');
  await page.waitForSelector('.surface.is-expanded');
};
const status = (page, text) => page.waitForFunction(
  (want) => document.querySelector('.surface-status')?.textContent.includes(want),
  text,
  { timeout: 45_000 },
);
const toast = (page, text) => page.waitForFunction(
  (want) => document.querySelector('#toast')?.textContent.includes(want),
  text,
  { timeout: 45_000 },
);

test('workbench in the browser: drafts survive updates, conflicts are shown, disconnects reconcile', { skip, timeout: 120_000 }, async (t) => {
  const replies = [
    reply(RESUME),
    patch({ '/resume/p1': '第一段：重写 1' }),
    patch({ '/resume/p1': '第一段：重写 2' }),
    patch({ '/resume/p2': '第二段：另一台设备改的' }),
    patch({ '/resume/p2': '第二段：另一台设备又改了' }),
    patch({ '/resume/p1': '第一段：重写 3' }),
    patch({ '/resume/p1': '第一段：重写 4' }),
  ];
  const held = gate();
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    if (i === 6) await held.opened;   // 断线恢复这一轮先挂住
    streamText(res, replies[Math.min(i, replies.length - 1)]);
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { context, page, errors } = await openPage(t, bot, { stallMs: 2500 });

  // 开一个深度任务，Hermes 在回答里交付工作台
  await page.click('#btnDeep');
  await page.fill('#input', '帮我改简历');
  await page.click('#btnSend');
  await expandSurface(page);
  assert.equal(await page.textContent('.surface-title'), '简历编辑');
  assert.equal(await page.inputValue(`${field('/resume/p1')} textarea`), '第一段原文');
  assert.equal(await page.textContent('.surface-meta'), 'v1');

  // 第一轮：改段落 2（草稿）→ 点「重写所选」
  await page.fill(`${field('/resume/p2')} textarea`, '第二段：我的草稿');
  assert.equal(await page.isVisible(`${field('/resume/p2')} .s-draft-flag`), true);
  assert.equal(await page.textContent('.surface-meta'), 'v1 · 1 处未提交');
  await page.click('button[data-action="rewrite_selected"]');
  await status(page, '已更新到 v2');
  assert.equal(await page.inputValue(`${field('/resume/p1')} textarea`), '第一段：重写 1');
  assert.equal(await page.inputValue(`${field('/resume/p2')} textarea`), '第二段：我的草稿', '没提交的草稿必须原样保留');
  assert.equal(await page.isVisible(`${field('/resume/p2')} .s-draft-flag`), true);
  assert.equal(hermes.requests.length, 2);
  assert.match(hermes.requests[1].text, /第二段：我的草稿/);

  // 第二轮：同一份草稿继续带着
  await page.click('button[data-action="rewrite_selected"]');
  await status(page, '已更新到 v3');
  assert.equal(await page.inputValue(`${field('/resume/p1')} textarea`), '第一段：重写 2');
  assert.equal(await page.inputValue(`${field('/resume/p2')} textarea`), '第二段：我的草稿');
  assert.equal(hermes.requests.length, 3);
  // 动作轮在聊天里留下「动作 + 回答」两条消息
  await page.waitForFunction(() => document.querySelectorAll('.msg').length === 6);

  // 另一台设备改了段落 2（服务端 r4），本机还攥着基于旧版本的草稿
  const surfaceId = await page.getAttribute('.surface', 'data-surface-id');
  const other = await fetch(`${bot.base}/api/surfaces/${surfaceId}/actions`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({
      eventId: 'evt-other-device-1',
      baseRevision: 3,
      action: 'rewrite_selected',
      sourceComponentId: 'b1',
      context: { paragraph: '第一段：重写 2' },
      drafts: [{ path: '/resume/p2', value: '第二段：另一台设备改的', baseRev: 0 }],
    }),
  });
  assert.equal(other.status, 200);
  await other.text();

  // 刷新回来：冲突条出现，草稿还在，不静默覆盖
  await page.reload();
  await expandSurface(page);
  assert.equal(await page.isVisible(`${field('/resume/p2')} .s-conflict`), true);
  assert.match(await page.textContent(`${field('/resume/p2')} .s-conflict-text`), /另一台设备改的/);
  assert.equal(await page.inputValue(`${field('/resume/p2')} textarea`), '第二段：我的草稿');
  await shot(page, 'surface-conflict-mobile.png');

  // 冲突没解决就点按钮：服务端拒绝（409），动作不执行
  await page.click('button[data-action="rewrite_selected"]');
  await toast(page, '请先确认冲突');
  assert.equal(hermes.requests.length, 4);

  // 选「用 Hermes 的」：草稿丢弃，值跟服务端
  await page.click(`${field('/resume/p2')} .s-conflict button:first-child`);
  assert.equal(await page.isVisible(`${field('/resume/p2')} .s-conflict`), false);
  assert.equal(await page.inputValue(`${field('/resume/p2')} textarea`), '第二段：另一台设备改的');
  assert.equal(await page.textContent('.surface-meta'), 'v4');

  // 再来一次冲突，这次选「保留我的」
  await page.fill(`${field('/resume/p2')} textarea`, '第二段：我又改了');
  const other2 = await fetch(`${bot.base}/api/surfaces/${surfaceId}/actions`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({
      eventId: 'evt-other-device-2',
      baseRevision: 4,
      action: 'rewrite_selected',
      sourceComponentId: 'b1',
      context: { paragraph: '第一段：重写 2' },
      drafts: [{ path: '/resume/p2', value: '第二段：另一台设备又改了', baseRev: 4 }],
    }),
  });
  assert.equal(other2.status, 200);
  await other2.text();
  await page.reload();
  await expandSurface(page);
  assert.equal(await page.isVisible(`${field('/resume/p2')} .s-conflict`), true);
  await page.click(`${field('/resume/p2')} .s-conflict button:last-child`);
  assert.equal(await page.isVisible(`${field('/resume/p2')} .s-conflict`), false);
  assert.equal(await page.inputValue(`${field('/resume/p2')} textarea`), '第二段：我又改了');
  assert.equal(await page.textContent('.surface-meta'), 'v5 · 1 处未提交');

  // 冲突已确认：动作可以执行，草稿继续保留
  await page.click('button[data-action="rewrite_selected"]');
  await status(page, '已更新到 v6');
  assert.equal(await page.inputValue(`${field('/resume/p1')} textarea`), '第一段：重写 3');
  assert.equal(await page.inputValue(`${field('/resume/p2')} textarea`), '第二段：我又改了');
  assert.equal(hermes.requests.length, 6);

  // 断线：点按钮后网络断开，客户端不重发，只轮询对账
  await page.click('button[data-action="rewrite_selected"]');
  await waitFor(() => hermes.requests.length === 7, { what: 'the held action to reach hermes' });
  await context.setOffline(true);
  await toast(page, '连接中断');
  held.release();   // 服务端把这一轮跑完（客户端已经不在了）
  await context.setOffline(false);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await status(page, '已更新到 v7');
  assert.equal(await page.inputValue(`${field('/resume/p1')} textarea`), '第一段：重写 4');
  assert.equal(hermes.requests.length, 7, '断线不能触发重复执行');
  await page.waitForFunction(() => document.querySelectorAll('.msg').length === 14);

  // 手机视口：工作台不撑破页面，按钮够大
  const layout = await page.evaluate(() => {
    const box = document.querySelector('.surface').getBoundingClientRect();
    const button = document.querySelector('.surface button[data-action]').getBoundingClientRect();
    const input = document.querySelector('.surface textarea').getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      right: box.right,
      width: window.innerWidth,
      buttonHeight: button.height,
      inputFont: getComputedStyle(document.querySelector('.surface textarea')).fontSize,
      inputRight: input.right,
    };
  });
  assert.ok(layout.overflow <= 0, `页面不应横向溢出（${layout.overflow}px）`);
  assert.ok(layout.right <= layout.width + 0.5);
  assert.ok(layout.buttonHeight >= 40, `手机按钮高度 ${layout.buttonHeight}`);
  assert.equal(layout.inputFont, '16px', '输入框 16px，避免手机聚焦时缩放');

  if (SHOT_DIR) {
    await shot(page, 'surface-mobile.png');
    const sessionId = await page.evaluate(() => JSON.parse(localStorage.getItem('ds.sessionId')));
    const desktop = await openPage(t, bot, { mobile: false, sessionId });
    await desktop.page.waitForSelector('.surface');
    await shot(desktop.page, 'surface-desktop.png');
    await desktop.page.evaluate(() => document.documentElement.dataset.theme = 'dark');
    await shot(desktop.page, 'surface-dark.png');
    assert.deepEqual(desktop.errors, [], '桌面端控制台不应有报错');
  }

  assert.deepEqual(errors, [], '浏览器控制台不应有报错');
});

test('workbench in the browser: a different task renders a different structure', { skip, timeout: 60_000 }, async (t) => {
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0
    ? reply(JOBS)
    : patch({ '/jobs': [{ company: 'A 公司', salary: 35, city: '上海' }], '/heading': '两个岗位（只看高薪）' })));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { page, errors } = await openPage(t, bot);

  await page.click('#btnDeep');
  await page.fill('#input', '帮我比较两个岗位');
  await page.click('#btnSend');
  await expandSurface(page);
  assert.equal(await page.textContent('.surface-title'), '岗位比较');
  // 表格、卡片、下拉、单选、开关、两个按钮——没有一个是简历工作台里的东西
  assert.equal(await page.locator('.surface table tbody tr').count(), 2);
  assert.deepEqual(await page.locator('.surface table tbody tr').first().locator('td').allTextContents(), ['A 公司', '35', '上海']);
  assert.equal(await page.locator('.surface .s-card-title').textContent(), '筛选条件');
  assert.equal(await page.inputValue(`${field('/filter/city')} select`), 'all');
  assert.equal(await page.locator(`${field('/selected')} input[type=radio]`).nth(0).isChecked(), true);
  assert.equal(await page.locator(`${field('/filter/remote')} input[type=checkbox]`).isChecked(), false);
  assert.equal(await page.locator('.surface button[data-action]').count(), 2);
  assert.equal(await page.locator('.surface textarea').count(), 0);

  // 选 B 公司、打开「只看远程」→ 点「生成投递信」：参数按「快照 + 草稿」发给 Hermes
  await page.locator(`${field('/selected')} input[type=radio]`).nth(1).check();   // 选 B 公司
  await page.check(`${field('/filter/remote')} input[type=checkbox]`);
  assert.equal(await page.textContent('.surface-meta'), 'v1 · 2 处未提交');
  await page.click('button[data-action="draft_letter"]');
  await status(page, '已更新到 v2');
  assert.match(hermes.requests[1].text, /"job":"b"/);
  assert.match(hermes.requests[1].text, /- \/filter\/remote：true/);
  assert.match(hermes.requests[1].text, /- \/selected：b/);
  // 服务端只改了表格和标题；我的草稿还在
  assert.equal(await page.locator('.surface table tbody tr').count(), 1);
  assert.equal(await page.textContent('.surface .s-heading'), '两个岗位（只看高薪）');
  assert.equal(await page.locator(`${field('/selected')} input[type=radio]`).nth(1).isChecked(), true);
  assert.equal(await page.locator(`${field('/filter/remote')} input[type=checkbox]`).isChecked(), true);
  assert.equal(await page.textContent('.surface-meta'), 'v2 · 2 处未提交');

  await shot(page, 'surface-jobs-mobile.png');
  assert.deepEqual(errors, []);
});

test('workbench in the browser: after an action rebuilds the choice list, focus goes back to the user', { skip, timeout: 90_000 }, async (t) => {
  // 动作期间控件和脚本岛一起只读（这是有意的），浏览器会把正在聚焦的元素踢给 body；
  // 跑完必须还回去，而且选项组可能已经被补丁重建过——所以要按 value 认人，不按节点。
  const opts3 = [...PICKER.data.opts, { value: 'c', label: '方案 C' }];
  const opts4 = [...opts3, { value: 'd', label: '方案 D' }];
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, i === 0
    ? reply(PICKER)
    : patch({ '/opts': i === 1 ? opts3 : opts4 })));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { page, errors } = await openPage(t, bot);

  await page.click('#btnDeep');
  await page.fill('#input', '给我几个方案');
  await page.click('#btnSend');
  await page.waitForSelector('.surface');
  // 内联态只是锚点卡（pointer-events 全关），交互在展开面板里
  await expandSurface(page);
  const radios = `${field('/selected')} input[type=radio]`;
  await page.waitForSelector(radios);
  assert.equal(await page.locator(radios).count(), 2);

  // 焦点在字段里（选中「方案 B」）时动作被触发：跑完焦点要按 value 回到 B
  await page.locator(radios).nth(1).check();
  assert.equal(await page.evaluate(() => document.activeElement.value), 'b', '选中之后焦点落在该选项上');
  await page.evaluate(() => document.querySelector('button[data-action="more"]').click());
  await status(page, '已更新到 v2');

  const after = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      isRadio: !!active?.matches?.('.s-choice-opt input[type=radio]'),
      value: active?.value ?? null,
      onBody: active === document.body,
      opts: [...document.querySelectorAll('.s-choice-opt')].map((label) => {
        const input = label.querySelector('input');
        return { value: input?.value, checked: !!input?.checked, on: label.classList.contains('is-on') };
      }),
    };
  });
  assert.deepEqual(after.opts.map((o) => o.value), ['a', 'b', 'c'], '补丁把选项从 2 条加到 3 条');
  assert.equal(after.onBody, false, '动作跑完焦点不能掉到 body 上');
  assert.equal(after.isRadio, true);
  assert.equal(after.value, 'b', '组里的 radio 是重建过的，焦点要按 value 认回「方案 B」');
  assert.equal(after.opts[1].checked && after.opts[1].on, true, '选中态跟着落回重建后的 label 上');

  // 键盘从按钮触发的那一路：跑完焦点回到按钮本身
  await page.locator('button[data-action="more"]').focus();
  await page.keyboard.press('Enter');
  await status(page, '已更新到 v3');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.action), 'more', '动作跑完焦点要回到触发它的按钮');
  assert.equal(await page.locator('.s-choice-opt').count(), 4);
  assert.deepEqual(errors, []);
});

test('workbench in the browser: a queued action waits for the running turn, and a rewound workbench goes read-only', { skip, timeout: 90_000 }, async (t) => {
  const held = gate();
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    if (i === 0) return streamText(res, reply(RESUME));
    if (i === 1) {                       // 聊天轮占着执行锁
      await held.opened;
      return streamText(res, '好的，我再看一遍。');
    }
    return streamText(res, patch({ '/resume/p1': '第一段：排队后重写' }));
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  // 桌面视口：这个测试要在面板开着的同时继续发消息——手机全屏面板下没有输入框可用（真实形态）
  const { page, errors } = await openPage(t, bot, { mobile: false });

  await page.click('#btnDeep');
  await page.fill('#input', '帮我改简历');
  await page.click('#btnSend');
  await page.waitForSelector('.surface');

  // content-visibility 的高度缓存：内联入口卡的高度必须算进它所在的那条消息。
  // 要在展开面板之前量——面板是 fixed 定位，不在消息的布局流里。
  await page.waitForTimeout(600);
  const cv = await page.evaluate(() => {
    const surface = document.querySelector('.surface');
    const msg = surface.closest('.msg');
    return {
      intrinsic: msg.style.containIntrinsicSize,
      real: Math.round(msg.getBoundingClientRect().height),
      surface: Math.round(surface.getBoundingClientRect().height),
      inMessage: !!msg,
    };
  });
  const cached = Number(cv.intrinsic.match(/(\d+)px/)?.[1] || 0);
  assert.ok(cv.inMessage, '工作台挂在生成它的那条回答里');
  assert.ok(cached > cv.surface, `缓存高度 ${cached} 应包含入口卡 ${cv.surface}`);
  assert.ok(Math.abs(cached - cv.real) <= 2, `缓存高度 ${cached} 应等于实测 ${cv.real}`);
  assert.ok(cv.surface < 480, `入口卡应紧凑（实测 ${cv.surface}px）`);
  await expandSurface(page);

  // 聊天轮在跑：动作排队（202），不打断聊天，也不重复执行
  await page.fill('#input', '再帮我看看');
  await page.click('#btnSend');
  await waitFor(() => hermes.requests.length === 2, { what: 'the chat turn to reach hermes' });
  await page.click('button[data-action="rewrite_selected"]');
  await status(page, '已排队');
  assert.equal(hermes.requests.length, 2, '锁被占着，动作不能执行');
  held.release();
  await waitFor(() => hermes.requests.length === 3, { what: 'queued action to reach hermes' });
  await status(page, '已更新到 v2');
  assert.equal(await page.inputValue(`${field('/resume/p1')} textarea`), '第一段：排队后重写');
  assert.equal(hermes.requests.length, 3);

  // 另一台设备回退了这条分支：本机的工作台变只读，按钮失效
  const sessionId = await page.evaluate(() => JSON.parse(localStorage.getItem('ds.sessionId')));
  const { session } = await bot.session(sessionId);
  const rewound = await bot.rewind(sessionId, session.messages[0].id);
  assert.equal(rewound.status, 200);
  await page.click('button[data-action="rewrite_selected"]');
  await toast(page, '已归档');
  assert.equal(await page.isVisible('.surface-banner'), true);
  assert.equal(await page.isDisabled(`${field('/resume/p1')} textarea`), true);
  assert.equal(await page.isDisabled('button[data-action="rewrite_selected"]'), true);
  assert.equal(await page.textContent('.surface-meta'), 'v2');
  assert.equal(hermes.requests.length, 3, '归档后的工作台不能再跑动作');
  await shot(page, 'surface-archived-mobile.png');
  assert.deepEqual(errors, []);
});

test('workbench in the browser: inputs go read-only while an action runs, then come back', { skip, timeout: 120_000 }, async (t) => {
  const held = gate();
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    if (i === 0) return streamText(res, reply(RESUME));
    if (i === 1) await held.opened;
    return streamText(res, patch({ '/resume/p1': '第一段：重写 1' }));
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { page } = await openPage(t, bot);
  await page.click('#btnDeep');
  await page.fill('#input', '帮我改简历');
  await page.click('#btnSend');
  await expandSurface(page);

  // 动作卡在执行中：输入组件必须跟脚本岛同一口径（只读），
  // 否则同一块工作台一半锁死一半还能改，草稿和补丁继续互相踩
  await page.click('button[data-action="rewrite_selected"]');
  await page.waitForFunction(
    (sel) => document.querySelector(sel)?.disabled === true,
    `${field('/resume/p1')} textarea`,
    { timeout: 30_000 },
  );
  held.release();
  await status(page, '已更新到 v2');
  await page.waitForFunction(
    (sel) => document.querySelector(sel)?.disabled === false,
    `${field('/resume/p1')} textarea`,
    { timeout: 30_000 },
  );
  assert.equal(await page.isEnabled(`${field('/resume/p1')} textarea`), true);
});
