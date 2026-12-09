# Workbot 产品与工程路线图

> **当前基线**：`main` 分支 `1cd9008`（2026-12-09） · 全量 TypeScript（`noImplicitAny = 0`、`useUnknownInCatchVariables = 0`）· 零第三方运行时依赖 · GitHub Actions 三矩阵 CI 全绿（`Node 20 · file`、`Node 22 · file`、`Node 22 · sqlite`，强制 `skipped=0`）。  
> **文档导航**：[docs/README.md](docs/README.md) · **历史阶段快照**：[docs/archive/ROADMAP-2026-12-02.md](docs/archive/ROADMAP-2026-12-02.md)。  
> 本文档中的提交号与仓库路径由 `scripts/check-roadmap.mjs`（`npm run check`）自动校验。

---

## 1. 已落地里程碑总览

| 阶段 | 核心能力 | 关键文档 / 入口 | 状态 |
| --- | --- | --- | --- |
| **基础架构与工程基建** | 全量 TypeScript 迁移、单进程 ORM（SQLite / JSON 双栈）、CI 三矩阵门禁（`skipped=0`）、三方版本标识（`lib/build-info.ts`）、`X-Request-Id` 诊断、`npm run selfcheck`、`npm run deploy` 原子部署与回滚 | [README.md](README.md)、[.github/workflows/ci.yml](.github/workflows/ci.yml) | ✅ 已上线 |
| **核心正确性与安全基线** | 快速通道会话级互斥（`lib/session-lock.ts`）、`annotations` 前置码点零漂移、图片 `purpose=user_data` 原生多轮视觉、工作台脚本岛确认条（方案 A）与 `reads ∪ edits` 最小路径下发（方案 B） | [docs/architecture/ARCH-NOTES.md](docs/architecture/ARCH-NOTES.md)、[docs/architecture/SESSION-CONCURRENCY.md](docs/architecture/SESSION-CONCURRENCY.md)、[docs/architecture/WORKBENCH-SANDBOX.md](docs/architecture/WORKBENCH-SANDBOX.md) | ✅ 已上线 |
| **Generative UI v2** | Zero-Script Reactive DAG、流式 NDJSON 增量编译器与 Live Build Trace、双 Agent GENUI-Harness（`lib/gui-agent.ts` + L0/L1/L2 分层路由）、Mini UI-Tau 评测（`scripts/eval-genui.mjs`） | [docs/features/GENUI-V2.md](docs/features/GENUI-V2.md) | ✅ 已上线 |
| **长期记忆与混合检索 v1 → v4（`memory-manage@mvp-3`）** | Token 账本与 1M 水位计、7 维结构化工作记忆；ORM v6（`blocks` / `blockDetails` + 纯 FTS5 `detail_fts`）；抽离零依赖四层记忆引擎子模块 `packages/memory-manage`（经 `lib/memory-bridge.ts` 桥接）；默认开启跨会话召回、确定性 `Block(Q↔A)` 还原、Tier 3 四路外部冷细节归档、纯图书管理员（4 工具 + 择优早停）、只读核验逃生 API（`/api/memory/*`）与 Hermes 插件（`plugins/workbot-memory/__init__.py`）；v4 全量公榜实证 `DuRetrieval 100k` `R@10 96.2%`、`LongMemEval_S 500q` 7 类宏平均 `90.4%`、`LongMemEval-V2` Small `73.70%` / Medium `68.48%` | [docs/features/MEMORY-RAG.md](docs/features/MEMORY-RAG.md)、[packages/memory-manage/README.md](packages/memory-manage/README.md)、[packages/memory-manage/docs/EXPERIMENTS.md](packages/memory-manage/docs/EXPERIMENTS.md) | ✅ 已上线 |
| **安卓端与移动端体验精修** | 360px/390px 窄屏单行滑动工具胶囊（动态双侧渐隐）、工作记忆软键盘避让与 36px 触控热区、纸墨自研轻确认弹窗、`/` 斜杠快捷指令浮层、`OnBackPressedDispatcher` 逐层返回 + 防误触退出、原生 `HapticFeedback` 触觉反馈（`e5683c1`） | [android-app/README.md](android-app/README.md)、`tests/android-shell.test.mjs` | ✅ 已上线 |

---

## 2. 下一阶段演进方向

### P1 · Hermes 原生 Run 控制面（Human-in-the-Loop Agent Runtime）

将 `lib/hermes.ts` 从 `/v1/chat/completions` 升级至 Hermes 原生 Run Control Plane：
- 中途实时纠偏（`POST /v1/runs/{id}/steer`），长任务跑偏可即时注入纠偏指令；
- 交互式工具审批闭环（`POST /v1/runs/{id}/approval`），把服务端 `unattended_mode: approve` 收紧为人机确认；
- 事件游标续传（`GET /v1/runs/{id}/events`）与真中止（`POST /v1/runs/{id}/stop`），取代粗粒度轮询与「仅停止观看」。

### P2 · 能力安全模型与沙箱 D（长期可选）

在 [docs/architecture/WORKBENCH-SANDBOX.md](docs/architecture/WORKBENCH-SANDBOX.md) 已落地的方案 A/B/C 之上，进一步探索短期一次性签名能力票据（绑定 `surfaceId + revision + action + draftsHash`）与独立 Origin 沙箱隔离，并建立 Prompt Injection 对抗评测集。

### P3 · 全链路轨迹可观测性与综合评测（Tracing & Eval Harness）

在已有 `buildTrace`、`usageLogs`、`scripts/eval-genui.mjs` 与 `scripts/eval-memory-rag.mjs` 基础上，补齐内置的 Trajectory Waterfall / Patch Diff 调试视图，并将多轮引用、工具冗余率与提示注入攻防纳入统一评测闭环。

### P4 · 记忆表示层与多模态检索升级

在 `packages/memory-manage` 独立子模块上推进：
- 支持 MRL 维度截断与查询指令前缀，评估升级 `Qwen3-Embedding` / `Qwen3-Reranker`；
- 探索面向截图与图片附件的视觉编码检索（`Qwen3-VL-Embedding` / `Reranker`）；
- 针对 Medium 500 轨迹池的 `dynamic-abs` 退化做离线归因与检索增强。

### 持续工程还债

- **TypeScript 严格度棘轮**（`scripts/check-strict.mjs`）：`noImplicitAny` 与 `useUnknownInCatchVariables` 均已清零防回退，后续视收益逐目录收紧 `strictNullChecks`（`lib/` 优先）。
