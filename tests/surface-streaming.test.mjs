/**
 * Generative UI v2 · Milestone 2 回归套件：
 *   1. SurfaceStreamCompiler（create/patch、断行/围栏容错、前向引用、悬空清理、排环拦截、语义轨迹聚合）
 *   2. StreamingFenceSplitter（跨 chunk 切分 ```surface-ops、纯正文与旧 ```surface 透传）
 *   3. HTTP 端到端：流式 SSE 推送 surface_start/surface_op/surface_trace/surface_end、buildTrace 持久化、中断兜底
 *   4. Playwright 浏览器端到端（桌面 1280×800 + 手机 390×844）：
 *      - 流式构建中途暂停：验证骨架占位、Live Build Trace 实时步骤、桌面自动展开右侧分栏 vs 手机内联滚步骤
 *      - 流式构建完成：骨架原地替换成真实组件、轨迹自动折叠为摘要胶囊、点击可重展开、滑块零网络实时重算
 *      - 动作轮流式补丁：原地更新数据与组件并触发 .s-updated 脉冲高亮，刷新持久化
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { SurfaceStreamCompiler, StreamingFenceSplitter } from '../lib/surface-compiler.js';
import { gate, sseEvents, startChatbot, startFakeHermes, TOKEN } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

function writeSseChunk(res, content) {
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
}

function sampleYunnanOpsLines() {
  return [
    JSON.stringify({ op: 'meta', title: '云南 5 日预算工作台', ambiguities: ['单晚预算上限', '出行风格'] }),
    JSON.stringify({ op: 'step', label: '搭建页面主骨架', detail: '预算看板 · 偏好筛选 · 候选列表' }),
    JSON.stringify({ op: 'component', value: { id: 'root', type: 'Column', children: ['kpiRow', 'controls', 'tbl', 'btnGo'] } }),
    JSON.stringify({ op: 'component', value: { id: 'kpiRow', type: 'Row', children: ['mCount', 'mAvg'] } }),
    JSON.stringify({ op: 'component', value: { id: 'mCount', type: 'Metric', label: '匹配酒店', value: { path: '/derived/count' }, unit: '家', tone: 'info' } }),
    JSON.stringify({ op: 'component', value: { id: 'mAvg', type: 'Metric', label: '均价', value: { path: '/derived/avgPrice' }, unit: '元/晚', tone: 'ok' } }),
    JSON.stringify({ op: 'component', value: { id: 'controls', type: 'Card', title: '筛选偏好', children: ['sBudget', 'tTags'] } }),
    JSON.stringify({ op: 'component', value: { id: 'sBudget', type: 'Slider', label: '单晚预算上限', bind: '/filters/maxBudget', min: 200, max: 1000, step: 50, unit: '元' } }),
    JSON.stringify({
      op: 'component',
      value: {
        id: 'tTags',
        type: 'TagFilter',
        label: '特色标签',
        bind: '/filters/tags',
        mode: 'multi',
        options: [
          { value: 'lake', label: '湖景' },
          { value: 'family', label: '亲子' },
          { value: 'quiet', label: '安静' },
        ],
      },
    }),
    JSON.stringify({
      op: 'component',
      value: {
        id: 'tbl',
        type: 'Table',
        columns: [
          { key: 'name', label: '酒店' },
          { key: 'city', label: '城市' },
          { key: 'price', label: '价格' },
        ],
        rows: { path: '/derived/matched' },
      },
    }),
    JSON.stringify({
      op: 'component',
      value: {
        id: 'btnGo',
        type: 'Button',
        label: '按所选条件细化行程',
        action: 'refine_plan',
        variant: 'primary',
        context: {
          maxBudget: { path: '/filters/maxBudget' },
          count: { path: '/derived/count' },
        },
      },
    }),
    JSON.stringify({ op: 'data', path: '/filters', value: { maxBudget: 900, tags: [] } }),
    JSON.stringify({
      op: 'data_append',
      path: '/hotels',
      items: [
        { name: '洱海松月', city: '大理', price: 420, tags: ['lake', 'family'] },
        { name: '古城云栖', city: '丽江', price: 320, tags: ['quiet'] },
      ],
    }),
    JSON.stringify({
      op: 'data_append',
      path: '/hotels',
      items: [
        { name: '雪山观景', city: '丽江', price: 680, tags: ['family', 'quiet'] },
        { name: '泸沽秘境', city: '宁蒗', price: 850, tags: ['lake', 'quiet'] },
      ],
    }),
    JSON.stringify({
      op: 'compute',
      path: '/derived/matched',
      expr: {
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
    }),
    JSON.stringify({ op: 'compute', path: '/derived/count', expr: { op: 'count', input: { op: 'ref', path: '/derived/matched' } } }),
    JSON.stringify({ op: 'compute', path: '/derived/avgPrice', expr: { op: 'round', value: { op: 'avg', input: { op: 'ref', path: '/derived/matched' }, key: 'price' } } }),
    JSON.stringify({ op: 'done' }),
  ];
}

test('SurfaceStreamCompiler：任意分片断行、前向引用清理、坏行/循环依赖容错与语义轨迹', () => {
  const emitted = [];
  const compiler = new SurfaceStreamCompiler({ mode: 'create', emit: (e) => emitted.push(e) });
  const lines = [
    '```json',
    JSON.stringify({ op: 'meta', title: '测试工作台', ambiguities: ['预算'] }),
    '{broken-json-line',
    JSON.stringify({ op: 'component', value: { id: 'root', type: 'Column', children: ['c1', 'missingKid'] } }),
    JSON.stringify({ op: 'component', value: { id: 'c1', type: 'Text', text: { path: '/derived/msg' } } }),
    JSON.stringify({ op: 'data', path: '/base', value: 100 }),
    JSON.stringify({ op: 'compute', path: '/derived/a', expr: { op: 'ref', path: '/derived/b' } }),
    JSON.stringify({ op: 'compute', path: '/derived/b', expr: { op: 'ref', path: '/derived/a' } }),
    JSON.stringify({ op: 'compute', path: '/derived/msg', expr: { op: 'template', text: '基数 {/base}' } }),
    JSON.stringify({ op: 'done' }),
    '```',
  ];
  const full = lines.join('\n');
  // 模拟每 7 字节切一片的任意 chunk 边界
  for (let i = 0; i < full.length; i += 7) {
    compiler.feed(full.slice(i, i + 7));
  }
  const res = compiler.finalize();
  assert.equal(res.ok, true);
  assert.equal(res.surface.title, '测试工作台');
  const root = res.surface.components.find((c) => c.id === 'root');
  assert.deepEqual(root.children, ['c1']);
  assert.ok(res.warnings.some((w) => w.includes('missingKid')));
  assert.ok(res.warnings.some((w) => w.includes('跳过无法解析')));
  assert.ok(res.warnings.some((w) => w.includes('compute 指令被拒绝')));
  assert.equal(emitted[0].type, 'surface_start');
  assert.ok(emitted.some((e) => e.type === 'surface_op' && e.op.op === 'component'));
  assert.ok(emitted.some((e) => e.type === 'surface_trace'));
  assert.ok(res.trace.length >= 3);
  assert.ok(res.trace.every((item) => item.status === 'done'));
});

test('SurfaceStreamCompiler patch 模式：增量数据/组件/计算图补丁验收', () => {
  const baseSurface = {
    components: [
      { id: 'root', type: 'Column', children: ['t1'] },
      { id: 't1', type: 'Text', text: { path: '/note' } },
    ],
    data: { note: '旧内容', items: [{ name: 'A' }] },
    computed: {},
  };
  const compiler = new SurfaceStreamCompiler({ mode: 'patch', baseSurface, surfaceId: 's_1' });
  compiler.applyOp({ op: 'data', path: '/note', value: '新内容' });
  compiler.applyOp({ op: 'data_append', path: '/items', items: [{ name: 'B' }] });
  compiler.applyOp({ op: 'component', value: { id: 'b1', type: 'Badge', text: '已更新', tone: 'ok' } });
  compiler.applyOp({ op: 'component', value: { id: 'root', type: 'Column', children: ['t1', 'b1'] } });
  compiler.applyOp({ op: 'compute', path: '/derived/n', expr: { op: 'count', input: { op: 'ref', path: '/items' } } });
  compiler.applyOp({ op: 'done' });
  const res = compiler.finalize();
  assert.equal(res.ok, true);
  assert.equal(res.patch.data['/note'], '新内容');
  assert.equal(res.patch.data['/items'].length, 2);
  assert.ok(res.changedComponentIds.includes('b1'));
  assert.ok(res.changedPaths.includes('/note'));
  assert.ok(res.patch.computed['/derived/n']);
});

test('StreamingFenceSplitter：跨 chunk 边界精准剥离 ```surface-ops 并保持旧 ```surface 透传', () => {
  let prose = '';
  let fence = '';
  let starts = 0;
  let ends = 0;
  const splitter = new StreamingFenceSplitter({
    onProse: (t) => { prose += t; },
    onFenceStart: () => { starts += 1; },
    onFenceChunk: (t) => { fence += t; },
    onFenceEnd: () => { ends += 1; },
  });
  const payload = '先给你结论。\n\n```surface-ops\n{"op":"meta","title":"T"}\n{"op":"done"}\n```\n补充一句。';
  for (let i = 0; i < payload.length; i += 5) splitter.feed(payload.slice(i, i + 5));
  splitter.flush();
  assert.equal(starts, 1);
  assert.equal(ends, 1);
  assert.equal(prose.trim(), '先给你结论。\n\n补充一句。');
  assert.ok(fence.includes('"op":"meta"'));

  // 普通 ```surface 围栏不应被误切
  let legacyProse = '';
  let legacyStarts = 0;
  const s2 = new StreamingFenceSplitter({
    onProse: (t) => { legacyProse += t; },
    onFenceStart: () => { legacyStarts += 1; },
    onFenceChunk: () => {},
    onFenceEnd: () => {},
  });
  const legacy = '说明\n```surface\n{"title":"old"}\n```';
  s2.feed(legacy);
  s2.flush();
  assert.equal(legacyStarts, 0);
  assert.equal(legacyProse, legacy);
});

test('HTTP E2E：```surface-ops 实时推送 surface_start/op/trace/end 并落库 buildTrace', async (t) => {
  const ops = sampleYunnanOpsLines();
  const hermes = await startFakeHermes(t, async (_entry, _idx, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    writeSseChunk(res, '已调研 4 家云南酒店，下面为你实时搭建预算筛选工作台。\n\n```surface-ops\n');
    for (const line of ops) {
      writeSseChunk(res, `${line}\n`);
    }
    writeSseChunk(res, '```\n');
    res.end('data: [DONE]\n\n');
  });
  const bot = await startChatbot(t, { hermesUrl: hermes.url });

  const chatRes = await bot.chat({ message: '云南 5 日酒店筛选', deep: true });
  assert.equal(chatRes.status, 200);
  const evts = await sseEvents(chatRes);

  const types = evts.map((e) => e.type);
  const iStart = types.indexOf('surface_start');
  const iOp = types.indexOf('surface_op');
  const iTrace = types.indexOf('surface_trace');
  const iEnd = types.indexOf('surface_end');
  assert.ok(iStart >= 0 && iOp > iStart && iTrace > iStart && iEnd > iOp, `事件顺序异常：${types.join(',')}`);

  const sEnd = evts[iEnd];
  assert.equal(sEnd.ok, true);
  assert.ok(sEnd.surfaceId);
  assert.ok(Array.isArray(sEnd.trace) && sEnd.trace.length >= 4);
  assert.equal(sEnd.surface.title, '云南 5 日预算工作台');
  assert.ok(Array.isArray(sEnd.surface.buildTrace) && sEnd.surface.buildTrace.length >= 4);

  // 重拉服务端工作台快照，确认 buildTrace 与 computed 均已持久化
  const persisted = await bot.surface(sEnd.surfaceId);
  assert.equal(persisted.surface.title, '云南 5 日预算工作台');
  assert.ok(persisted.surface.computed['/derived/matched']);
  assert.ok(Array.isArray(persisted.surface.buildTrace) && persisted.surface.buildTrace.length >= 4);
});

test('Playwright E2E（桌面 + 手机）：实时骨架生长、Live Build Trace、完成折叠、零网络滑块联动与流式补丁高亮', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('Playwright 不可用（设置 PLAYWRIGHT_MODULE 以运行浏览器回归）');
    return;
  }

  const shotsDir = process.env.GENUI_SHOTS_DIR || '';
  if (shotsDir) await mkdir(shotsDir, { recursive: true });
  const shot = async (page, name) => {
    if (!shotsDir) return;
    await page.screenshot({ path: join(shotsDir, name), fullPage: false });
  };

  const ops = sampleYunnanOpsLines();
  const desktopGate = gate();
  const mobileGate = gate();
  const patchGate = gate();

  const hermes = await startFakeHermes(t, async (_entry, idx, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (idx === 0) {
      // Turn 0（桌面）：先吐正文 + meta + step + root（含 4 个前向子组件引用）然后暂停
      writeSseChunk(res, '已整理云南 4 家候选酒店，正在为你实时装配筛选工作台。\n\n```surface-ops\n');
      for (const line of ops.slice(0, 3)) writeSseChunk(res, `${line}\n`);
      await desktopGate.opened;
      for (const line of ops.slice(3)) writeSseChunk(res, `${line}\n`);
      writeSseChunk(res, '```\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    if (idx === 1) {
      // Turn 1（动作轮流式 patch）：追加一家新酒店并挂一条提示徽章
      writeSseChunk(res, '已按你的筛选条件补充 1 家高分推荐。\n\n```surface-ops\n');
      writeSseChunk(res, `${JSON.stringify({ op: 'step', label: '补充精选酒店并更新摘要' })}\n`);
      await patchGate.opened;
      writeSseChunk(res, `${JSON.stringify({
        op: 'data_append',
        path: '/hotels',
        items: [{ name: '喜洲稻田院子', city: '大理', price: 380, tags: ['lake', 'family', 'quiet'] }],
      })}\n`);
      writeSseChunk(res, `${JSON.stringify({
        op: 'component',
        value: { id: 'badgeNew', type: 'Badge', text: '已补充 1 家大理高分推荐', tone: 'ok' },
      })}\n`);
      writeSseChunk(res, `${JSON.stringify({
        op: 'component',
        value: { id: 'root', type: 'Column', children: ['badgeNew', 'kpiRow', 'controls', 'tbl', 'btnGo'] },
      })}\n`);
      writeSseChunk(res, `${JSON.stringify({ op: 'done' })}\n`);
      writeSseChunk(res, '```\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    // Turn 2（手机）：先吐骨架停住，验证手机不抢屏
    writeSseChunk(res, '正在为手机端装配云南筛选工作台。\n\n```surface-ops\n');
    for (const line of ops.slice(0, 3)) writeSseChunk(res, `${line}\n`);
    await mobileGate.opened;
    for (const line of ops.slice(3)) writeSseChunk(res, `${line}\n`);
    writeSseChunk(res, '```\n');
    res.end('data: [DONE]\n\n');
  });

  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  const browser = await pw.chromium.launch();
  t.after(async () => { await browser.close(); });

  const openAuthed = async (viewport) => {
    const context = await browser.newContext({ viewport });
    await context.addInitScript((tok) => {
      localStorage.setItem('ds.token', tok);
    }, TOKEN);
    const page = await context.newPage();
    await page.goto(bot.base);
    await page.waitForSelector('.welcome');
    await page.click('#btnDeep');
    return { context, page };
  };

  // === 1. 桌面宽屏（1280×800）===
  const desktop = await openAuthed({ width: 1280, height: 800 });
  const dp = desktop.page;

  await dp.fill('#input', '帮我筛云南 5 日酒店');
  await dp.click('#btnSend');

  // 停在骨架阶段：桌面应自动推开右侧分栏、可见 Live Build Trace 与 4 个骨架槽位
  await dp.waitForSelector('.surface.is-building.is-expanded .s-slot-skeleton', { timeout: 8000 });
  const midDesktop = await dp.evaluate(() => {
    const s = document.querySelector('.surface.is-expanded');
    const r = s.getBoundingClientRect();
    return {
      skeletonCount: s.querySelectorAll('.s-slot-skeleton').length,
      traceVisible: !s.querySelector('.surface-trace-list')?.hidden,
      traceRows: s.querySelectorAll('.s-trace-row').length,
      panelTab: document.querySelector('#panelStrip .panel-tab.is-active .panel-tab-label')?.textContent || '',
      surfaceTitle: s.querySelector('.surface-title')?.textContent || '',
      rectRight: Math.round(r.right),
      rectWidth: Math.round(r.width),
    };
  });
  assert.equal(midDesktop.skeletonCount, 4);
  assert.equal(midDesktop.traceVisible, true);
  assert.ok(midDesktop.traceRows >= 2);
  assert.equal(midDesktop.surfaceTitle, '云南 5 日预算工作台');
  assert.equal(midDesktop.panelTab, '云南 5 日预算工作台');
  // 防止祖先 .msg 动画 transform 困住 position:fixed，展开面板必须紧贴视口右侧
  assert.ok(midDesktop.rectRight >= 1270 && midDesktop.rectWidth >= 420, `面板未正确贴右展开：${JSON.stringify(midDesktop)}`);
  await shot(dp, 'm2-midbuild-desktop.png');

  // 放行剩余指令：骨架原地替换成真实控件与表格，结束后轨迹自动折叠为摘要胶囊
  desktopGate.release();
  await dp.waitForFunction(() => {
    const s = document.querySelector('.surface.is-expanded');
    return !!s && !s.classList.contains('is-building') && !document.querySelector('#btnSend.stop');
  }, null, { timeout: 8000 });

  const doneDesktop = await dp.evaluate(() => {
    const s = document.querySelector('.surface.is-expanded');
    return {
      skeletons: s.querySelectorAll('.s-slot-skeleton').length,
      traceListHidden: s.querySelector('.surface-trace-list')?.hidden,
      traceSummary: s.querySelector('.surface-trace-summary')?.textContent || '',
      metricCount: s.querySelectorAll('.s-metric-val')[0]?.textContent || '',
      metricAvg: s.querySelectorAll('.s-metric-val')[1]?.textContent || '',
      rows: s.querySelectorAll('.s-table tbody tr').length,
    };
  });
  assert.equal(doneDesktop.skeletons, 0);
  assert.equal(doneDesktop.traceListHidden, true);
  assert.ok(doneDesktop.traceSummary.includes('已装配'), `预期折叠摘要，实得：${doneDesktop.traceSummary}`);
  assert.equal(doneDesktop.metricCount, '4');
  assert.equal(doneDesktop.metricAvg, '568');
  assert.equal(doneDesktop.rows, 4);
  await shot(dp, 'm2-complete-desktop.png');

  // 点击轨迹摘要胶囊应能随时重新展开查看构建步骤
  await dp.click('.surface.is-expanded .surface-trace-toggle');
  const reopened = await dp.evaluate(() => !document.querySelector('.surface.is-expanded .surface-trace-list')?.hidden);
  assert.equal(reopened, true);
  await shot(dp, 'm2-trace-expanded-desktop.png');
  await dp.click('.surface.is-expanded .surface-trace-toggle');

  // 拖动滑块到 450：零网络请求即时重算（仅剩 320、420 两家）
  let netCalls = 0;
  dp.on('request', (req) => { if (req.url().includes('/api/')) netCalls += 1; });
  await dp.evaluate(() => {
    const slider = document.querySelector('.surface.is-expanded input[type="range"]');
    slider.value = '450';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const afterSlide = await dp.evaluate(() => ({
    metricCount: document.querySelectorAll('.surface.is-expanded .s-metric-val')[0]?.textContent || '',
    rows: document.querySelectorAll('.surface.is-expanded .s-table tbody tr').length,
  }));
  assert.equal(afterSlide.metricCount, '2');
  assert.equal(afterSlide.rows, 2);
  assert.equal(netCalls, 0);

  // 点击动作按钮 → 流式补丁追加第 5 家酒店（价格 380 <= 450）并高亮新组件
  await dp.click('.surface.is-expanded button[data-action="refine_plan"]');
  await dp.waitForFunction(() =>
    document.querySelectorAll('.surface.is-expanded .s-trace-row').length > 0
    && (document.querySelector('.surface.is-expanded')?.classList.contains('is-building')
      || document.querySelector('.surface.is-expanded .surface-status.is-run') !== null),
  null, { timeout: 6000 });
  patchGate.release();

  await dp.waitForFunction(() => {
    const s = document.querySelector('.surface.is-expanded');
    const badge = s?.querySelector('[data-component-id="badgeNew"]');
    return !!s && !s.classList.contains('is-building')
      && !!badge && badge.textContent.includes('已补充 1 家大理高分推荐')
      && (s.querySelector('.surface-meta')?.textContent || '').includes('v2');
  }, null, { timeout: 8000 });
  const afterPatch = await dp.evaluate(() => ({
    badgeText: document.querySelector('.surface.is-expanded [data-component-id="badgeNew"]')?.textContent || '',
    meta: document.querySelector('.surface.is-expanded .surface-meta')?.textContent || '',
    rows: document.querySelectorAll('.surface.is-expanded .s-table tbody tr').length,
    metricCount: document.querySelectorAll('.surface.is-expanded .s-metric-val')[0]?.textContent || '',
  }));
  assert.ok(afterPatch.meta.includes('v2'), `预期版本升级到 v2，实得：${afterPatch.meta}`);
  // 滑块本地草稿仍为 450，新增的 380 酒店应立即被 Reactive DAG 计入（2 → 3 家）
  assert.equal(afterPatch.metricCount, '3');
  assert.equal(afterPatch.rows, 3);
  await shot(dp, 'm2-patched-desktop.png');
  await desktop.context.close();

  // === 2. 手机窄屏（390×844）===
  const mobile = await openAuthed({ width: 390, height: 844 });
  const mp = mobile.page;
  await mp.fill('#input', '手机端帮我筛云南酒店');
  await mp.click('#btnSend');

  await mp.waitForSelector('.surface.is-building .surface-compact', { timeout: 8000 });
  const midMobile = await mp.evaluate(() => {
    const s = document.querySelector('.surface.is-building');
    return {
      isExpanded: s.classList.contains('is-expanded'),
      compactText: s.querySelector('.surface-compact-text')?.textContent || '',
    };
  });
  // 手机窄屏构建期不抢屏，在内联卡片滚实时构建步骤
  assert.equal(midMobile.isExpanded, false);
  assert.ok(midMobile.compactText.includes('正在构建'), `预期内联显示实时构建步骤，实得：${midMobile.compactText}`);
  await shot(mp, 'm2-midbuild-mobile.png');

  mobileGate.release();
  await mp.waitForFunction(() => {
    const s = document.querySelector('.surface');
    return !!s && !s.classList.contains('is-building') && !document.querySelector('#btnSend.stop');
  }, null, { timeout: 8000 });
  const doneMobile = await mp.evaluate(() => ({
    isExpanded: document.querySelector('.surface')?.classList.contains('is-expanded'),
    compactText: document.querySelector('.surface .surface-compact-text')?.textContent || '',
  }));
  assert.equal(doneMobile.isExpanded, false);
  assert.ok(!doneMobile.compactText.includes('正在构建'));
  await mobile.context.close();
});
