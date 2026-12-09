/**
 * 文档体检脚本自己也得被测——否则它「永远绿灯」和不存在没区别。
 *
 * 反向验证三条：
 *   - 写一个不存在的提交号 → 必须红灯（我上一轮真的写错过：`83f9e0a`）；
 *   - 指向不存在的文件 → 必须红灯；
 *   - 标了「未落地」的计划项、`data/` 运行时路径、历史说明（已删除）→ 不该误伤。
 *
 * 另外确认仓库里**真实的**文档(current ROADMAP/README/docs)是干净的。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const run = (...args) => spawnSync(process.execPath, [join(ROOT, 'scripts/check-roadmap.mjs'), ...args], {
  cwd: ROOT,
  encoding: 'utf8',
});

test('文档体检：仓库里现有的 ROADMAP / README / docs 是对得上仓库现状的', () => {
  const r = run();
  assert.equal(r.status, 0, `文档与仓库不一致：\n${r.stderr || r.stdout}`);
  assert.match(r.stdout, /文档体检通过/);
});

test('文档体检：写错提交号、指向不存在的文件都要红灯；计划项与运行时路径不误伤', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'roadmap-check-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = async (name, text) => {
    const path = join(dir, name);
    await writeFile(path, text);
    return path;
  };

  const badHash = await file('bad-hash.md', '历史：`deadbeef` 那个提交\n');
  const badHashResult = run(badHash);
  assert.equal(badHashResult.status, 1, '不存在的提交号必须红灯');
  assert.match(badHashResult.stderr, /提交号 deadbeef/);

  const badFile = await file('bad-file.md', '实现在 `lib/nope/missing.ts` 里\n');
  const badFileResult = run(badFile);
  assert.equal(badFileResult.status, 1, '指向不存在的文件必须红灯');
  assert.match(badFileResult.stderr, /lib\/nope\/missing\.ts/);

  // 计划项 / 运行时数据 / 历史说明：都不是「现在仓库里有什么」的断言
  const fine = await file('fine.md', [
    '下一步做 `scripts/not-yet-written.mjs`（未落地）',
    '状态落在 `data/workbot.db.json`',
    '> 已删除：`lib/tools.js`、`lib/extract.js`',
    '真的文件：`lib/build-info.ts`',
  ].join('\n'));
  const fineResult = run(fine);
  assert.equal(fineResult.status, 0, `不该误伤：\n${fineResult.stderr}`);
});
