# Workbot 长期记忆、SQLite 混合检索与 Token 治理

> **定位**：本文档记录 Workbot 宿主侧的记忆闭环集成与演进历史——在不引入任何第三方运行时依赖的前提下，于 Node 22 `node:sqlite`（及 Node 20 同构文件引擎）上贯通 **Token 用量账本 → 结构化工作记忆 → 非破坏性压缩 → L0–L3 块级记忆与 SQLite FTS5 + Int8 向量 + Reranker 混合检索 → 默认开启的跨会话主动召回 & Hermes 只读逃生口**。
>
> 独立核心引擎（`packages/memory-manage`，分支 `mvp-3`）的完整 L0–L3 数据结构与全量实验账本已独立维护，详见 [packages/memory-manage/docs/ARCHITECTURE.md](../../packages/memory-manage/docs/ARCHITECTURE.md) 与 [packages/memory-manage/docs/EXPERIMENTS.md](../../packages/memory-manage/docs/EXPERIMENTS.md)。

---

## 1. 宿主集成架构与里程碑总览

核心检索、画像、块级存储与 Agentic 召回逻辑已解耦至独立子模块 `packages/memory-manage/`（由 `npm run build:memory` 编译，并通过 `lib/memory-bridge.ts` 注入 Workbot 宿主依赖；`lib/` 下原同名模块保留薄 re-export 以兼容全部上层调用与测试）。

| 阶段 | 核心交付（Workbot 宿主侧） | 状态 |
| --- | --- | --- |
| **M1 Token 账本与 1M 水位计** | ORM Migration v3（`lib/orm/schema.ts`、`lib/orm/migrations.ts` 新增 `usageLogs` / `memoryCheckpoints` / `searchChunks` + `search_fts` FTS5 虚表）、`lib/token-budget.ts`（1M 默认窗口 + 上游实测锚定）、`lib/usage.ts`（5 类通道全覆盖 + 缓存命中率 + 参考费用）、`lib/http-usage.ts`、`public/usage-ui.ts`、`tests/usage-budget.test.mjs` | ✅ 已完成 |
| **M2 结构化工作记忆与压缩** | `lib/memory.ts`（`WorkingMemory` 7 维结构 + `pinnedNotes` 压缩零篡改保护 + 分支感知 `watermarkNodeId`）、`lib/memory-compactor.ts`（默认 `256K` 自动压缩 + `128K/256K/512K/关闭` 可调 + 深度模式换代保留活跃工作台）、右侧「工作记忆」编辑页（`public/memory-ui.ts`、`public/panel.ts`）与 `/compact` 快捷指令、`tests/memory-compaction.test.mjs` | ✅ 已完成 |
| **M3 SQLite FTS5 + Embedding + RRF 混合检索** | `lib/tokenizer.ts`（零依赖 CJK Bigram+Unigram+ASCII 分词）、`lib/embeddings.ts`（可插拔 OpenAI 兼容 `/embeddings` + 归一化向量）、`lib/search-index.ts`（写穿透 FTS5 + 后台限流向量化）、`lib/search.ts`（RRF $k=60$ 融合 + 活跃分支过滤 + File 引擎同构 BM25）、`lib/http-search.ts`、侧栏 `<mark>` 高亮直达、`tests/hybrid-search.test.mjs` | ✅ 已完成 |
| **M4 跨会话主动 RAG 召回** | `lib/rag-recall.ts`（跨会话召回自 `1cd9008` 起**默认开启**，聊天栏支持随时按需切换；发射可折叠 `recall` / `recall_trace` 引用条）、`scripts/eval-memory-rag.mjs`（`npm run eval:memory`）、`tests/rag-recall.test.mjs` | ✅ 已完成 |
| **Retrieval v2 → v3.2** | ORM v4/v5（Int8 常驻向量板 + `userProfileFacts` 独立画像表）、Cross-Encoder Reranker（`lib/reranker.ts`，12s 超时 + 2× 重试降级）、流前 Agentic 多步召回（`lib/agentic-recall.ts`）、高保真宽原文注入与无锁并发过滤、`tests/retrieval-v3.test.mjs` | ✅ 已完成 |
| **Retrieval v4（`memory-manage@mvp-3` 集成）** | 独立引擎 `packages/memory-manage/` + `lib/memory-bridge.ts` 宿主桥接；ORM Migration v6（`blocks` / `blockDetails` / `detail_fts` 零重算升级）；4 路 Tier 3 冷细节落盘 `data/details/`；`/api/memory/*` 四个只读 API + Hermes 逃生口插件（`plugins/workbot-memory/__init__.py`）、`tests/block-memory-v4.test.mjs` | ✅ 已完成 |

---

## 2. 关键工程决策（宿主侧）

1. **为什么不用 FTS5 `trigram`**：实测 SQLite 3.53/3.54 的 `trigram` 对 1–2 字中文（如「大理」「租房」「预算」）返回 0 条结果。采用应用层零依赖 CJK Bigram+Unigram+ASCII 分词送入 `unicode61 remove_diacritics 2`，并在 `ORM_ENGINE=file` 下复用同一分词器执行内存 Okapi BM25，保证 Node 20 / 22 行为完全一致。
2. **零配置开箱即用 + 可插拔 Embedding / Reranker**：实测 `api.deepseek.com` 官方无 `/embeddings` 端点（404）。默认零配置即可启用增强中文 FTS5 + 字符模糊余弦；在设置页或 `.env` 填入任意 OpenAI 兼容端点（硅基流动 `BAAI/bge-m3` / `BAAI/bge-reranker-v2-m3`、通义、Jina、本机 Ollama）即可无缝切换为神经向量 + RRF + 精排混合语义检索。
3. **非破坏性压缩与前缀缓存友好**：压缩从不删除原消息节点，仅写入 `memoryCheckpoints.watermarkNodeId`；系统提示词后固定位置注入确定性 `[工作记忆]` 块，保留最近 4 轮原文（含 `server_tool_calls` 与 `file_id`），在节省 Token 的同时维持高 DeepSeek 前缀缓存命中率。
4. **账单与会话解耦**：`usageLogs` 不设会话外键级联删除，删除或淘汰历史会话后统计口径依然准确；深度模式压缩触发 Hermes 线程换代时同步迁移活跃工作台 `hermesGen`，工作台不断联、不误归档。

---

## 3. 内部基准评测（`npm run eval:memory`）

在 12 条中文/中英混合/工作记忆/零字面重叠语义查询（8 个多轮会话）与 12 轮多约束长对话基准上实测：

| 评测项 | 旧版基线 | 零配置 SQLite FTS5 | 混合 FTS5 + Embedding RRF |
| --- | --- | --- | --- |
| **全部 12 条查询 Recall@5 / MRR@5** | 8.3% (1/12) · 0.083 | **83.3% (10/12) · 0.833** | **100.0% (12/12) · 1.000** |
| **7 条词法 + 工作记忆子集 Recall@5 / MRR@5** | 14.3% (1/7) · 0.143 | **100.0% (7/7) · 1.000** | **100.0% (7/7) · 1.000** |
| **12 轮长对话硬约束保留率** | 0% (0/5)（近 8 条×400 字截断） | **100% (5/5)**（结构化工作记忆 + 置顶） | **100% (5/5)** |
| **长对话上下文 Token 体积** | 4,204 tokens（全量未压缩） | **895 tokens（节省 78.7%）** | **895 tokens（节省 78.7%）** |

---

## 4. 检索与记忆演进摘要（v2 → v3.2）

- **Retrieval v2（ORM v4）**：两阶段 1600-token 中文分词 + Markdown 标题/代码围栏感知分块（上限 128 块 ≈ 6 万字）+ `[会话标题 · YYYY-MM-DD · 章节]` 上下文前缀；`isActive` 写穿透 + `rowid` 对齐 FTS5 更新 + 对称 Int8 常驻向量板（内存 -75%，向下兼容 Float32）；可选 Cross-Encoder Reranker（`lib/reranker.ts`，12s 超时 + 2× 退避重试，失败自动回退 RRF）。早期完整设计稿已归档至 [docs/archive/RETRIEVAL-V2-2026-12-07.md](../archive/RETRIEVAL-V2-2026-12-07.md)。
- **Retrieval v3（ORM v5，`3230364`）**：粗排扩池至 `topK=150, maxPerSession=3` + 每会话保底 1 槽给 `role='user'` + 原生 `dateFrom/dateTo/role` 过滤；新增独立 `userProfileFacts` 表（写时仅喂用户发言增量提炼，读时本地 Int8 独立检索绕过 QA `0.20` 门控，对抗评测隐式偏好 `R@5` `46.7% → 73.3%`）；新增流前 Agentic 多步子循环（`lib/agentic-recall.ts`，全通道兼容 Fast / V4-Pro / Hermes，940 会话最难 25 道多会话计数题全收齐率 `16.0% → 76.0%`）。
- **Retrieval v3.1 → v3.2**：落地 `getSession` $O(1)$ 哈希索引（`lib/sessions.ts`）、宽松 OR 词法覆盖率降权、跨节点问答对拼接、信号驱动自适应升级 `shouldEscalateFromStage0`、高保真宽原文注入、首条锚点 + 次级互补放行、完整中英相对时间锚点以及无锁只读 `allowedSessionIds` 并发隔离。`LongMemEval_S` 全 500 题端到端准确率从 `74.6%`（v3 非思考）跃升至 **`88.2%`**（v3.2 高思考，Hold-out 465 盲测 **`89.0%`**）。

---

## 5. Retrieval v4 与独立记忆引擎集成（`fb62b81` → `1cd9008`）

为解决对话记忆偏科（`preference` 短板）并覆盖长程 Agent 执行轨迹（大型工具输出 / DOM / 文件解析）的无损冷存与可验证反查，Workbot 将整个检索与记忆核心抽离为独立子模块 `packages/memory-manage`（`mvp-3`），并完成宿主侧全栈接线：

1. **宿主桥接与编译链路**：
   - `npm run build:memory` 编译 `packages/memory-manage/tsconfig.json`，产物统一由 `lib/memory-bridge.ts` 通过 `configureMemoryHost(...)` 注入 Workbot 的配置、会话存储、ORM 数据库、事件推送与文件读写能力；
   - `lib/tokenizer.ts`、`lib/vector-slab.ts`、`lib/embeddings.ts`、`lib/reranker.ts`、`lib/search-index.ts`、`lib/search.ts`、`lib/user-profile.ts`、`lib/rag-recall.ts`、`lib/agentic-recall.ts` 等保持稳定导出面，零破坏上层业务与测试。
2. **ORM Migration v6 与 Zero-Re-Embed 升级**：
   - `lib/orm/schema.ts` 与 `lib/orm/migrations.ts` 升级至 Schema v6，新增 `blocks`（L2 问答对话块 / 状态变迁块）、`blockDetails`（L3 冷细节元数据）与纯词法 FTS5 虚表 `detail_fts`（`detail_id UNINDEXED, block_id UNINDEXED, session_id UNINDEXED, title_tokens, body_tokens`）；
   - 既有 v5 历史会话原位补建 `blocks` 映射并复用全部 Int8 向量，**零失效、零重算费用**（615,728 块实测 `missingBlockChunks = 0`, `pendingVec = 0`）。
3. **4 路 Tier 3 冷细节落盘与只读逃生口**：
   - 大型工具输出、联网搜索结果、工作台交互与深度任务轨迹自动压缩入 L2 摘要并把原始冷档落盘 `data/details/` + 写入 `detail_fts`；
   - `lib/http-search.ts` 暴露 4 个只读端点：`GET /api/memory/blocks/:id`、`GET /api/memory/details/search`、`GET /api/memory/details/:id`、`GET /api/memory/sessions/:id/blocks`；
   - `plugins/workbot-memory/__init__.py` 与 `plugins/workbot-memory/plugin.yaml` 将上述能力封装为 Hermes 只读逃生口工具（`memory_search_details` / `memory_read_detail` / `memory_read_block`），让主模型在需要原始字面依据时自行核验，回归测试位于 `tests/block-memory-v4.test.mjs`。
4. **默认开启跨会话召回**：
   - 自 `1cd9008` 起跨会话主动召回默认开启（日常未触及多跳时 0 子代理 LLM 调用，仅本地 FTS5 + Int8 + L1 画像），单会话或不需要时仍可在输入框随时一键关闭。

### 全量公榜实测总览（真模型 / 真实数据）

| 公开基准 | 规模 | 引擎版本 | 核心实测结果 | 详细报告 |
| --- | --- | --- | --- | --- |
| **C-MTEB `DuRetrieval`** | 100,001 篇中文 / 116,419 块 / 2,000 题 | **v4 (`mvp-3`)** Hybrid Int8 (`bge-m3`, `129.6 MB`) | `R@1 80.0%` / `R@5 93.9%` / `R@10 96.2%` / `NDCG@10 0.781`（FTS5 `p50 58.7 ms`）；+Rerank Hold-out `R@10 98.0%` / `NDCG 0.826`（v5→v6 零重算 `22 ms`、`0` fallback） | [EXPERIMENTS.md §3](../../packages/memory-manage/docs/EXPERIMENTS.md#3-中文十万级扩容实测c-mteb-duretrieval2k--100k--全-2000-题) |
| **ICLR 2025 `LongMemEval_S`** | 19,195 会话 / 615,728 块 / 500 题 | **v4 (`mvp-3`)** · `deepseek-flash (high)` | **7 类宏平均 `90.4%`**（v3.2 `86.5%`）、`preference` **`96.7%`（+43.3%）**、`assistant` **`96.4%`**、`abstention` **`96.7%`**、加权总分 `87.0%`（v3.2 `88.2%`），500 题总账单 ¥8.51 | [EXPERIMENTS.md §4](../../packages/memory-manage/docs/EXPERIMENTS.md#4-跨会话长期记忆演进全记录iclr-2025-longmemeval_s全-500-题) |
| **`LongMemEval-V2 Small`** | 200 轨迹 / 1,777 冷箱 / 9,665 块 / 422 题 | **v4 (`mvp-3`)** + Verify · `deepseek-flash (high)` | **全量 `73.70% (311/422)`**（Hold-Out-386 **`74.09%`**，非拒答 `81.63%`，LAFS `+10.96`），均检索 `5.26s` / 含核验 `9.68s` | [EXPERIMENTS.md §6](../../packages/memory-manage/docs/EXPERIMENTS.md#6-轨迹记忆全量评测longmemeval-v2small--medium-full-422) |
| **`LongMemEval-V2 Medium`** | 1,473 轨迹 / 14,401 冷箱 / 78,908 块 / 422 题 | **v4 (`mvp-3`)** + Verify · `deepseek-flash (high)` | **全量 `68.48% (289/422)`**（Hold-Out-386 **`69.17%`**，5× 扩容延迟仅 `+0.53s` 至 `5.79s`，`empty=0` / `timeout=0`，LAFS `+10.03`），422 题总账单 ¥15.28 | [EXPERIMENTS.md §6](../../packages/memory-manage/docs/EXPERIMENTS.md#6-轨迹记忆全量评测longmemeval-v2small--medium-full-422) |
