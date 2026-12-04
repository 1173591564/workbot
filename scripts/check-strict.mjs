#!/usr/bin/env node
/**
 * strict 收口的下行棘轮。
 *
 * 全仓开 `noImplicitAny` 一次要改四百多处，硬上就是把整个仓停摆几天；
 * 但「开了会报错，所以先不开」等于永远不开，新代码继续往里加 any。
 * 折中：把当前数量记一笔账（strict-baseline.json），之后**只许变少不许变多**。
 * 你随手修几十处、跑一次 `--update`，门槛就永久抬高一级。
 *
 *   node scripts/check-strict.mjs            # 门禁用：超了失败
 *   node scripts/check-strict.mjs --update   # 修完之后下调账本
 *   node scripts/check-strict.mjs --paths    # 顺便按文件列出还要改哪里
 *   node scripts/check-strict.mjs --project <tsconfig> --baseline <json>  # 自检：指到临时工程
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const BASELINE = path.resolve(flag('baseline', path.join(ROOT, 'strict-baseline.json')));
// --project 给自检用：拿一份刻意违规的临时工程验证「涨了就红」，不必往真仓里塞坏代码
const PROJECT = path.resolve(flag('project', path.join(ROOT, 'tsconfig.strict.json')));

/** 要盯的严格项：现在能开、且将来一定要开成 true 的 */
const FLAGS = ['noImplicitAny', 'useUnknownInCatchVariables'];

const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const run = (flagName) => {
  const res = spawnSync(
    process.execPath,
    [tsc, '--noEmit', '--pretty', 'false', '-p', PROJECT, `--${flagName}`],
    { cwd: ROOT, encoding: 'utf8' },
  );
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const errors = out.split('\n').filter((l) => /error TS\d+/.test(l));
  /** @type {Record<string, number>} */
  const byFile = {};
  for (const line of errors) {
    const file = line.split('(')[0].trim();
    byFile[file] = (byFile[file] || 0) + 1;
  }
  return { total: errors.length, byFile, out };
};

const baseline = fs.existsSync(BASELINE)
  ? JSON.parse(fs.readFileSync(BASELINE, 'utf8'))
  : {};
let blocked = 0;
const lines = [];

for (const flagName of FLAGS) {
  const { total, byFile, out } = run(flagName);
  if (/error TS50\d\d/.test(out) && total === 0) {
    console.error(`自检没跑起来（tsc 在这项上挂了）：${flagName}\n${out}`);
    process.exit(2);
  }
  const recorded = Number(baseline[flagName] ?? 0);

  if (argv.includes('--paths')) {
    console.log(`\n${flagName} 按文件（多的在前面）：`);
    for (const [file, n] of Object.entries(byFile).sort((a, b) => b[1] - a[1]).slice(0, 20)) {
      console.log(`  ${String(n).padStart(4)}  ${file}`);
    }
  }

  if (argv.includes('--update')) {
    baseline[flagName] = total;
    lines.push(`✓ ${flagName} 门槛已下调：${recorded} → ${total}（目标 0）`);
    continue;
  }

  if (total > recorded) {
    blocked += 1;
    lines.push(`✗ ${flagName} 回退了：${recorded} → ${total}`);
    for (const [file, n] of Object.entries(byFile).sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      lines.push('  ' + String(n).padStart(4) + '  ' + file);
    }
  } else if (total === recorded) {
    lines.push(`✓ ${flagName}：${total} 处待收（与账本一致，目标 0）`);
  } else {
    lines.push(`✓ ${flagName}：${total} 处待收（比账本少 ${recorded - total} 处，可以 --update 抬高门槛）`);
  }
}

console.log(lines.join('\n'));

if (argv.includes('--update')) {
  fs.writeFileSync(BASELINE, JSON.stringify(baseline, null, 2) + '\n');
  process.exit(0);
}
if (blocked) {
  console.log('\n要么把新加的地方收干净，要么（如果这是有意的中间状态）跑：');
  console.log('  node scripts/check-strict.mjs --update\n');
  process.exit(1);
}
