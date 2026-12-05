/**
 * strict 收口的棘轮（scripts/check-strict.mjs）。
 *
 * 机制本身要能证明两件事，否则它就是一块装饰：
 *   1. 数量涨了就失败（新代码不能把已经收干净的地方再放开）；
 *   2. 数量降了能下调门槛（真修好之后不会永远背着旧账）。
 *
 * 顺带钉住从 catch 里取信息的那几个小工具：`err.message` 在 err 是字符串
 * 或 undefined 时会给出 undefined，用户看到一句「undefined」——这才是收口的动机。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const SCRIPT = join(ROOT, 'scripts', 'check-strict.mjs');

function runStrict(args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { code: res.status, out: `${res.stdout || ''}${res.stderr || ''}` };
}

test('账本口径：当前数量与 strict-baseline.json 一致', { timeout: 120_000 }, async () => {
  const { code, out } = runStrict([]);
  assert.equal(code, 0, `账本必须自洽：\n${out}`);
  assert.match(out, /noImplicitAny：\d+ 处待收/);
  assert.match(out, /useUnknownInCatchVariables：0 处待收/, 'catch 变量一律 unknown——这一项必须一直是 0');
});

test('数量涨了就失败：新代码不能把已经收干净的地方放开', { timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'strict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 真仓已经收到 0，没法从里面长出违规代码——所以在临时工程里放一处「忘了标注」的形参，
  // 用 --project 指过去：账本写 0 时必须红，且要告诉人怎么处理。
  const project = join(dir, 'tsconfig.json');
  await writeFile(project, JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ES2022', moduleResolution: 'bundler', noEmit: true },
    include: ['bad.ts'],
  }));
  await writeFile(join(dir, 'bad.ts'), 'export function leaky(v) { return v; }\n');
  const baseline = join(dir, 'strict-baseline.json');
  await writeFile(baseline, JSON.stringify({ noImplicitAny: 0, useUnknownInCatchVariables: 0 }));

  const { code, out } = runStrict(['--project', project, '--baseline', baseline]);
  assert.equal(code, 1, '账本更严时必须失败');
  assert.match(out, /✗ noImplicitAny 回退了：0 → [1-9]\d*/);
  assert.match(out, /--update/, '要告诉人怎么处理');
});

test('真仓现在是 0：noImplicitAny 已经收干净，棘轮只防回退', { timeout: 120_000 }, async () => {
  const real = JSON.parse(await readFile(join(ROOT, 'strict-baseline.json'), 'utf8'));
  assert.equal(real.noImplicitAny, 0, '账本必须已经收到 0——目标达成了就不该再背着旧账');
});

test('修好之后能下调门槛，且账本写进指定文件', { timeout: 120_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'strict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseline = join(dir, 'strict-baseline.json');
  await writeFile(baseline, JSON.stringify({ noImplicitAny: 999999 }));

  const first = runStrict(['--baseline', baseline, '--update']);
  assert.equal(first.code, 0);
  const written = JSON.parse(await readFile(baseline, 'utf8'));
  assert.equal(typeof written.noImplicitAny, 'number');
  assert.ok(written.noImplicitAny < 999999, '账本要变严，不能保留虚高的旧值');

  // 再跑一次：数量与账本一致 → 通过
  const second = runStrict(['--baseline', baseline]);
  assert.equal(second.code, 0, second.out);
});

test('从 catch 里取信息：字符串 / undefined / 对象 / Error 都给得出人话', { timeout: 30_000 }, async () => {
  // 两份实现（服务端 lib/errors 与浏览器 public/errors）都要验：它们必须一致
  const modules = [
    await import('../lib/errors.js'),
    await import('../public/errors.js'),
  ];
  for (const mod of modules) {
    assert.equal(mod.errorMessage(new Error('炸了')), '炸了');
    assert.equal(mod.errorMessage('字符串错误'), '字符串错误');
    assert.equal(mod.errorMessage(undefined), '未知错误', 'undefined 不能变成 "undefined"');
    assert.equal(mod.errorMessage({ message: '对象里的' }), '对象里的');
    assert.equal(mod.errorMessage({}), '未知错误');
    assert.equal(mod.errorMessage('', '备用'), '备用');
    assert.equal(mod.errorName(new TypeError('x')), 'TypeError');
    assert.equal(mod.errorName('x'), '', '不是对象就没有 name');
    assert.equal(mod.isAbortError(Object.assign(new Error('已取消'), { name: 'AbortError' })), true);
    assert.equal(mod.isAbortError(Object.assign(new Error('已取消'), { aborted: true })), true);
    assert.equal(mod.isAbortError(new Error('别的')), false);
    assert.equal(mod.errorField({ status: 404 }, 'status'), 404);
    assert.equal(mod.errorField('x', 'status'), undefined);
  }
});
