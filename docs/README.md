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

## 分类技术文档（`docs/`）

### 1. 底层架构、并发与安全（`docs/architecture/`）
| 文档 | 说明 | 状态 |
| --- | --- | --- |
| [ARCH-NOTES.md](architecture/ARCH-NOTES.md) | L2-3 引用角标零漂移（前置码点哨兵）与 L2-4 图片原生多轮视觉（`purpose=user_data`）实测结论与实现 | ✅ 现行 |
| [SESSION-CONCURRENCY.md](architecture/SESSION-CONCURRENCY.md) | 快速通道会话级互斥锁（`lib/session-lock.ts`）设计取舍、契约与多实例扩展说明 | ✅ 现行 |
| [WORKBENCH-SANDBOX.md](architecture/WORKBENCH-SANDBOX.md) | 工作台脚本岛安全边界评估与收口（方案 A 确认条、B 最小下发、C 特征测试已落地；D 独立源/票据长期可选） | ✅ 现行 |

### 2. 核心子系统与实测基准（`docs/features/`）
| 文档 | 说明 | 状态 |
| --- | --- | --- |
| [GENUI-V2.md](features/GENUI-V2.md) | Generative UI v2 双 Agent 编译架构、Zero-Script Reactive DAG、流式构建轨迹与 Mini UI-Tau 基准 | ✅ 现行 |
| [MEMORY-RAG.md](features/MEMORY-RAG.md) | 长期记忆、Token 治理与 Retrieval v1–v3.2（SQLite FTS5 + Int8 向量 + 独立画像 + Agentic Recall 及双公榜 2×2 实测基线） | ✅ 现行 |

### 3. 待落地工程计划（`docs/plans/`）
| 文档 | 说明 | 状态 |
| --- | --- | --- |
| [RETRIEVAL-V2.md](plans/RETRIEVAL-V2.md) | 检索 v2 完整计划：1 万–10 万块多会话、超长文档 Contextual 分块、Int8 向量池、可选 Cross-Encoder Reranker、带日期邻块 RAG 与 6 分桶压力评测集 | 📝 计划中 |

### 4. 历史归档（`docs/archive/`）
> **归档判定标准**：仅归档**与现行系统架构明显不一致**的历史快照（已完成的现行功能设计文档仍保留在 `architecture/` 与 `features/` 下）。

| 文档 | 归档原因 |
| --- | --- |
| [REVIEW-2026-legacy.md](archive/REVIEW-2026-legacy.md) | 原根部 `REVIEW.md`：记录于 TS 迁移、SQLite ORM、托管前端与 `user_data` 视觉重构之前的旧版全栈审查 |
| [ROADMAP-2026-12-02.md](archive/ROADMAP-2026-12-02.md) | 原 `ROADMAP.md` 2026-12-02 阶段快照（`ced1e60`），现行演进已由根部 [ROADMAP.md](../ROADMAP.md) 接续 |
