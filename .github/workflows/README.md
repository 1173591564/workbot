# CI 门禁说明

[ci.yml](ci.yml) 是本仓库唯一的 GitHub Actions 门禁工作流，在每次 Push / PR 上运行三组矩阵（`Node 20 · file`、`Node 22 · file`、`Node 22 · sqlite`）。本地等价命令：

```bash
npm run check      # build:memory + style.css 结构体检 + 活跃文档引用体检（check-roadmap）+ TS 严格度棘轮（check-strict）
npm run typecheck  # build:memory + tsc --noEmit
npm run build      # build:memory + tsc（发射 .js，已 gitignore）
npm run gate       # 上述三项串行合集
npm test           # 全量测试（150+ 用例），强制要求 skipped=0
```

`npm test` 需要 Playwright（本地可通过 `PLAYWRIGHT_MODULE` 指向本地 `playwright` 模块路径）才能覆盖全部浏览器 E2E 用例；缺浏览器时用例会 skip，而 `scripts/run-tests.mjs` 会把 skip 判成失败——**这是故意的**，用于杜绝假绿灯。本地临时只跑单测时可用 `npm run test:raw` 查看原始输出。
