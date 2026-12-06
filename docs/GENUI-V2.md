# Workbot Generative UI v2：双 Agent 编译架构与路线图

> **定位**：把 Workbot 从「单 Agent 回复末尾贴静态 JSON 围栏」演进为 **Data-Aware Dual-Agent Generative UI Runtime**——调研与画界面解耦、80%+ 交互零脚本实时计算、前端随流式编译逐块生长（Live Build Trace + Progressive Canvas）。

---

## 1. 核心架构

- **双 Agent 分工（GENUI-Harness）**：
  - **Tool Agent（Hermes）**：卸掉 3,500 字组件协议负担，专注工具调研与推理，仅输出正文结论与轻量 `ui-brief`（真实结构化数据 + 待决策歧义）。
  - **GUI Synthesizer 子代理（计划中：`lib/gui-agent.ts`）**：默认复用 `DEEPSEEK_API_KEY` 走 `deepseek-flash` 流式输出（支持 `GUI_AGENT_MODEL` 切换 `deepseek-v4-pro`），专职将「数据 × 歧义」编译为 NDJSON 原子指令流。
- **三级交互分层**：
  - **L0 本地微交互（<1ms）**：`Slider` / `TagFilter` 等控件驱动前端 **Zero-Script Reactive DAG** 实时重算 `/derived/*` 派生数据，不发请求、不跑 JS 沙箱。
  - **L1 纯视图重构（1–3s）**：无需外部新数据时直达 GUI Synthesizer 局部打补丁。
  - **L2 外部重调研（10–60s）**：将用户拍板的精炼偏好 Diff 回流给 Hermes，拉新数据后再由 GUI Agent 增量更新。

---

## 2. 四个里程碑

| 里程碑 | 核心交付 | 状态 |
| --- | --- | --- |
| **M1 编译内核与 Reactive DAG** | `public/surface-contract.ts`（`Slider`/`TagFilter`/`Metric`/`Bar`、`visibleWhen`、`computed` AST + Kahn 排环 + 有界求值）、ORM Migration v2（`lib/orm/schema.ts`、`lib/orm/migrations.ts`）、`public/surface-renderer.ts` 零脚本实时联动、`tests/reactive-dag.test.mjs` | ✅ 已完成 |
| **M2 流式编译器与 Live Build Trace** | `lib/surface-compiler.ts` NDJSON 增量编译状态机与 `StreamingFenceSplitter`、`surface_start`/`surface_op`/`surface_trace`/`surface_end` SSE 事件、桌面自动推开右侧面板 + 手机内联实时轨迹 + 骨架逐块生长动画 + 动作轮脉冲高亮、`tests/surface-streaming.test.mjs` | ✅ 已完成 |
| **M3 双 Agent GENUI-Harness 接线** | 计划中：`lib/gui-agent.ts`、Hermes `ui-brief` 瘦身契约、`lib/workbench.ts` 双阶段编排与失败独立重试、L1/L2 分流 | 待做 |
| **M4 Mini UI-Tau 基准评测** | 计划中：`scripts/eval-genui.mjs` 8–10 个多歧义基准任务对比评测（Schema 一次通过率 / 零脚本率 / TTFB / 消歧轮次） | 待做 |

---

## 3. 安全与兼容约束

1. **只读派生隔离**：所有 `computed` 键必须位于 `/derived/` 命名空间，与输入 `bind`、`fieldRev` 与三方冲突检测物理隔离。
2. **静态与运行期双重有界**：Kahn 拓扑排环、每张工作台 `computed <= 32`、单表达式 AST `<= 64` 节点 / 深度 `<= 8`、单次全图求值 `<= 5000` 步，零 `eval` / `Function`。
3. **100% 向下兼容**：历史 `surface` 行、既有 `Script` 岛沙箱与导入导出备份全部保持兼容。
