# Workbot 长期记忆、SQLite 混合检索与 Token 治理

> **定位**：在不引入任何第三方运行时依赖的前提下，于 Node 22 `node:sqlite`（及 Node 20 同构文件引擎）上构建完整的 **Token 用量账本 → 结构化工作记忆 → 非破坏性自动/手动压缩 → SQLite FTS5 + Embedding + RRF 混合检索 → 跨会话主动 RAG 召回** 闭环。

---

## 1. 核心架构与四个里程碑

| 里程碑 | 核心交付 | 状态 |
| --- | --- | --- |
| **M1 Token 账本与 1M 上下文水位计** | ORM Migration v3（`lib/orm/schema.ts`、`lib/orm/migrations.ts` 新增 `usageLogs` / `memoryCheckpoints` / `searchChunks` + `blob` 向量列 + `nodes.usage` + `search_fts` FTS5 虚表）、`lib/token-budget.ts`（1M 默认窗口 + 上游实测锚定）、`lib/usage.ts`（5 类通道全覆盖 + 缓存命中率 + 参考费用）、`lib/http-usage.ts`、`public/usage-ui.ts`、`tests/usage-budget.test.mjs` | ✅ 已完成 |
| **M2 结构化工作记忆与自动/手动压缩** | `lib/memory.ts`（`WorkingMemory` 7 维结构 + `pinnedNotes` 压缩零篡改保护 + 分支感知 `watermarkNodeId`）、`lib/memory-compactor.ts`（默认 `256K` 阈值自动压缩 + `128K/256K/512K/关闭` 可调 + 深度模式换代保留活跃工作台）、右侧面板「工作记忆」编辑页（`public/memory-ui.ts`、`public/panel.ts`）与 `/compact` 快捷指令、`tests/memory-compaction.test.mjs` | ✅ 已完成 |
| **M3 SQLite FTS5 + Embedding + RRF 混合检索** | `lib/tokenizer.ts`（零依赖 CJK Bigram+Unigram+ASCII 分词，规避 SQLite `trigram` 2 字中文失配）、`lib/embeddings.ts`（可插拔 OpenAI 兼容 `/embeddings` + Float32 归一化 BLOB）、`lib/search-index.ts`（写穿透 FTS5 + 后台限流向量化）、`lib/search.ts`（RRF $k=60$ 融合 + 活跃分支过滤 + File 引擎同构 BM25）、`lib/http-search.ts`、侧栏 `<mark>` 高亮与点击直达定位、`tests/hybrid-search.test.mjs` | ✅ 已完成 |
| **M4 跨会话主动 RAG 召回与基准评测** | `lib/rag-recall.ts`（输入框默认关闭「跨会话召回」开关，按需点亮后检索他话正文与工作记忆，发射可折叠 `recall` 引用条）、`scripts/eval-memory-rag.mjs`（`npm run eval:memory`）、`tests/rag-recall.test.mjs` | ✅ 已完成 |

---

## 2. 关键工程决策

1. **为什么不用 FTS5 `trigram`**：实测 SQLite 3.53/3.54 的 `trigram` 对 1–2 字中文（如「大理」「租房」「预算」）返回 0 条结果。采用应用层零依赖 CJK Bigram+Unigram+ASCII 分词送入 `unicode61 remove_diacritics 2`，并在 `ORM_ENGINE=file` 下复用同一分词器执行内存 Okapi BM25，保证 Node 20 / 22 行为完全一致。
2. **零配置开箱即用 + 可插拔 Embedding**：实测 `api.deepseek.com` 官方无 `/embeddings` 端点（404）。默认零配置即可启用增强中文 FTS5 + 字符模糊余弦；在设置页或 `.env` 填入任意 OpenAI 兼容端点（硅基流动 `BAAI/bge-m3`、通义、Jina、本机 Ollama）即可无缝切换为神经向量 + RRF 混合语义检索。
3. **非破坏性压缩与前缀缓存友好**：压缩从不删除原消息节点，仅写入 `memoryCheckpoints.watermarkNodeId`；系统提示词后固定位置注入确定性 `[工作记忆]` 块，保留最近 4 轮原文（含 `server_tool_calls` 与 `file_id`），在节省 Token 的同时维持高 DeepSeek 前缀缓存命中率。
4. **账单与会话解耦**：`usageLogs` 不设会话外键级联删除，删除或淘汰历史会话后统计口径依然准确；深度模式压缩触发 Hermes 线程换代时同步迁移活跃工作台 `hermesGen`，工作台不断联、不误归档。

---

## 3. 基准评测结果（`npm run eval:memory`）

在 12 条中文/中英混合/工作记忆/零字面重叠语义查询（8 个多轮会话）与 12 轮多约束长对话基准上实测：

| 评测项 | 旧版基线 | 零配置 SQLite FTS5 | 混合 FTS5 + Embedding RRF |
| --- | --- | --- | --- |
| **全部 12 条查询 Recall@5 / MRR@5** | 8.3% (1/12) · 0.083 | **83.3% (10/12) · 0.833** | **100.0% (12/12) · 1.000** |
| **7 条词法 + 工作记忆子集 Recall@5 / MRR@5** | 14.3% (1/7) · 0.143 | **100.0% (7/7) · 1.000** | **100.0% (7/7) · 1.000** |
| **12 轮长对话硬约束保留率** | 0% (0/5)（近 8 条×400 字截断） | **100% (5/5)**（结构化工作记忆 + 置顶） | **100% (5/5)** |
| **长对话上下文 Token 体积** | 4,204 tokens（全量未压缩） | **895 tokens（节省 78.7%）** | **895 tokens（节省 78.7%）** |

---

## 4. Retrieval v2 升级（已落地）

面向个人/小团队中长期规模（1 万–10 万分块 + 2–6 万字超长报告 + 200+ 轮超长对话），已完整落地 R0–R3：
- **去截断与 Contextual 分块**（`lib/tokenizer.ts`）：两阶段 1600-token 分词（根治 560 字中文块尾丢词）、Markdown 标题与代码围栏感知分块（上限 128 块 ≈ 6 万字）、中英口语虚词过滤（严守保留否定/约束词）及 `[会话标题 · YYYY-MM-DD · 章节]` 上下文前缀。
- **ORM v4 惰性回表 + 常驻 Int8 向量池**（`lib/orm/schema.ts`、`lib/orm/migrations.ts`、`lib/vector-slab.ts`、`lib/search-index.ts`、`lib/search.ts`）：`isActive` 分支写穿透 + `rowid` 对齐 FTS5 更新（消除 O(N²) 删表）+ 仅按候选 ID `WHERE id IN (...)` 懒回表 + 对称 Int8 连续内存向量池（体积 -75%，向下兼容 v3 Float32），9,731 块规模查询 p50 压至 **4–6 ms**。
- **可选 Cross-Encoder Reranker + 带日期邻块 RAG**（`lib/reranker.ts`、`lib/rag-recall.ts`、`lib/http-search.ts`）：侧栏搜索与跨会话 RAG 共用 `/rerank` 精排（同源且 Key 留空自动复用 Embedding Key、8s 超时无缝降级 RRF）、绝对分拒答门控、每条跨会话注入强制标明 `[YYYY-MM-DD]` 日期并支持 `[idx-1, idx+1]` 邻块拼补。
- **双轨评测体系**：仓库内置 6 分桶压力集（`npm run eval:memory`，支持 `--scale 10000` / `--live`）+ 权威公榜适配器（`npm run eval:public`，支持 ICLR 2025 LongMemEval 与 MIRACL-zh 自动拉取缓存评测）。

详细方案与 Before/After 实测数据见：[docs/plans/RETRIEVAL-V2.md](../plans/RETRIEVAL-V2.md)。

---

## 5. Retrieval v3 升级：底座增广 + 独立用户画像层 + 流前 Agentic 深度回忆（已落地）

基于 37,111 块全量 ICLR 2025 LongMemEval（940 真实会话）漏斗剖析与控制变量实验，完整落地三层增强：

- **阶段 0 · 零 LLM 检索底座升级**（`lib/vector-slab.ts`、`lib/search.ts`、`lib/rag-recall.ts`）：
  - 粗排扩至 `topK=150, maxPerSession=3`（且工作记忆 `kind='memory'` 豁免普通消息配额，覆盖会话数从 ~25 增至 50–75+）；精排池每会话保底至少 1 槽给 `role='user'` 发言块，根治 71%–75% 助手建议块挤占用户原话的掉榜问题；
  - 向量池与混合检索原生支持 `dateFrom / dateTo / role` 过滤，零 LLM 中英相对时间窗解析自带 +7 天缓冲，聚合盘点类问句自动放宽至 Top-7 并启用向量底线，避免 QA Reranker `0.20` 误杀多会话局部证据。
- **阶段 1 · ORM v5 独立跨会话用户画像层**（`lib/user-profile.ts`、`lib/orm/schema.ts`、`lib/http-search.ts`）：
  - 独立 `userProfileFacts` 表（支持 6 类标签与 `pinned` 置顶零篡改保护），写时仅喂 `role='user'` 发言增量提炼（省 93% 输入 Token），读时复用已有 `queryVec` 本地 Int8 独立检索（不混入聊天大池、不走 QA Reranker `0.20` 硬门控），设置页提供完整增删改/置顶/提炼管理 UI；
  - 120 强对抗会话（544 条原子画像）真模型实测：隐式偏好 `R@5` 从 **46.7% 跃升至 73.3%（R@10 达 86.7%，MRR 0.516）**。
- **阶段 2 · 流前 Agentic 多步历史检索子循环**（`lib/agentic-recall.ts`、`lib/http-chat.ts`、`tests/retrieval-v3.test.mjs`）：
  - 作为独立流前子代理运行（规避 DeepSeek 非思考模式禁止客户端 `function` 与 `deepseek_web_search` 混发的 400 限制，全通道兼容 Fast / V4-Pro / Hermes），仅对盘点/计数/多跳时间比较问句按需启动，提供 `search_history` 与 `read_session` 只读工具（≤ 3 轮、≤ 8 次调用、16s 超时自动 fail-open 回退单轮召回）并通过 `recall_trace` SSE 实时展示检索轨迹；
  - 940 会话最难 25 道多会话计数题（84 目标会话）真模型实测：全收齐率从 **16.0% 跃升至 76.0%（4.75×）**，目标会话召回达 **89.3%（75/84）**。
