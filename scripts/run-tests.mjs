#!/usr/bin/env node
/**
 * 严格跑测试：**任何 skipped 都算失败**。
 *
 * 为什么需要它：仓库里的浏览器测试在缺 Playwright 时会自己 skip（
 * `const skip = chromium ? false : '需要 Playwright'`）。于是「没装浏览器」和
 * 「全绿」在只看 `pass` 数量时长得一模一样——我就吃过一次：10 条静默跳过、
 * 报告上写着 41 pass，看起来还挺好。CI 里这种假绿比红更危险。
 *
 * 用法：
 *   node scripts/run-tests.mjs            # 跑 tests/ 下全部
 *   node scripts/run-tests.mjs tests/orm.test.mjs
 *   PLAYWRIGHT_MODULE=/path/to/playwright node scripts/run-tests.mjs
 */
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const targets = process.argv.slice(2);
const defaultTargets = () => readdirSync(join(ROOT, 'tests'))
  .filter((f) => f.endsWith('.test.mjs'))
  .sort()
  .map((f) => join('tests', f));
const concurrency = Number(process.env.TEST_CONCURRENCY) || 4;
const args = ['--test', `--test-concurrency=${concurrency}`, '--test-reporter=tap', ...(targets.length ? targets : defaultTargets())];

const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] });

let tap = '';
child.stdout.on('data', (chunk) => {
  tap += chunk;
  process.stdout.write(chunk);
});

child.on('close', (code) => {
  const num = (name) => {
    const m = new RegExp(`^# ${name} (\\d+)$`, 'm').exec(tap);
    return m ? Number(m[1]) : null;
  };
  const tests = num('tests');
  const pass = num('pass');
  const fail = num('fail');
  const skipped = num('skipped');
  const todo = num('todo');

  const problems = [];
  if (code !== 0) problems.push(`node --test 退出码 ${code}`);
  if (fail === null) problems.push('没解析到测试汇总（输出被截断？）');
  if (fail) problems.push(`${fail} 条失败`);
  if (skipped) problems.push(`${skipped} 条被跳过——缺依赖不该算通过`);
  if (todo) problems.push(`${todo} 条 todo`);
  if (!tests) problems.push('一条测试都没跑');

  console.log('');
  if (problems.length) {
    console.error(`✗ 测试不达标：${problems.join('；')}`);
    console.error(`  tests=${tests} pass=${pass} fail=${fail} skipped=${skipped} todo=${todo}`);
    process.exit(1);
  }
  console.log(`✓ ${pass}/${tests} 通过，0 跳过`);
});
