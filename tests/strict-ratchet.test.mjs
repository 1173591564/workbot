/**
 * strict 收口底线与 catch 报错提取工具验证。
 *
 * `noImplicitAny` 与 `useUnknownInCatchVariables` 已在 tsconfig.json 永久开启，
 * 类型检查本身由 `npm run typecheck` / `npm run check` 执行；这里快速锁住配置底线不回退，
 * 并验证服务端/浏览器两份 catch 错误提取工具行为一致。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = join(import.meta.dirname, '..');

test('strict 底线：tsconfig.json 保持 noImplicitAny / useUnknownInCatchVariables 开启且账本归零', async () => {
  const tsconfig = await readFile(join(ROOT, 'tsconfig.json'), 'utf8');
  assert.match(tsconfig, /"noImplicitAny"\s*:\s*true/, 'tsconfig.json 必须保持 noImplicitAny: true');
  assert.match(tsconfig, /"useUnknownInCatchVariables"\s*:\s*true/, 'tsconfig.json 必须保持 useUnknownInCatchVariables: true');
  const baseline = JSON.parse(await readFile(join(ROOT, 'strict-baseline.json'), 'utf8'));
  assert.equal(baseline.noImplicitAny, 0);
  assert.equal(baseline.useUnknownInCatchVariables, 0);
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
