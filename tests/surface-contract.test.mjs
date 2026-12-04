import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyPatch,
  getPath,
  inputPaths,
  mergeDrafts,
  normalizePatch,
  normalizeSurface,
  parsePath,
  resolveContext,
  resolveDraft,
  setPath,
  splitSurface,
  validateActionRequest,
} from '../public/surface-contract.js';

/* 一个岗位比较工作台：Table + Choice + 筛选按钮，结构与简历类完全不同 */
const JOBS = {
  title: '岗位比较',
  components: [
    { id: 'root', type: 'Column', children: ['head', 'table', 'pick', 'filter', 'apply'] },
    { id: 'head', type: 'Heading', text: { path: '/heading' } },
    { id: 'table', type: 'Table', columns: [{ key: 'company', label: '公司' }, { key: 'salary', label: '薪资' }], rows: { path: '/jobs' } },
    { id: 'pick', type: 'Choice', label: '意向岗位', bind: '/selected', options: [{ value: 'a', label: 'A 公司' }, { value: 'b', label: 'B 公司' }] },
    { id: 'filter', type: 'Button', label: '只看高薪', action: 'filter_salary', context: { min: 30, note: { path: '/note' } } },
    { id: 'apply', type: 'Button', label: '生成投递信', action: 'draft_letter', context: { job: { path: '/selected' } }, variant: 'primary' },
  ],
  data: {
    heading: '两个岗位',
    jobs: [{ company: 'A 公司', salary: 35 }, { company: 'B 公司', salary: 28 }],
    selected: 'a',
    note: '',
  },
};
const snapshot = (over = {}) => ({
  surfaceId: 'sf-0123456789abcdef',
  revision: 1,
  status: 'active',
  components: JOBS.components,
  data: JSON.parse(JSON.stringify(JOBS.data)),
  fieldRev: {},
  ...over,
});

test('splitSurface takes the fence out of the reply and reports unusable ones', () => {
  const one = splitSurface('说明。\n\n```surface\n{"title":"x"}\n```\n\n结尾。');
  assert.deepEqual(one, { json: '{"title":"x"}', content: '说明。\n\n结尾。' });
  assert.equal(splitSurface('没有围栏。'), null);
  assert.equal(splitSurface('```surface\n{"title":"x"}\n'), null, '未闭合的围栏不算');

  const two = splitSurface('```surface\n{"a":1}\n```\n中间\n```surface\n{"b":2}\n```');
  assert.equal(two.json, null);
  assert.match(two.error, /只能有一个/);
  assert.equal(two.content, '中间');

  const notJson = splitSurface('```surface\n<form></form>\n```');
  assert.equal(notJson.json, null);
  assert.match(notJson.error, /不是 JSON/);
  assert.equal(notJson.content, '');
});

test('normalizeSurface keeps a valid workbench, repairs loose ends, refuses the rest', () => {
  const ok = normalizeSurface(JOBS);
  assert.equal(ok.ok, true);
  assert.equal(ok.surface.title, '岗位比较');
  assert.deepEqual(ok.surface.data, JOBS.data);
  assert.deepEqual([...inputPaths(ok.surface.components)], ['/selected']);

  // 悬空引用、环、不可达组件：能修就修
  const loose = normalizeSurface({
    components: [
      { id: 'root', type: 'Column', children: ['a', 'ghost', 'root'] },
      { id: 'a', type: 'Row', children: ['b'] },
      { id: 'b', type: 'Text', text: 'x' },
      { id: 'orphan', type: 'Text', text: '没人引用我' },
      { id: 'bad', type: 'Marquee', text: '不支持的组件' },
    ],
    data: {},
  });
  assert.equal(loose.ok, true);
  assert.deepEqual(loose.surface.components.map((c) => c.id), ['root', 'a', 'b']);
  assert.deepEqual(loose.surface.components[0].children, ['a']);
  assert.ok(loose.warnings.length >= 3);

  // 缺 root / 首轮带 patch / data 不是对象：拒绝
  assert.equal(normalizeSurface({ components: [{ id: 'a', type: 'Text', text: 'x' }], data: {} }).ok, false);
  assert.equal(normalizeSurface({ patch: {}, components: JOBS.components, data: {} }).ok, false);
  assert.equal(normalizeSurface({ components: JOBS.components, data: [] }).ok, false);

  // 凭据类字段整份拒绝；没绑定的输入自动补默认值
  const secret = normalizeSurface({
    components: [
      { id: 'root', type: 'Column', children: ['pw', 'ok'] },
      { id: 'pw', type: 'TextField', label: '登录密码', bind: '/password' },
      { id: 'ok', type: 'Checkbox', label: '同意', bind: '/agree' },
    ],
    data: {},
  });
  assert.equal(secret.ok, true);
  assert.deepEqual(secret.surface.components.map((c) => c.id), ['root', 'ok']);
  assert.deepEqual(secret.surface.data, { agree: false });
});

test('applyPatch touches only the listed paths and records what really changed', () => {
  const base = { title: '', components: JOBS.components, data: JSON.parse(JSON.stringify(JOBS.data)) };
  const applied = applyPatch(base, {
    data: { '/selected': 'b', '/note': '', '/nope': 1, '/jobs/0/salary': 40, '/heading': '两个岗位' },
    components: [{ id: 'pick', type: 'Choice', label: '意向岗位（改）', bind: '/selected', options: [{ value: 'a', label: 'A' }] }],
    remove: ['filter', 'root'],
  });
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.changedPaths, ['/selected', '/jobs/0/salary']);
  assert.deepEqual(applied.appliedPaths.sort(), ['/heading', '/jobs/0/salary', '/note', '/selected']);
  assert.equal(applied.data.selected, 'b');
  assert.equal(applied.data.jobs[0].salary, 40);
  assert.equal(applied.data.jobs[1].salary, 28);
  assert.ok(applied.warnings.some((w) => w.includes('/nope')));
  assert.ok(applied.warnings.some((w) => w.includes('root')));
  assert.deepEqual(applied.components.map((c) => c.id), ['root', 'head', 'table', 'pick', 'apply']);
  assert.deepEqual(applied.components[0].children, ['head', 'table', 'pick', 'apply']);
  // 纯函数：不改入参
  assert.equal(base.data.selected, 'a');
  assert.equal(base.components.length, 6);

  // 补丁不能凭空造结构
  const grow = applyPatch(base, { data: { '/new/deep/path': 1 }, components: [], remove: [] });
  assert.equal(grow.ok, true);
  assert.deepEqual(grow.changedPaths, []);
  assert.equal(grow.data.new, undefined);
});

test('normalizePatch keeps exactly what the dry run accepted', () => {
  const surface = snapshot();
  const checked = normalizePatch({
    patch: { data: { '/selected': 'b', '/nope': 1 }, components: [{ id: 'x', type: 'Nope' }], remove: ['ghost'] },
  }, surface);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.patch.data, { '/selected': 'b' });
  assert.deepEqual(checked.patch.components, []);
  assert.deepEqual(checked.patch.remove, []);
  assert.equal(normalizePatch({ title: 'x' }, surface).ok, false);
  assert.equal(normalizePatch({ patch: { data: [] } }, surface).ok, false);
});

test('mergeDrafts keeps untouched drafts, drops matching ones and flags same-field conflicts', () => {
  const drafts = {
    '/selected': { value: 'b', baseRev: 1 },      // 服务端没碰
    '/note': { value: '', baseRev: 1 },           // 服务端改成了同样的值
    '/heading': { value: '我的标题', baseRev: 1 }, // 服务端改成了别的值 → 冲突
  };
  const next = snapshot({ revision: 3, data: { ...JOBS.data, heading: '新的标题' }, fieldRev: { '/note': 2, '/heading': 3 } });
  const merged = mergeDrafts(drafts, next);
  assert.deepEqual(merged.conflicts, ['/heading']);
  assert.deepEqual(Object.keys(merged.drafts).sort(), ['/heading', '/selected']);
  assert.equal(merged.drafts['/selected'].baseRev, 1);
  assert.deepEqual(merged.drafts['/heading'].conflict, { value: '新的标题', rev: 3 });

  // 冲突处理：用服务端的 / 保留自己的（baseRev 推到最新，下次不再冲突）
  assert.deepEqual(Object.keys(resolveDraft(merged.drafts, next, '/heading', 'server')), ['/selected']);
  const mine = resolveDraft(merged.drafts, next, '/heading', 'mine');
  assert.equal(mine['/heading'].value, '我的标题');
  assert.equal(mine['/heading'].baseRev, 3);
  assert.equal(mine['/heading'].conflict, undefined);
  assert.deepEqual(mergeDrafts(mine, next).conflicts, []);
});

test('validateActionRequest accepts declared actions and refuses stale or forged ones', () => {
  const surface = snapshot({ revision: 2, fieldRev: { '/selected': 2 } });
  const ok = validateActionRequest({
    eventId: 'evt-00000001',
    baseRevision: 2,
    action: 'draft_letter',
    sourceComponentId: 'apply',
    context: { job: 'b' },
    drafts: [{ path: '/selected', value: 'b', baseRev: 2 }],
  }, surface);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.stale, []);
  assert.deepEqual(ok.action.context, { job: 'b' });       // 路径参数按「快照 + 草稿」解析
  assert.deepEqual(ok.action.drafts, [{ path: '/selected', value: 'b', baseRev: 2 }]);

  // 没有输入组件绑定的路径不能有草稿：忽略，不能拿它去改动作参数
  const unbound = validateActionRequest({
    eventId: 'evt-00000011', baseRevision: 2, action: 'filter_salary', context: { min: 30, note: '伪造的备注' },
    drafts: [{ path: '/note', value: '伪造的备注', baseRev: 0 }],
  }, surface);
  assert.equal(unbound.ok, true);
  assert.deepEqual(unbound.action.drafts, []);
  assert.deepEqual(unbound.action.context, { min: 30, note: '' });

  // 字面量参数以组件声明为准，客户端改不了；未声明的键直接拒绝
  const filter = validateActionRequest({
    eventId: 'evt-00000002', baseRevision: 2, action: 'filter_salary', context: { min: 1 },
  }, surface);
  assert.deepEqual(filter.action.context, { min: 30, note: '' });
  const extra = validateActionRequest({
    eventId: 'evt-00000003', baseRevision: 2, action: 'filter_salary', context: { min: 30, extra: true },
  }, surface);
  assert.equal(extra.ok, false);

  // 过期：动作参数指向的字段在客户端看到的版本之后被改过
  const staleBase = validateActionRequest({
    eventId: 'evt-00000004', baseRevision: 1, action: 'draft_letter', context: { job: 'a' },
  }, surface);
  assert.deepEqual(staleBase.stale, ['/selected']);
  // 过期：草稿基于旧版本
  const staleDraft = validateActionRequest({
    eventId: 'evt-00000005', baseRevision: 2, action: 'draft_letter', context: { job: 'a' },
    drafts: [{ path: '/selected', value: 'b', baseRev: 1 }],
  }, surface);
  assert.deepEqual(staleDraft.stale, ['/selected']);
  // 对不上：客户端传来的参数值和服务端解析的不一致
  const forged = validateActionRequest({
    eventId: 'evt-00000006', baseRevision: 2, action: 'draft_letter', context: { job: 'b' },
  }, surface);
  assert.deepEqual(forged.stale, ['/selected']);

  for (const bad of [
    { eventId: 'short', baseRevision: 2, action: 'draft_letter' },
    { eventId: 'evt-00000007', baseRevision: 0, action: 'draft_letter' },
    { eventId: 'evt-00000008', baseRevision: 2, action: 'Drop Table' },
    { eventId: 'evt-00000009', baseRevision: 2, action: 'draft_letter', sourceComponentId: 'filter' },
    { eventId: 'evt-00000010', baseRevision: 2, action: 'draft_letter', drafts: [{ path: '/selected', value: { bad: true }, baseRev: 0 }] },
    { eventId: 'evt-00000012', baseRevision: 2, action: 'draft_letter', drafts: [{ path: '/selected', value: 'a', baseRev: -1 }] },
    'not an object',
  ]) {
    assert.equal(validateActionRequest(bad, surface).ok, false, JSON.stringify(bad));
  }
});

test('paths follow JSON Pointer rules and cannot reach the prototype chain', () => {
  assert.deepEqual(parsePath('/a/b~1c/0'), ['a', 'b/c', '0']);
  // 裸 ~ 不是合法转义：放行它就等于让「/a~b」和规范写法「/a~0b」指向同一个键
  // 却是两个字符串身份（fieldRev / drafts / edits 全按字符串比对）
  assert.deepEqual(parsePath('/a~0b'), ['a~b']);
  for (const bad of ['a', '', '/', '/__proto__/x', '/a/__proto__', '/a/constructor', '//', '/a~b', '/a~2', '/x/~']) {
    assert.equal(parsePath(bad), null, bad);
  }
  const data = { a: { 'b/c': [{ x: 1 }] } };
  assert.equal(getPath(data, '/a/b~1c/0/x'), 1);
  assert.equal(getPath(data, '/a/b~1c/1/x'), undefined);
  assert.equal(getPath(data, '/a/0/x'), undefined);
  assert.equal(setPath(data, '/a/b~1c/0/x', 2), true);
  assert.equal(data.a['b/c'][0].x, 2);
  assert.equal(setPath(data, '/a/b~1c/1/x', 3), false, '数组不能跳号写入');
  assert.equal(setPath(data, '/missing/x', 1), false, '不创建中间层');
  assert.deepEqual(resolveContext({ a: { path: '/a/b~1c/0/x' }, b: 7, c: { path: '/nope' } }, data), { a: 2, b: 7, c: null });
});

/* 脚本岛：拖动排序器 + 一个动作。edits/actions 都在组件里声明 */
const SCRIPTED = {
  title: '岗位排序器',
  components: [
    { id: 'root', type: 'Column', children: ['head', 'cmp'] },
    { id: 'head', type: 'Heading', text: '拖滑块，排名实时变' },
    {
      id: 'cmp',
      type: 'Script',
      title: '权重调节',
      height: 420,
      code: 'wb.onState(function(s){ /* render */ });',
      edits: ['/weights/salary', '/weights/commute'],
      actions: { pick_top: { label: '深入调研第一名' } },
    },
  ],
  data: {
    jobs: [{ company: 'A 公司', salary: 35 }, { company: 'B 公司', salary: 28 }],
    weights: { salary: 5, commute: 5 },
  },
};

test('normalizeSurface keeps valid script islands and refuses broken ones', () => {
  const ok = normalizeSurface(JSON.parse(JSON.stringify(SCRIPTED)));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const cmp = ok.surface.components.find((c) => c.type === 'Script');
  assert.deepEqual(cmp.edits, ['/weights/salary', '/weights/commute']);
  assert.deepEqual(cmp.actions, { pick_top: { label: '深入调研第一名' } });
  // 脚本路径和输入组件的 bind 一样是「字段」：草稿不会被三方合并丢掉
  assert.ok(inputPaths(ok.surface.components).has('/weights/salary'));

  const variants = [
    ['没有 edits', (s) => { const c = s.components[2]; delete c.edits; }],
    ['edits 不是合法路径', (s) => { s.components[2].edits = ['weights']; }],
    ['edits 碰凭据路径', (s) => { s.components[2].edits = ['/weights/salary', '/user/password']; }],
    ['code 为空', (s) => { s.components[2].code = '  '; }],
    ['code 超长', (s) => { s.components[2].code = ` ${'x'.repeat(31_000)}`; }],
    ['actions 形状不对', (s) => { s.components[2].actions = { pick_top: { label: 5 } }; }],
    ['actions 名字不是 snake_case', (s) => { s.components[2].actions = { PickTop: { label: 'x' } }; }],
  ];
  for (const [what, mutate] of variants) {
    const input = JSON.parse(JSON.stringify(SCRIPTED));
    mutate(input);
    const result = normalizeSurface(input);
    const survived = result.ok && result.surface.components.some((c) => c.type === 'Script');
    assert.equal(survived, false, `${what} 应该被丢弃或拒绝`);
  }
});

test('validateActionRequest accepts script actions with payload and script drafts', () => {
  const surface = snapshot({
    revision: 2,
    components: [
      { id: 'root', type: 'Column', children: ['cmp'] },
      {
        id: 'cmp', type: 'Script', code: 'x',
        edits: ['/weights/salary'],
        actions: { pick_top: { label: '深入调研第一名' } },
      },
    ],
    data: { weights: { salary: 5 }, jobs: [] },
    fieldRev: {},
  });

  // 合法：payload 自由形状（数组也行），草稿用脚本路径、值形状不受输入组件类型限制
  const ok = validateActionRequest({
    eventId: 'evt-script0001', baseRevision: 2, action: 'pick_top', sourceComponentId: 'cmp',
    payload: { ranked: ['A 公司', 'B 公司'], formula: 'salary*w1' },
    drafts: [{ path: '/weights/salary', value: 8, baseRev: 0 }],
  }, surface);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.action.payload, { ranked: ['A 公司', 'B 公司'], formula: 'salary*w1' });
  assert.deepEqual(ok.action.drafts, [{ path: '/weights/salary', value: 8, baseRev: 0 }]);

  // 没声明的动作/payload 给按钮/payload 超长：拒
  for (const bad of [
    { eventId: 'evt-script0002', baseRevision: 2, action: 'nuke_all', sourceComponentId: 'cmp' },
    { eventId: 'evt-script0003', baseRevision: 2, action: 'pick_top', sourceComponentId: 'cmp', payload: 'x'.repeat(5_000) },
    // 字面量里写 __proto__ 不会产生自有键，真正的原型链键要用 JSON.parse 造
    { eventId: 'evt-script0004', baseRevision: 2, action: 'pick_top', sourceComponentId: 'cmp', payload: JSON.parse('{"a":{"__proto__":{}}}') },
  ]) {
    assert.equal(validateActionRequest(bad, surface).ok, false, JSON.stringify(bad));
  }

  // payload 属于脚本动作：按钮动作不许带
  const buttonSurface = snapshot();
  assert.equal(validateActionRequest({
    eventId: 'evt-script0005', baseRevision: 1, action: 'draft_letter', sourceComponentId: 'apply', payload: {},
  }, buttonSurface).ok, false);
});
