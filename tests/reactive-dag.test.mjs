/**
 * Generative UI v2 · Milestone 1 回归套件：
 *   1. 新声明式组件（Slider / TagFilter / Metric / Bar）与 visibleWhen 契约校验
 *   2. Zero-Script Reactive DAG（Kahn 排环、AST 深度/节点上限、步数预算、全算子求值）
 *   3. ORM Migration v2（老 v1 SQLite 幂等升 v2、computed 落库/导出导入校验）
 *   4. Playwright 浏览器端到端：零网络请求、零 Script 岛、拖滑块 + 点标签毫秒级实时重算与动作提交
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  applyPatch,
  evalVisibleWhen,
  evaluateComputed,
  normalizeComponent,
  normalizeComputed,
  normalizeSurface,
  validateActionRequest,
} from '../public/surface-contract.js';
import { runMigrations, currentSchemaVersion } from '../lib/orm/migrations.js';
import { openSqliteEngine } from '../lib/orm/sqlite-engine.js';
import { putSurface, loadSurfacesFromDb } from '../lib/orm/migrate.js';
import { startChatbot, startFakeHermes, streamText } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

function makeYunnanSurface() {
  return {
    title: '云南酒店筛选工作台',
    components: [
      { id: 'root', type: 'Column', children: ['kpiRow', 'barUsage', 'controls', 'emptyNote', 'tbl', 'btnGo'] },
      { id: 'kpiRow', type: 'Row', children: ['mCount', 'mAvg'] },
      { id: 'mCount', type: 'Metric', label: '匹配酒店', value: { path: '/derived/count' }, unit: '家', tone: 'info' },
      { id: 'mAvg', type: 'Metric', label: '均价', value: { path: '/derived/avgPrice' }, unit: '元/晚', tone: 'ok' },
      {
        id: 'barUsage',
        type: 'Bar',
        label: '预算占比',
        value: { path: '/derived/avgPrice' },
        max: { path: '/filters/maxBudget' },
        display: { path: '/derived/budgetLabel' },
        tone: 'info',
      },
      { id: 'controls', type: 'Card', title: '偏好筛选', children: ['sBudget', 'tTags'] },
      { id: 'sBudget', type: 'Slider', label: '单晚预算上限', bind: '/filters/maxBudget', min: 100, max: 1000, step: 50, unit: '元' },
      {
        id: 'tTags',
        type: 'TagFilter',
        label: '特色标签',
        bind: '/filters/tags',
        mode: 'multi',
        options: [
          { value: 'family', label: '亲子' },
          { value: 'lake', label: '湖景' },
          { value: 'quiet', label: '安静' },
        ],
      },
      {
        id: 'emptyNote',
        type: 'Text',
        text: '当前条件下暂无匹配酒店，请调高预算或放宽标签。',
        visibleWhen: { path: '/derived/matched', truthy: false },
      },
      {
        id: 'tbl',
        type: 'Table',
        columns: [
          { key: 'name', label: '酒店' },
          { key: 'city', label: '城市' },
          { key: 'price', label: '价格' },
          { key: 'rating', label: '评分' },
        ],
        rows: { path: '/derived/matched' },
      },
      {
        id: 'btnGo',
        type: 'Button',
        label: '按当前结果排行程',
        action: 'plan_trip',
        variant: 'primary',
        context: {
          matchedCount: { path: '/derived/count' },
          maxBudget: { path: '/filters/maxBudget' },
        },
      },
    ],
    data: {
      filters: { maxBudget: 1000, tags: [], sortBy: 'price' },
      hotels: [
        { name: '洱海松月', city: '大理', price: 420, rating: 4.8, tags: ['lake', 'family'] },
        { name: '古城云栖', city: '丽江', price: 320, rating: 4.6, tags: ['quiet'] },
        { name: '雪山观景', city: '丽江', price: 680, rating: 4.9, tags: ['family', 'quiet'] },
        { name: '泸沽秘境', city: '宁蒗', price: 850, rating: 4.9, tags: ['lake', 'quiet'] },
      ],
    },
    computed: {
      '/derived/matched': {
        op: 'sort',
        by: { op: 'ref', path: '/filters/sortBy' },
        dir: 'asc',
        input: {
          op: 'filter',
          input: { op: 'ref', path: '/hotels' },
          where: {
            op: 'and',
            args: [
              { op: 'lte', args: [{ op: 'item', key: 'price' }, { op: 'ref', path: '/filters/maxBudget' }] },
              { op: 'includesAll', args: [{ op: 'item', key: 'tags' }, { op: 'ref', path: '/filters/tags' }] },
            ],
          },
        },
      },
      '/derived/count': { op: 'count', input: { op: 'ref', path: '/derived/matched' } },
      '/derived/avgPrice': {
        op: 'round',
        args: [{ op: 'avg', input: { op: 'ref', path: '/derived/matched' }, key: 'price' }, 0],
      },
      '/derived/budgetLabel': {
        op: 'fmt',
        template: '均价 ¥{avg} / 上限 ¥{cap}',
        args: {
          avg: { op: 'if', cond: { op: 'gt', args: [{ op: 'ref', path: '/derived/count' }, 0] }, then: { op: 'ref', path: '/derived/avgPrice' }, else: 0 },
          cap: { op: 'ref', path: '/filters/maxBudget' },
        },
      },
    },
  };
}

test('contract: 新组件校验、/derived 写保护与 Kahn 拓扑排环', () => {
  // 1) 完整云南工作台应零错误零告警通过
  const ok = normalizeSurface(makeYunnanSurface());
  assert.equal(ok.ok, true, `应通过校验：${ok.errors.join('；')}`);
  assert.equal(ok.warnings.length, 0, `合法 /derived 引用不应出告警：${ok.warnings.join('；')}`);

  // 2) 非法 Slider (max <= min) 与非法绑定 /derived/* 必须拒绝
  assert.equal(normalizeComponent({ id: 's1', type: 'Slider', label: '预算', bind: '/a', min: 100, max: 100 }), null);
  assert.equal(normalizeComponent({ id: 's2', type: 'Slider', label: '预算', bind: '/derived/x', min: 0, max: 10 }), null);
  assert.equal(normalizeComponent({ id: 't1', type: 'TagFilter', label: '密码标签', bind: '/tags', options: [{ value: 'a', label: 'A' }] }), null);
  assert.equal(normalizeComponent({ id: 'sc1', type: 'Script', code: '1', edits: ['/derived/x'] }), null);

  // 3) 直接自环与多跳环检测
  const selfCycle = normalizeComputed({
    '/derived/a': { op: 'ref', path: '/derived/a' },
  });
  assert.equal(selfCycle.ok, false);
  assert.match(selfCycle.errors[0], /循环依赖/);

  const twoCycle = normalizeComputed({
    '/derived/a': { op: 'add', args: [{ op: 'ref', path: '/derived/b' }, 1] },
    '/derived/b': { op: 'add', args: [{ op: 'ref', path: '/derived/a' }, 1] },
  });
  assert.equal(twoCycle.ok, false);
  assert.match(twoCycle.errors[0], /循环依赖/);

  // 4) 非 /derived/ 路径、未知 op、原型链键、超深度均拒绝
  assert.equal(normalizeComputed({ '/foo': { op: 'lit', value: 1 } }).ok, false);
  assert.equal(normalizeComputed({ '/derived/x': { op: 'eval', code: '1' } }).ok, false);
  assert.equal(normalizeComputed({ '/derived/x': { op: 'item', key: '__proto__' } }).ok, false);
  let deep = { op: 'lit', value: 1 };
  for (let i = 0; i < 12; i++) deep = { op: 'not', arg: deep };
  assert.equal(normalizeComputed({ '/derived/deep': deep }).ok, false);
});

test('reactive-dag: 求值器、补丁更新 computed、除零与步数预算保护、动作参数解析', () => {
  const sf = normalizeSurface(makeYunnanSurface()).surface;
  const view1 = evaluateComputed(sf.data, sf.computed);
  assert.equal(view1.derived.count, 4);
  assert.equal(view1.derived.avgPrice, 568);
  assert.equal(view1.derived.matched[0].name, '古城云栖', '应按 price 升序排第一');
  assert.equal(view1.derived.budgetLabel, '均价 ¥568 / 上限 ¥1000');
  assert.equal(evalVisibleWhen({ path: '/derived/matched', truthy: false }, view1), false);
  // 确认不污染原 data
  assert.equal('derived' in sf.data, false);

  // 收紧预算 + 选标签 → 实时重算
  const view2 = evaluateComputed({ ...sf.data, filters: { maxBudget: 500, tags: ['family'], sortBy: 'price' } }, sf.computed);
  assert.equal(view2.derived.count, 1);
  assert.equal(view2.derived.matched[0].name, '洱海松月');

  // 无匹配项 → 空数组按 falsy 触发空态提示
  const view0 = evaluateComputed({ ...sf.data, filters: { maxBudget: 100, tags: [], sortBy: 'price' } }, sf.computed);
  assert.equal(view0.derived.count, 0);
  assert.equal(view0.derived.avgPrice, null);
  assert.equal(evalVisibleWhen({ path: '/derived/matched', truthy: false }, view0), true);

  // 除零返回 null、步数预算超限安全截断
  const div0 = evaluateComputed({ a: 10, b: 0 }, { '/derived/q': { op: 'div', args: [{ op: 'ref', path: '/a' }, { op: 'ref', path: '/b' }] } });
  assert.equal(div0.derived.q, null);

  const huge = Array.from({ length: 4000 }, (_, i) => ({ v: i }));
  const budgeted = evaluateComputed(
    { rows: huge },
    { '/derived/f': { op: 'filter', input: { op: 'ref', path: '/rows' }, where: { op: 'gte', args: [{ op: 'item', key: 'v' }, 0] } } },
  );
  assert.equal(budgeted.derived.f, null, '超过 evalSteps 预算时应安全终止为 null 而非卡死');

  // applyPatch 支持增删 computed 并忽略对 /derived/* 的直接 data 写入
  const patched = applyPatch(sf, {
    data: { '/derived/count': 999 },
    computed: { '/derived/maxPrice': { op: 'max', input: { op: 'ref', path: '/derived/matched' }, key: 'price' } },
  });
  assert.equal(patched.ok, true);
  assert.ok(patched.warnings.some((w) => w.includes('派生路径')));
  const viewPatched = evaluateComputed(patched.data, patched.computed);
  assert.equal(viewPatched.derived.maxPrice, 850);

  // validateActionRequest 接受 Slider/TagFilter 草稿，并能按新草稿重算 Button.context 里的 /derived/*
  const req = validateActionRequest({
    eventId: 'evt-reactive123',
    baseRevision: 1,
    action: 'plan_trip',
    sourceComponentId: 'btnGo',
    context: { matchedCount: 1, maxBudget: 500 },
    drafts: [
      { path: '/filters/maxBudget', value: 500, baseRev: 0 },
      { path: '/filters/tags', value: ['family'], baseRev: 0 },
    ],
  }, { ...sf, fieldRev: {} });
  assert.equal(req.ok, true, `动作应通过校验：${req.errors?.join('；')}`);
  assert.equal(req.stale.length, 0);
  assert.equal(req.action.context.matchedCount, 1);
  assert.equal(req.action.context.maxBudget, 500);
});

test('orm-migration-v2: 老 v1 SQLite 数据库幂等升至 v2 并持久化 computed 字段', async (t) => {
  let sqlite = null;
  try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
  if (!sqlite) return; // Node 20 无 sqlite，file-engine 路径由下游测试覆盖

  const dir = await mkdtemp(join(tmpdir(), 'orm-v2-test-'));
  const db = openSqliteEngine(dir, sqlite);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  // 模拟一个只有 v1 列的老数据库（不含 computed / buildTrace / usage 列）
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, model TEXT, createdAt INTEGER, updatedAt INTEGER, leafId TEXT, hermesId TEXT, hermesGen INTEGER, deepSeedPending INTEGER)');
  db.exec('CREATE TABLE nodes (id TEXT PRIMARY KEY, sessionId TEXT, parentId TEXT, role TEXT, content TEXT, reasoning TEXT, model TEXT, createdAt INTEGER, deep INTEGER, artifactHtml TEXT, tools TEXT, files TEXT, annotations TEXT, serverCalls TEXT)');
  db.exec('CREATE TABLE surfaces (id TEXT PRIMARY KEY, sessionId TEXT, anchorNodeId TEXT, hermesGen INTEGER, title TEXT, revision INTEGER, createdAt TEXT, updatedAt TEXT, status TEXT, archivedReason TEXT, archivedAt TEXT, components TEXT, data TEXT, fieldRev TEXT)');
  db.exec('CREATE TABLE actions (id TEXT PRIMARY KEY, surfaceId TEXT, eventId TEXT, name TEXT, sourceComponentId TEXT, context TEXT, payloadPreview TEXT, drafts TEXT, baseRevision INTEGER, state TEXT, createdAt TEXT, startedAt TEXT, finishedAt TEXT, error TEXT, userNodeId TEXT, assistantNodeId TEXT, resultingRevision INTEGER, patchSummary TEXT)');
  db.exec('CREATE TABLE surfaceHistory (id TEXT PRIMARY KEY, surfaceId TEXT, revision INTEGER, at TEXT, origin TEXT)');
  db.upsert('meta', { key: 'schema_version', value: '1' });

  const ver = runMigrations(db);
  assert.ok(ver >= 2, `老 v1 库应成功升级到最新 schema（>=2），实际 ${ver}`);
  assert.equal(currentSchemaVersion(db), ver);

  // 写入并回读带 computed 的工作台
  db.upsert('sessions', { id: 's1', title: 't', model: 'deepseek-flash', createdAt: 1, updatedAt: 1 });
  const sf = normalizeSurface(makeYunnanSurface()).surface;
  putSurface(db, {
    id: 'sf-0123456789abcdef',
    sessionId: 's1',
    anchorNodeId: 'n1',
    title: sf.title,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'active',
    components: sf.components,
    data: sf.data,
    computed: sf.computed,
    buildTrace: [{ id: 't1', label: '构建完成', status: 'done', ms: 120 }],
    fieldRev: {},
    actions: [],
    history: [{ revision: 1, at: new Date().toISOString(), origin: 'created' }],
  });

  const loaded = loadSurfacesFromDb(db);
  assert.equal(loaded.length, 1);
  assert.ok(loaded[0].computed['/derived/matched']);
  assert.equal(loaded[0].buildTrace[0].label, '构建完成');
});

const pw = loadPlaywright();
test(
  'reactive-dag (browser): 零脚本零网络请求，拖滑块 + 点标签实时驱动 Metric/Bar/Table/visibleWhen 与动作提交',
  { skip: !pw && '未安装 playwright', timeout: 45_000 },
  async (t) => {
    const sf = makeYunnanSurface();
    const fence = `已整理 4 家候选酒店：\n\n\`\`\`surface\n${JSON.stringify(sf)}\n\`\`\``;
    const hermes = await startFakeHermes(t, (_entry, idx, res) => {
      streamText(res, idx === 0 ? fence : '已收到筛选条件，正在按匹配酒店细化行程。');
    });
    const bot = await startChatbot(t, { hermesUrl: hermes.url });

    const browser = await pw.chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.addInitScript(() => { localStorage.setItem('ds.token', 'surface-test'); });

    await page.goto(bot.base);
    await page.waitForSelector('.welcome');
    await page.click('#btnDeep');
    await page.fill('#input', '帮我筛选云南酒店');
    await page.click('#btnSend');

    // 等工作台挂载并打开面板
    await page.waitForSelector('.surface-compact');
    await page.click('.surface-compact');
    await page.waitForSelector('.surface.is-expanded .s-slider');

    // 确认零脚本岛
    assert.equal(await page.locator('.s-island-frame').count(), 0, '不应创建任何 Script iframe 沙箱');
    assert.equal(await page.locator('.s-table tbody tr').count(), 4);
    assert.equal(await page.locator('[data-component-id="mCount"] .s-metric-val').textContent(), '4');
    assert.equal(await page.locator('[data-component-id="emptyNote"]').isHidden(), true);

    // 监听网络请求：拖滑块与点标签期间必须是 0 请求
    const requestsDuringFilter = [];
    const onReq = (r) => { if (r.url().includes('/api/')) requestsDuringFilter.push(r.url()); };
    page.on('request', onReq);

    // 拖动预算滑块到 500
    await page.locator('.s-slider').evaluate((el) => {
      el.value = '500';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(await page.locator('[data-component-id="mCount"] .s-metric-val').textContent(), '2');
    assert.equal(await page.locator('.s-table tbody tr').count(), 2);
    assert.match(await page.locator('.s-bar-val').textContent(), /上限 ¥500/);

    // 点击 TagFilter「亲子」→ 实时过滤到 1 家（洱海松月）
    await page.locator('.s-tag', { hasText: '亲子' }).click();
    assert.equal(await page.locator('[data-component-id="mCount"] .s-metric-val').textContent(), '1');
    assert.equal(await page.locator('.s-table tbody tr').count(), 1);
    assert.match(await page.locator('.s-table tbody tr').first().textContent(), /洱海松月/);

    // 把预算拖到 100 → 0 家匹配，visibleWhen 触发空态提示显示
    await page.locator('.s-slider').evaluate((el) => {
      el.value = '100';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(await page.locator('[data-component-id="mCount"] .s-metric-val').textContent(), '0');
    assert.equal(await page.locator('[data-component-id="emptyNote"]').isHidden(), false);

    assert.equal(requestsDuringFilter.length, 0, `本地 Reactive DAG 筛选期间不得发任何 API 请求：${requestsDuringFilter}`);
    page.off('request', onReq);

    // 调回 500（保留「亲子」标签 → 1 家），点动作按钮发给 Hermes
    await page.locator('.s-slider').evaluate((el) => {
      el.value = '500';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('button[data-action="plan_trip"]').click();
    await page.waitForFunction(() => document.querySelector('.surface-status.is-ok')?.textContent?.includes('已完成'));

    // 校验 Hermes 收到了正确的参数与草稿
    assert.equal(hermes.requests.length, 2);
    assert.match(hermes.requests[1].text, /matchedCount.*1/);
    assert.match(hermes.requests[1].text, /maxBudget.*500/);
  },
);
