# Workbot 文档中心

> 所有活跃文档均受 `scripts/check-roadmap.mjs`（`npm run check` / CI 门禁）自动体检：提交号必须真实存在，反引号内的仓库路径必须与现行代码一致。`docs/archive/` 为历史归档区，仅供溯源，不纳入活引用校验。

---

## 仓库入口文档（根目录与独立子工程）

| 文档 | 定位 |
| --- | --- |
| [README.md](../README.md) | 项目总览、快速开始、Docker 部署、配置参考、API 清单与开发门禁 |
| [ROADMAP.md](../ROADMAP.md) | 活产品路线图：已落地里程碑总表 + 下一阶段演进方向 |
| [android-app/README.md](../android-app/README.md) | Android WebView 原生壳构建、壳 ↔ 前端桥接契约与发包检查清单 |
| [.github/workflows/README.md](../.github/workflows/README.md) | GitHub Actions CI 门禁与本地等价命令说明 |
| [AGENTS.md](../AGENTS.md) | AI 协作约定与本地工具链 / 运维耐久备忘（供编码助手自动加载） |

---

## 独立记忆引擎子模块文档（`packages/memory-manage/`）

Workbot 的四层长期记忆内核已抽离为独立零依赖子模块 `packages/memory-manage`（`mvp-3`），通过 `lib/memory-bridge.ts` 接入：

| 文档 | 定位 |
| --- | --- |
| [packages/memory-manage/README.md](../packages/memory-manage/README.md) | 四层长期记忆引擎总览、双索引（`searchChunks` + `detail_fts`）架构图与全公榜成绩单 |
| [packages/memory-manage/docs/ARCHITECTURE.md](../packages/memory-manage/docs/ARCHITECTURE.md) | 19 个核心模块地图、L0–L3 数据模型、`detail_fts`、只读核验逃生口与多实例/宿主契约 |
| [packages/memory-manage/docs/EXPERIMENTS.md](../packages/memory-manage/docs/EXPERIMENTS.md) | 完整工程实验账本（`DuRetrieval 100k`、`LongMemEval_S 500q`、`LongMemEval-V2` Small/Medium Full-422） |
| [packages/memory-manage/benchmarks/lme-v2/README.md](../packages/memory-manage/benchmarks/lme-v2/README.md) | LongMemEval-V2（`small` / `medium`）复现指南与 `git_a11y_v2` 管线 |

---

## Workbot 分类技术文档（`docs/`）

### 1. 底层架构、并发与安全（`docs/architecture/`）
| 文档 | 说明 | 状态 |
| --- | --- | --- |
| [ARCH-NOTES.md](architecture/ARCH-NOTES.md) | L2-3 引用角标零漂移（前置码点哨兵）与 L2-4 图片原生多轮视觉（`purpose=user_data`）实测结论与实现 | ✅ 现行 |
| [SESSION-CONCURRENCY.md](architecture/SESSION-CONCURRENCY.md) | 快速通道会话级互斥锁（`lib/session-lock.ts`）设计取舍、契约与多实例扩展说明 | ✅ 现行 |
| [WORKBENCH-SANDBOX.md](architecture/WORKBENCH-SANDBOX.md) | 工作台脚本岛安全边界评估与收口（方案 A 确认条、B 最小下发、C 特征测试已落地；D 独立源/票据长期可选） | ✅ 现行 |

### 2. 核心子系统与集成说明（`docs/features/`）
| 文档 | 说明 | 状态 |
| --- | --- | --- |
| [GENUI-V2.md](features/GENUI-V2.md) | Generative UI v2 双 Agent 编译架构、Zero-Script Reactive DAG、流式构建轨迹与 Mini UI-Tau 基准 | ✅ 现行 |
| [MEMORY-RAG.md](features/MEMORY-RAG.md) | Workbot 长期记忆与 Token 治理集成：ORM v6、Retrieval v1→v4、`packages/memory-manage` 桥接、`/api/memory/*` 只读逃生口与 Hermes 插件 | ✅ 现行 |

### 3. 历史归档（`docs/archive/`）
> **归档判定标准**：仅保留具有历史里程碑/数据溯源价值的阶段快照；完全过时的重构前旧记录直接删除（留存 git 历史）。

| 文档 | 归档原因 |
| --- | --- |
| [ROADMAP-2026-12-02.md](archive/ROADMAP-2026-12-02.md) | 原 `ROADMAP.md` 2026-12-02 阶段快照，现行演进已由根部 [ROADMAP.md](../ROADMAP.md) 接续 |
| [RETRIEVAL-V2-2026-12-07.md](archive/RETRIEVAL-V2-2026-12-07.md) | 原 Retrieval v2 设计与压测方案（已归档并移除 `docs/plans/` 目录，R0–R3 已全部落地并演进至 Retrieval v4），保留 9.7k/37k 校准基线供溯源 |
