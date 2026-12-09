/**
 * 工作台的手机端体验（390 宽 + 触屏）。
 *
 * 三条实测出来的毛病，都在展开面板上：
 *   1. 键盘是「盖」上来的（WebView 布局不随键盘收缩），面板还是 bottom:0，
 *      点进字段就是「打字打到键盘底下」——壳把键盘高度写进 --safe-bottom，面板要跟着抬；
 *   2. 唯一的出口是头部那个 26px 的图标，手指按不准，也没有任何文字说明它回到哪；
 *   3. 面板内滚动到底会把整页一起带着滚（overscroll 链）。
 *
 * 验收：键盘高度变化后面板底边不越界、焦点字段落在可见区、出口按钮够大有可读标签、
 * 内联卡片在窄屏不被裁成「半张脸」（正文区有渐隐提示而不是硬切）。
 */
import assert from 'node:assert/strict';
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
const skip = chromium ? false : '需要 Playwright（设置 PLAYWRIGHT_MODULE 指向 node_modules/playwright）';

const RESUME = {
  title: '简历编辑',
  components: [
    { id: 'root', type: 'Column', children: ['h', 'p1', 'p2', 'p3', 'b1'] },
    { id: 'h', type: 'Heading', text: '简历' },
    { id: 'p1', type: 'TextArea', label: '段落 1', bind: '/resume/p1' },
    { id: 'p2', type: 'TextArea', label: '段落 2', bind: '/resume/p2' },
    { id: 'p3', type: 'TextArea', label: '段落 3', bind: '/resume/p3' },
    { id: 'b1', type: 'Button', label: '重写所选', action: 'rewrite_selected', variant: 'primary' },
  ],
  data: { resume: { p1: '第一段'.repeat(40), p2: '第二段'.repeat(40), p3: '第三段'.repeat(40) } },
};

const reply = (payload) => `好的。\n\n\`\`\`surface\n${JSON.stringify(payload)}\n\`\`\`\n`;

async function open(t) {
  const hermes = await startFakeHermes(t, (entry, i, res) => streamText(res, reply(RESUME)));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN',
  });
  await context.addInitScript((token) => localStorage.setItem('ds.token', token), TOKEN);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(bot.base);
  await page.waitForSelector('#input');
  await page.fill('#input', '帮我改简历');
  await page.click('#btnDeep');
  await page.click('#btnSend');
  await page.waitForSelector('.surface-expand', { timeout: 40_000 });
  return { page, errors };
}

/** 模拟壳：键盘高度写进 --safe-bottom，并派发 safearea（MainActivity.injectSafeArea 同款） */
const setKeyboard = (page, px) => page.evaluate((h) => {
  document.documentElement.style.setProperty('--safe-bottom', `${h}px`);
  window.dispatchEvent(new CustomEvent('safearea'));
}, px);

test('内联卡片：窄屏下是「露出开头 + 渐隐」，不是被硬切一半', { skip, timeout: 90_000 }, async (t) => {
  const { page, errors } = await open(t);
  const box = await page.evaluate(() => {
    const body = document.querySelector('.surface:not(.is-expanded) .surface-body');
    const cs = getComputedStyle(body);
    return { max: cs.maxHeight, mask: cs.maskImage || cs.webkitMaskImage, pe: cs.pointerEvents, h: body.getBoundingClientRect().height };
  });
  assert.equal(box.pe, 'none', '内联预览不该接交互，点了是展开面板');
  assert.equal(box.max, '240px', '内联预览 max-height 应固定为 240px');
  assert.ok(box.h > 0 && box.h <= 240.5, `预览区高度应在 240 以内（含子像素浮点误差），实际 ${box.h}`);
  assert.match(box.mask, /gradient/, '要有渐隐，不能是硬切');
  assert.deepEqual(errors, []);
});

test('展开面板：键盘抬起后面板跟着收，焦点字段仍在可见区', { skip, timeout: 120_000 }, async (t) => {
  const { page, errors } = await open(t);
  await page.click('.surface-expand');
  await page.waitForSelector('.surface.is-expanded');

  // 键盘弹起前：面板铺到底（等待首轮 refreshSession 重挂与展开动画落地）
  const before = await waitFor(async () => {
    const b = await page.evaluate(() => document.querySelector('.surface.is-expanded')?.getBoundingClientRect().bottom || 0);
    return b > 800 ? b : false;
  }, { what: '键盘没弹起时面板铺到底' });
  assert.ok(before > 800, `键盘没弹起时面板该铺到底，实际 ${before}`);

  // 弹起 340px（典型中文键盘）：面板底边要抬到 844-340 以上
  await setKeyboard(page, 340);
  await page.waitForTimeout(120);
  const after = await page.evaluate(() => document.querySelector('.surface.is-expanded').getBoundingClientRect().bottom);
  assert.ok(after <= 844 - 340 + 2, `面板底边应在键盘之上，实际 ${after}`);

  // 聚焦最后一个字段：它必须落在键盘上方的可见区里
  await page.click('.s-field[data-path="/resume/p3"] textarea');
  await page.waitForTimeout(600);   // 等 260ms 的滚动补偿走完
  const geo = await page.evaluate(() => {
    const r = document.querySelector('.s-field[data-path="/resume/p3"] textarea').getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, vh: window.innerHeight, kb: parseInt(getComputedStyle(document.documentElement).getPropertyValue('--safe-bottom'), 10) || 0 };
  });
  assert.ok(geo.bottom <= geo.vh - geo.kb + 2, `字段被键盘盖住了：bottom=${geo.bottom} 键盘线=${geo.vh - geo.kb}`);
  assert.ok(geo.top >= 0, '字段也不该被顶到屏幕外');

  // 键盘收起：面板回到铺底
  await setKeyboard(page, 0);
  await page.waitForTimeout(120);
  const restored = await page.evaluate(() => document.querySelector('.surface.is-expanded').getBoundingClientRect().bottom);
  assert.ok(restored > 800, `键盘收起后面板该复原，实际 ${restored}`);
  assert.deepEqual(errors, []);
});

test('展开面板：出口按钮够大、有可读标签，点一下回到聊天', { skip, timeout: 90_000 }, async (t) => {
  const { page, errors } = await open(t);
  const iconStates = () => page.evaluate(() => [...document.querySelectorAll('.surface-expand .s-ico')].map((el) => el.hidden));
  assert.deepEqual(await iconStates(), [false, true], '收起态应显示展开图标、隐藏收回图标');

  await page.click('.surface-expand');
  await page.waitForSelector('.surface.is-expanded');

  const btn = await page.evaluate(() => {
    const b = document.querySelector('.surface-expand');
    const r = b.getBoundingClientRect();
    return { w: r.width, h: r.height, label: b.getAttribute('aria-label'), expanded: b.getAttribute('aria-expanded') };
  });
  assert.ok(btn.w >= 38 && btn.h >= 38, `触屏上出口按钮至少 38px，实际 ${btn.w}×${btn.h}`);
  assert.match(btn.label || '', /回到聊天/, `标签要说明去处，实际「${btn.label}」`);
  assert.equal(btn.expanded, 'true');
  // 展开态图标靠 hidden 切换到第二个（避免 replaceChildren 导致点击冒泡失焦）
  assert.deepEqual(await iconStates(), [true, false], '展开态应隐藏展开图标、显示收回图标');

  await page.click('.surface-expand');
  await page.waitForSelector('.surface:not(.is-expanded)');
  assert.deepEqual(await iconStates(), [false, true], '收回后图标应切回展开态');
  const collapsed = await page.evaluate(() => document.querySelector('.surface-expand').getAttribute('aria-label'));
  assert.match(collapsed || '', /展开/);
  assert.deepEqual(errors, []);
});
