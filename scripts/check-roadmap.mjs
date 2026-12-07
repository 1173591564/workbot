#!/usr/bin/env node
/**
 * 路线图 / 文档的「防走样」体检。
 *
 * 为什么需要这个：AI 写的状态表最容易烂在**没人再读的那几行**上——
 * 我这次就在 ROADMAP 里写过一个不存在的提交号（`83f9e0a`），自己发现才改回来；
 * 也见过文档里指着的文件早就改名了。这类错读者不会发现，只会照着做错决定。
 *
 * 检查都是机械可判定的，不猜语义：
 *   1. 文档里出现的 7–40 位十六进制提交号，必须真的存在于 git 历史里；
 *   2. 反引号里那些「看起来是仓库内路径」的东西，必须真的存在
 *      （看得懂扩展名才算，`/api/export` 这种 URL/接口路径不算）。
 *
 * 用法：node scripts/check-roadmap.mjs [文件…]（默认扫 ROADMAP.md、README.md 与 docs/ 下除 archive/ 外的全部活跃 .md）
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 默认扫描范围：根部路线图/README + docs/ 下所有活跃 md（递归扫描子目录，自动排除 docs/archive/） */
function defaultTargets() {
  const out = ['ROADMAP.md', 'README.md'];
  const walk = (relDir) => {
    const absDir = join(ROOT, relDir);
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const rel = join(relDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'archive') continue;
        walk(rel);
      } else if (entry.name.endsWith('.md')) {
        out.push(rel);
      }
    }
  };
  walk('docs');
  return out.filter((p) => existsSync(join(ROOT, p)));
}

/**
 * 仓库里所有提交（短号与全号都收），用一次 git 调用拿全。
 * 拿不到 git（比如解压出来的部署包）就返回 null：只做文件检查，不当成失败——
 * 这个脚本是给开发/CI 用的，不是运行时的依赖。
 */
function commitIndex() {
  let raw;
  try {
    raw = execFileSync('git', ['log', '--all', '--pretty=format:%H'], { cwd: ROOT, encoding: 'utf8' });
  } catch {
    console.warn('（没有 git 历史，跳过提交号检查）');
    return null;
  }
  const set = new Set();
  for (const h of raw.split('\n').map((s) => s.trim()).filter(Boolean)) {
    set.add(h);
    for (let n = 7; n <= Math.min(40, h.length); n += 1) set.add(h.slice(0, n));
  }
  return set;
}

/* 反引号里的内容：只挑「像仓库内文件」的——带扩展名、带目录、不带空格、
   不以 / 或 URL 开头。`/api/export`、`node:sqlite`、`npm run check`、`style.css`
   （裸文件名，读者自己能在仓库里认出来）这些都不该被当成路径来校验。 */
const CODE_SPAN = /`([^`\n]{2,120})`/g;
const FILEISH = /^(?![.#~])(?![\w-]+:\/\/)[\w./@-]*\/[\w./@-]+\.(?:ts|tsx|js|mjs|cjs|css|html|json|md|yml|yaml|sql|java|kt|gradle|xml|sh|ps1|vbs|png|svg)$/i;

/* 这些行描述的不是「现在有什么」，不该按仓库现状校验：
   - 已删除 / 已移除：历史说明；
   - 未落地 / 待做 / 计划：提出来但还没写的文件（比如路线图里的 scripts/verify-deploy.mjs）。
   写文档的人用这几个词就能显式豁免，比维护一份白名单可靠。 */
const NOT_A_CLAIM = /已删除|已移除|未落地|待做|计划中|TODO/;

const files = (process.argv.slice(2).length ? process.argv.slice(2) : defaultTargets());
const commits = commitIndex();
const problems = [];

for (const rel of files) {
  const abs = isAbsolute(rel) ? rel : join(ROOT, rel);
  const text = readFileSync(abs, 'utf8');
  const lines = text.split('\n');

  lines.forEach((line, i) => {
    const where = `${rel}:${i + 1}`;
    // 1) 提交号
    if (commits) for (const m of line.matchAll(/\b[0-9a-f]{7,40}\b/g)) {
      const hash = m[0];
      // 纯数字（行号、金额、年份）不算提交号
      if (/^\d+$/.test(hash)) continue;
      if (!commits.has(hash)) problems.push(`${where} 提交号 ${hash} 在 git 历史里不存在（写错号 = 让人去查一个不存在的改动）`);
    }
    // 2) 代码块里的文件路径
    if (NOT_A_CLAIM.test(line)) return;          // 历史说明 / 计划项
    for (const m of line.matchAll(CODE_SPAN)) {
      const span = m[1].trim();
      if (!FILEISH.test(span)) continue;
      if (/^data\//.test(span)) continue;        // 运行时数据目录，不进仓库
      if (!existsSync(join(ROOT, span))) problems.push(`${where} 提到的文件不存在：${span}`);
    }
  });
}

if (problems.length) {
  console.error(`✗ 文档与仓库现状不一致（${problems.length} 处）：`);
  for (const p of problems) console.error(`  · ${p}`);
  process.exit(1);
}
console.log(`✓ 文档体检通过：${files.length} 个文件，提交号与文件引用都对得上`);
