/**
 * 安卓壳契约回归 —— 页面与 android-app（WebView 壳）之间的那几条隐式接口。
 *
 * 为什么要单独锁住：这批东西没有类型约束、没有 import 关系，纯靠「名字对上」。
 * TS 模块化重构时整段丢失过一次（setTheme / __flushStorage / 外链都断了），
 * 而壳那边照旧调用，症状只在手机上出现：状态栏图标不跟主题、退后台不落盘、
 * 面板开着按返回键直接把 app 退了。
 *
 * 覆盖：
 *   1. 首帧：空的面板标签条不能盖住顶栏（它曾是 position:fixed 的整条，吃掉整条顶栏的点击）；
 *      主题在首帧就要通知壳；
 *   2. 应用内切主题 → 壳收到 setTheme；
 *   3. 面板开着时 __handleBack() 返回 true 且关掉面板；没有可关的层时才返回 false（= 允许退出）；
 *   4. __flushStorage() 存在，且真的会把内存里的工作台草稿写回 localStorage。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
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
  title: '差旅预算',
  components: [
    { id: 'root', type: 'Column', children: ['note', 'go'] },
    { id: 'note', type: 'TextArea', label: '备注', bind: '/note' },
    { id: 'go', type: 'Button', label: '算一下', action: 'calc', context: {}, variant: 'primary' },
  ],
  data: { note: '原始笔记' },
};
const DEEP_REPLY = `草稿给你了。\n\n\`\`\`surface\n${JSON.stringify(SURFACE)}\n\`\`\`\n`;

/** 与 android-app NativeBridge.java 同名同参的桥，调用都记在 __bridgeCalls 里 */
async function openShell(t, bot) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'zh-CN',
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) '
      + 'Version/4.0 Chrome/125.0.0.0 Mobile Safari/537.36 DeepSeekChat/1.0',
  });
  await context.addInitScript((token) => {
    localStorage.setItem('ds.token', token);
    window.__bridgeCalls = [];
    window.AndroidBridge = {
      setTheme: (theme) => window.__bridgeCalls.push(['setTheme', theme]),
      openUrl: (url) => window.__bridgeCalls.push(['openUrl', url]),
      copyText: (text) => window.__bridgeCalls.push(['copyText', text]),
      getVersionName: () => '1.4.0',
    };
  }, TOKEN);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(bot.base);
  await page.waitForSelector('#input');
  return { page, errors };
}

const bridgeCalls = (page, name) => page.evaluate((n) => window.__bridgeCalls.filter((c) => c[0] === n), name);

test('shell contract: 首屏顶栏可点、主题上报给壳', { skip, timeout: 60_000 }, async (t) => {
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { page, errors } = await openShell(t, bot);

  // 面板标签条（position:fixed、z-index 91）在没打开面板时必须是隐藏的，
  // 否则它盖住整条顶栏——手机上的表现是「菜单按钮点不动」
  const strip = await page.evaluate(() => {
    const el = document.querySelector('#panelStrip');
    return { hidden: el.hidden, display: getComputedStyle(el).display };
  });
  assert.deepEqual(strip, { hidden: true, display: 'none' }, '空的面板标签条不能盖住顶栏');

  const hit = await page.evaluate(() => {
    const b = document.querySelector('#btnMenu').getBoundingClientRect();
    const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    return !!top?.closest('#btnMenu');
  });
  assert.equal(hit, true, '顶栏菜单按钮必须命中最上层');

  // 点得动才算数
  await page.click('#btnMenu');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => document.querySelector('#app').classList.contains('mobile-open')), true);

  // 首帧内联脚本就要把主题告诉壳（系统深色 + 应用浅色时状态栏图标全靠它）
  const boot = await bridgeCalls(page, 'setTheme');
  assert.ok(boot.length >= 1, '首帧应调用 AndroidBridge.setTheme');
  assert.equal(boot.at(-1)[1], 'light');

  // 应用内切主题 → 再报一次
  await page.mouse.click(385, 500);           // 点抽屉右侧遮罩收起
  await page.waitForTimeout(250);
  await page.click('#btnTheme');
  await page.waitForTimeout(250);
  const after = await bridgeCalls(page, 'setTheme');
  assert.equal(after.at(-1)[1], 'dark', '应用内切主题后壳必须收到 setTheme(dark)');

  // 版本三元组：壳版本来自 AndroidBridge.getVersionName()，服务端版本来自 /api/health。
  // 它们在设置弹层里（弹层关着时是 display:none，所以要先把设置打开）。
  await page.evaluate(() => document.querySelector('#btnSettings').click());
  await page.click('[data-settings-tab="data"]');
  await page.waitForSelector('#serverVersion:not([hidden])', { timeout: 10_000 });
  assert.match(await page.textContent('#shellVersion'), /Android 客户端 1\.4\.0/);
  assert.match(await page.textContent('#serverVersion'), /服务端 v\d+\.\d+\.\d+/);
  await page.evaluate(() => document.querySelector('#btnCloseSettings').click());

  assert.deepEqual(errors, []);
});

test('shell contract: 返回键先关面板、退后台落盘草稿', { skip, timeout: 90_000 }, async (t) => {
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, i === 0 ? DEEP_REPLY : '收到。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const { page, errors } = await openShell(t, bot);

  // 造一个工作台
  await page.evaluate(() => document.querySelector('#btnDeep').click());
  await page.fill('#input', '做个预算');
  await page.click('#btnSend');
  await page.waitForSelector('.surface', { timeout: 40_000 });
  await page.click('.surface-expand');
  await page.waitForSelector('.surface.is-expanded', { timeout: 10_000 });
  await page.waitForSelector('#panelStrip:not([hidden])');

  // 面板开着：返回键必须被消费掉（返回 true），壳据此不 finish()
  assert.equal(await page.evaluate(() => window.__handleBack?.()), true, '面板开着时 __handleBack 必须返回 true');
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => !!document.querySelector('#panelStrip:not([hidden])')), false, '面板应被关掉');

  // 没有浮层时才允许壳退出 app
  assert.equal(await page.evaluate(() => window.__handleBack?.()), false);

  // 草稿 → 抹掉 localStorage → 调壳的落盘钩子 → 回来
  await page.click('.surface-expand');
  await page.waitForSelector('.surface.is-expanded', { timeout: 10_000 });
  await page.fill('.s-field[data-path="/note"] textarea', '落盘测试草稿');
  const surfaceId = await page.evaluate(() => document.querySelector('.surface').dataset.surfaceId);
  const key = `ds.surface.${surfaceId}`;
  const before = await page.evaluate((k) => localStorage.getItem(k), key);
  assert.match(before || '', /落盘测试草稿/);

  await page.evaluate((k) => localStorage.removeItem(k), key);
  assert.equal(await page.evaluate((k) => localStorage.getItem(k), key), null);

  const flushed = await page.evaluate(() => {
    if (typeof window.__flushStorage !== 'function') return 'missing';
    try { window.__flushStorage(); return 'ok'; } catch (e) { return String(e); }
  });
  assert.equal(flushed, 'ok', 'MainActivity.onPause 会调 window.__flushStorage()');
  const after = await page.evaluate((k) => localStorage.getItem(k), key);
  assert.match(after || '', /落盘测试草稿/, '__flushStorage 必须真的把内存草稿写回 localStorage');

  assert.deepEqual(errors, []);
});

test('shell contract: 360px 窄屏新组件零溢出、软键盘避让与逐层返回链', { skip, timeout: 60_000 }, async (t) => {
  const hermes = await startFakeHermes(t, async (_entry, _i, res) => streamText(res, '收到。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url });

  // 通过接口预置会话与工作记忆，这样 360px 页面处于快速模式（4 枚胶囊全亮），直接压测最宽工具栏场景
  const created = await fetch(`${bot.base}/api/sessions`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ title: '移动端窄屏回归测试' }),
  }).then((r) => r.json());
  const sid = created.session?.id || created.id;
  assert.ok(sid, '应建立会话');
  // 写入记忆检查点（即使空消息会话也可直接编辑工作记忆）
  await fetch(`${bot.base}/api/sessions/${sid}/memory`, {
    method: 'PUT',
    headers: bot.headers,
    body: JSON.stringify({
      memory: {
        goal: '验证 360px 窄屏无溢出',
        constraints: ['工具胶囊单行不竖排'],
        pinnedNotes: ['始终保持清晰可读'],
      },
    }),
  });

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 360, height: 800 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
  });
  await context.addInitScript(({ token, sessionId }) => {
    localStorage.setItem('ds.token', token);
    localStorage.setItem('ds.sessionId', JSON.stringify(sessionId));
    window.__haptics = [];
    window.AndroidBridge = {
      setTheme: () => {},
      openUrl: () => {},
      copyText: () => {},
      haptic: (kind) => window.__haptics.push(kind),
      getVersionName: () => '1.4.0',
    };
  }, { token: TOKEN, sessionId: sid });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));

  await page.goto(bot.base, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#input');
  await page.waitForTimeout(300);

  // 1. 输入框工具栏与底栏水位必须单行不竖排、发送键不被挤出
  const barCheck = await page.evaluate(() => {
    const vw = window.innerWidth;
    const tools = document.querySelector('.composer-tools').getBoundingClientRect();
    const send = document.querySelector('#btnSend').getBoundingClientRect();
    const pills = [...document.querySelectorAll('.composer-pills .tool-pill')]
      .filter((el) => !el.hidden && getComputedStyle(el).display !== 'none')
      .map((el) => ({ txt: el.textContent.trim(), h: Math.round(el.getBoundingClientRect().height) }));
    const hint = document.querySelector('.composer-hint').getBoundingClientRect();
    return {
      docOverflow: document.documentElement.scrollWidth - vw,
      toolsH: Math.round(tools.height),
      sendRight: Math.round(send.right),
      vw,
      pills,
      hintH: Math.round(hint.height),
    };
  });
  assert.ok(barCheck.docOverflow <= 1, `不应出现页面横向溢出：+${barCheck.docOverflow}px`);
  assert.ok(barCheck.toolsH <= 42, `.composer-tools 必须保持单行（实测 ${barCheck.toolsH}px）`);
  assert.ok(barCheck.sendRight <= barCheck.vw, `发送按钮不能被挤出屏幕（right=${barCheck.sendRight} > ${barCheck.vw}）`);
  for (const p of barCheck.pills) {
    assert.ok(p.h <= 40, `胶囊「${p.txt}」不能竖排折行（实测 ${p.h}px）`);
  }
  assert.ok(barCheck.hintH <= 30, `.composer-hint 不应折行撞车（实测 ${barCheck.hintH}px）`);

  // 2. 工作记忆面板：触控热区 >= 36px + 软键盘 --safe-bottom 抬升底边 + 逐层返回链（先关 + 菜单再关面板）
  await page.click('#btnMemory');
  await page.waitForSelector('#panelMemory:not([hidden])');
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--safe-bottom', '260px');
    window.dispatchEvent(new CustomEvent('safearea'));
  });
  const memCheck = await page.evaluate(() => {
    const panel = document.getElementById('panelMemory');
    const del = panel.querySelector('.mem-item-del');
    const inp = panel.querySelector('.mem-add-input');
    const usageMask = document.getElementById('usageModal');
    const strip = document.getElementById('panelStrip');
    return {
      panelBottom: Math.round(panel.getBoundingClientRect().bottom),
      vh: window.innerHeight,
      delW: Math.round(del.getBoundingClientRect().width),
      delH: Math.round(del.getBoundingClientRect().height),
      inpFont: parseFloat(getComputedStyle(inp).fontSize),
      modalZ: Number(getComputedStyle(usageMask).zIndex || 0),
      stripZ: Number(getComputedStyle(strip).zIndex || 0),
    };
  });
  assert.ok(memCheck.panelBottom <= memCheck.vh - 256, `记忆面板底边应随 --safe-bottom 抬起（bottom=${memCheck.panelBottom}）`);
  assert.ok(memCheck.delW >= 34 && memCheck.delH >= 34, `记忆删除按钮热区应 >=34px（实测 ${memCheck.delW}x${memCheck.delH}）`);
  assert.ok(memCheck.inpFont >= 14, `记忆输入框字体应 >=14px（实测 ${memCheck.inpFont}px）`);
  assert.ok(memCheck.modalZ > memCheck.stripZ, `弹窗 z-index (${memCheck.modalZ}) 必须高于面板标签条 (${memCheck.stripZ})`);

  // 逐层返回：先点面板「+」菜单，再连按两次 __handleBack —— 第一次只关菜单、第二次关面板、第三次返回 false
  await page.click('.panel-plus');
  await page.waitForSelector('.panel-plus-menu:not([hidden])');
  assert.equal(await page.evaluate(() => window.__handleBack?.()), true, '第一次返回应关闭 + 菜单');
  assert.equal(await page.evaluate(() => document.querySelector('.panel-plus-menu').hidden), true, '+ 菜单应已关闭');
  assert.equal(await page.evaluate(() => document.getElementById('panelMemory').hidden), false, '仅关 + 菜单时记忆面板应保持打开');
  assert.equal(await page.evaluate(() => window.__handleBack?.()), true, '第二次返回应关闭工作记忆面板');
  assert.equal(await page.evaluate(() => document.getElementById('panelMemory').hidden), true, '工作记忆面板应已关闭');
  assert.equal(await page.evaluate(() => window.__handleBack?.()), false, '所有浮层关完后应返回 false');

  // 3. 胶囊工具栏动态渐隐 + 斜杠快捷指令浮层 + 原生触觉回调
  const fadeStart = await page.evaluate(() => {
    const p = document.getElementById('composerPills');
    return {
      overflows: p.scrollWidth > p.clientWidth + 4,
      left: p.classList.contains('has-fade-left'),
      right: p.classList.contains('has-fade-right'),
    };
  });
  if (fadeStart.overflows) {
    assert.equal(fadeStart.left, false, '未向右滚动时不应出现左侧渐隐');
    assert.equal(fadeStart.right, true, '右侧尚有隐藏胶囊时应出现右侧渐隐');
  }
  await page.click('#btnRecall');
  const hapticsAfterToggle = await page.evaluate(() => window.__haptics);
  assert.ok(hapticsAfterToggle.includes('toggle'), '切换功能胶囊应触发原生 toggle 触觉反馈');

  // 键入 / 唤出快捷指令浮层，按返回键应优先收起浮层
  await page.fill('#input', '/');
  await page.waitForSelector('.slash-menu:not([hidden])');
  assert.equal(await page.evaluate(() => window.__handleBack?.()), true, '返回键应优先关闭斜杠快捷指令浮层');
  assert.equal(await page.evaluate(() => document.querySelector('.slash-menu')?.hidden), true, '斜杠浮层应已关闭');

  // 4. 自研纸墨确认弹窗（删除会话不走原生 window.confirm，且支持返回键取消）
  let nativeDialogFired = false;
  page.on('dialog', () => { nativeDialogFired = true; });
  await page.click('#btnMenu');
  await page.waitForSelector('.session-item .s-del');
  await page.click('.session-item .s-del');
  await page.waitForSelector('.confirm-mask .confirm-card');
  assert.equal(nativeDialogFired, false, '删除会话不应弹出丑陋的原生 window.confirm');
  assert.equal(await page.evaluate(() => window.__handleBack?.()), true, '返回键应优先取消确认弹窗');
  assert.equal(await page.evaluate(() => !!document.querySelector('.confirm-mask')), false, '确认弹窗应已移除');
  assert.equal(await page.evaluate(() => window.__handleBack?.()), true, '再按一次返回应关闭侧栏抽屉');

  assert.deepEqual(errors, []);
});
