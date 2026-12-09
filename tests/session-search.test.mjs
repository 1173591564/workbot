/**
 * 侧栏会话搜索（/api/sessions?q=）。
 *
 * 验收点：
 *   - 标题命中、当前分支正文命中都能搜到，正文命中带 snippet 上下文；
 *   - 搜索范围是**当前分支**：别的分支上的内容不该搜出来（点进去是另一条，会以为搜错了）；
 *   - 空查询=全量；超长查询被截断而不是拿去当正则/报错；
 *   - 浏览器里：输入过滤、正文摘要显示、Esc/清除按钮还原、新建对话后搜索被清掉。
 *
 * 浏览器部分需要 Playwright，没装只跳过那一条（服务端部分照测）。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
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

const search = async (bot, q) => {
  const res = await fetch(`${bot.base}/api/sessions?q=${encodeURIComponent(q)}`, { headers: bot.headers });
  assert.equal(res.status, 200, `搜索接口应返回 200，实际 ${res.status}`);
  return res.json();
};

/**
 * 起一个只回纯文本的假 hermes。每轮回答都带自己的序号（回答 0 / 回答 1…），
 * 这样「两段对话的正文都能被同一个词命中」和「只命中其中一段」都能构造出来。
 */
async function setup(t, lines = null) {
  const hermes = await startFakeHermes(t, async (entry, i, res) => {
    const text = lines?.[i] ?? `回答 ${i}：这里有独一无二的关键词 橙色海豚 AlphaBeta 和别的内容。`;
    streamText(res, text);
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  return { hermes, bot };
}

test('会话搜索：标题与正文都能命中，正文带上下文片段', { timeout: 60_000 }, async (t) => {
  const { bot } = await setup(t);

  const first = await sseEvents(await bot.chat({ message: '帮我整理一下合同条款', deep: true }));
  const firstId = first.find((e) => e.type === 'session').sessionId;
  const second = await sseEvents(await bot.chat({ message: '写个旅行计划', deep: true }));
  const secondId = second.find((e) => e.type === 'session').sessionId;
  assert.notEqual(firstId, secondId);

  // 正文命中：两段对话的回答里都有那个词
  const byBody = await search(bot, '橙色海豚');
  assert.equal(byBody.query, '橙色海豚');
  assert.deepEqual(byBody.sessions.map((s) => s.id).sort(), [firstId, secondId].sort());
  assert.ok(byBody.sessions.every((s) => typeof s.snippet === 'string' && s.snippet.includes('橙色海豚')),
    '正文命中要给 snippet，不然只有一个标题，用户不知道命中了什么');
  // 片段要带上下文，不能光给关键词本身
  assert.ok(byBody.sessions.every((s) => s.snippet.replace(/…/g, '').length > '橙色海豚'.length));

  // 标题命中（提问会被用作会话标题的一部分）
  const byTitle = await search(bot, '旅行计划');
  assert.ok(byTitle.sessions.some((s) => s.id === secondId), '提问/标题里的词要能搜到');
  assert.ok(byTitle.sessions.every((s) => s.snippet === undefined || s.snippet.includes('旅行计划')));

  // 空查询 = 全量，且不带 snippet
  const all = await search(bot, '   ');
  assert.equal(all.query, '');
  assert.equal(all.sessions.length, 2);
  assert.ok(all.sessions.every((s) => s.snippet === undefined));

  // 搜不到 → 空列表而不是报错
  const none = await search(bot, '绿色企鹅');
  assert.deepEqual(none.sessions, []);

  // 大小写不敏感（拉丁字母）+ 超长查询不炸
  const lower = await search(bot, 'alphabeta');
  assert.equal(lower.sessions.length, 2);
  const upper = await search(bot, 'ALPHABETA');
  assert.equal(upper.sessions.length, 2);
  const long = await search(bot, 'x'.repeat(5000));
  assert.deepEqual(long.sessions, []);
});

test('会话搜索：只搜当前分支，别的分支上的内容不出来', { timeout: 60_000 }, async (t) => {

  const { bot } = await setup(t, ['第一版正文 蓝鲸一号', '第二版正文 红隼二号']);
  const events = await sseEvents(await bot.chat({ message: '第一版方案', deep: true }));
  const sessionId = events.find((e) => e.type === 'session').sessionId;
  const userNodeId = events.find((e) => e.type === 'user').id;

  // 回到这条提问开一个分支，问点别的
  const rewind = await bot.rewind(sessionId, userNodeId);
  assert.equal(rewind.status, 200);
  await sseEvents(await bot.chat({ sessionId, message: '换个问法', deep: true }));

  const current = await bot.session(sessionId);
  const branchText = JSON.stringify(current.messages ?? current.session?.messages ?? []);
  assert.ok(branchText.includes('红隼二号'), `当前分支上应当是新那条，实际：${branchText.slice(0, 300)}`);
  assert.ok(!branchText.includes('蓝鲸一号'), '旧分支的内容不该出现在当前分支');

  const hitNew = await search(bot, '红隼二号');
  assert.deepEqual(hitNew.sessions.map((s) => s.id), [sessionId]);

  const hitOld = await search(bot, '蓝鲸一号');
  assert.deepEqual(hitOld.sessions, [], '当前分支上看不到的内容不该被搜出来');
});

test('浏览器里搜会话：过滤、摘要、Esc 与新建后清空', { skip, timeout: 120_000 }, async (t) => {
  const { hermes, bot } = await setup(t);
  // 两段对话：一段正文含「橙色海豚」，一段标题是「季度预算表」
  const a = await sseEvents(await bot.chat({ message: '随便聊聊天气', deep: true }));   // 回答 0
  const aId = a.find((e) => e.type === 'session').sessionId;
  const b = await sseEvents(await bot.chat({ message: '季度预算表', deep: true }));     // 回答 1
  const bId = b.find((e) => e.type === 'session').sessionId;
  assert.ok(hermes.requests.length >= 2);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' });
  await context.addInitScript((token) => { localStorage.setItem('ds.token', token); }, TOKEN);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  await page.goto(bot.base);
  await page.waitForSelector('#sessionSearch');
  // 手机上侧栏是抽屉：不点菜单它整个在视口外，真点不到里面的按钮
  await page.click('#btnMenu');
  await page.waitForSelector('#app.mobile-open');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.session-item').length === 2), { what: '两条会话' });

  // 正文命中：只剩一条，且带摘要
  await page.fill('#sessionSearch', '回答 0');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.session-item').length === 1), { what: '过滤到一条' });
  assert.equal(await page.getAttribute('.session-item', 'data-id'), aId);
  const snippet = await page.textContent('.session-item .s-snippet');
  assert.ok(snippet.includes('回答 0'), `摘要要含关键词，实际：${snippet}`);
  assert.equal(await page.isVisible('#sessionSearchClear'), true);

  // 搜不到 → 空态文案里带上搜索词
  await page.fill('#sessionSearch', '绿色企鹅');
  await page.waitForSelector('.session-empty');
  assert.match(await page.textContent('.session-empty'), /绿色企鹅/);

  // Esc 还原全量
  await page.press('#sessionSearch', 'Escape');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.session-item').length === 2), { what: '还原两条' });
  assert.equal(await page.inputValue('#sessionSearch'), '');

  // 再搜一次，用清除按钮还原
  await page.fill('#sessionSearch', '预算');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.session-item').length === 1), { what: '标题过滤' });
  assert.equal(await page.getAttribute('.session-item', 'data-id'), bId);
  await page.click('#sessionSearchClear');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.session-item').length === 2), { what: '清除后两条' });

  // 搜索态下新建对话：搜索框要跟着清空，否则新会话看起来像没建成
  await page.fill('#sessionSearch', '回答 0');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.session-item').length === 1), { what: '再次过滤' });
  await page.click('#btnNew');
  await page.waitForFunction(() => document.querySelector('#sessionSearch').value === '');
  await waitFor(() => page.evaluate(() => document.querySelectorAll('.session-item').length === 2), { what: '新建后列表恢复' });

  assert.deepEqual(errors, []);
});
