#!/usr/bin/env node
/**
 * CSS 体检：这个仓库没有任何工具在管 style.css，一次「把一段规则从文件中间搬到末尾」
 * 的操作就能留下一个孤立的 `}` 或漏掉闭合括号——浏览器会容错到「看起来还行」，
 * 测试也不会红（它们断言的是布局数字和坐标），于是就这么发出去了。
 *
 * 这里只做能 100% 判定的事，不猜语法糖：
 *   1. 括号配平（`{` 与 `}` 数量相等，且任何位置都不出现负数）；
 *   2. 不允许出现顶层孤立的 `}`（闭合了不存在的块）；
 *   3. 不允许空选择器 `{}`（多半是改动残留）；
 *   4. 提醒：注释未闭合 `/*` 没有配对的 `*​/`。
 * 字符串里的括号（content: "}"）先摘掉再数。
 *
 * 退出码非 0 即失败，可直接进 CI / npm run check。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const FILE = process.argv[2] || join(ROOT, 'public', 'style.css');

let src;
try {
  src = readFileSync(FILE, 'utf8');
} catch (err) {
  console.error(`读不到 ${FILE}: ${err.message}`);
  process.exit(1);
}

/* 去掉注释和字符串字面量，只留下结构性字符 */
const stripped = src
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
  .replace(/'(?:[^'\\\n]|\\.)*'/g, "''");

const problems = [];

/* 1 + 2：逐字符扫，记录深度；顶层出现 `}` 就是孤立闭合 */
let depth = 0;
let line = 1;
for (const ch of stripped) {
  if (ch === '\n') line += 1;
  if (ch === '{') depth += 1;
  if (ch === '}') {
    depth -= 1;
    if (depth < 0) {
      problems.push(`第 ${line} 行：孤立的 \`}\`（闭合了不存在的块）`);
      depth = 0;
    }
  }
}
if (depth > 0) problems.push(`文件结束时还差 ${depth} 个 \`}\``);

/* 3：空规则块 */
for (const m of stripped.matchAll(/([^{}]*)\{\s*\}/g)) {
  const sel = m[1].split(/[;}]/).pop().trim();
  if (sel) problems.push(`空规则块：\`${sel.slice(0, 60)} {}\``);
}

/* 4：注释未闭合 */
const openComments = (src.match(/\/\*/g) || []).length;
const closeComments = (src.match(/\*\//g) || []).length;
if (openComments !== closeComments) {
  problems.push(`注释不配对：/* 出现 ${openComments} 次，*/ 出现 ${closeComments} 次`);
}

if (problems.length) {
  console.error(`✗ ${FILE} 有 ${problems.length} 处结构问题：`);
  for (const p of problems) console.error(`  · ${p}`);
  process.exit(1);
}
console.log(`✓ ${FILE} CSS 结构正常（${src.split('\n').length} 行）`);
