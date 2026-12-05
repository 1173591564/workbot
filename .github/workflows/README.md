# CI

`gate.yml` 就是本仓库唯一的门禁，本地等价命令：

```bash
npm run check      # style.css 结构体检（括号/空块/注释）
npm run typecheck  # tsc --noEmit
npm run build      # tsc（发射 .js，gitignore）
npm test           # 全量测试，skipped 也算失败
```

`npm test` 需要 Playwright 才能跑到浏览器那 14 条；没装时它们会 skip，
而 `scripts/run-tests.mjs` 会把 skip 判成失败——**这是故意的**，见脚本头部注释。
本地临时缺浏览器时用 `npm run test:raw` 可以看未严格模式的输出。
