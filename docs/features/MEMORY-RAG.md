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

---

## 6. 官方大样本公榜完整基线（Retrieval v3 · `3230364`，2026-12-07）

在未修改生产代码 `3230364` 上，使用真实 `BAAI/bge-m3` Int8 向量池、`BAAI/bge-reranker-v2-m3` 精排与 `deepseek-flash`（非思考）完成两大公开基准 100% 全量实测（永久缓存于 gitignore 的 `data/benchmarks/`）：

### 6.1 中文十万级检索全榜：C-MTEB `DuRetrieval`（100,001 篇中文文档 / 116,419 块 × 全 2,000 题）

- Int8 常驻向量池仅占 **`129.63 MB`** 内存（冷加载 `2.26 s`，116,419/116,419 块零失败，API 成本 ¥0）。

| 切分与引擎 | 题数 | R@1 | R@3 | R@5 | R@10 | MRR@10 | NDCG@10 | p50 / p95 |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **全量 · 零配置中文 FTS5** | **2,000** | 66.2% | 79.8% | **82.7%** | **86.1%** | 0.735 | 0.519 | 153 / 218 ms |
| **全量 · Hybrid Int8 (`bge-m3`)** | **2,000** | **80.7%** | **90.8%** | **93.2%** | **95.7%** | **0.862** | **0.769** | 1,176 / 2,512 ms |
| Dev · Hybrid Int8 / +Reranker | 100 | 80.0% / 81.0% | 90.0% / 88.0% | 92.0% / 90.0% | 96.0% / 93.0% | 0.854 / 0.852 | 0.774 / **0.813** | 1,122 / 1,701 ms |
| Hold-out · Hybrid Int8（盲测） | 1,900 | 80.7% | 90.8% | **93.3%** | **95.6%** | **0.862** | **0.768** | 1,180 / 2,512 ms |
| Hold-out · Hybrid + Reranker（盲测样本） | 100 | **85.0%** | **93.0%** | **96.0%** | **98.0%** | **0.895** | **0.830** | 1,670 / 2,780 ms |

### 6.2 跨会话长对话记忆全榜：ICLR 2025 `LongMemEval_S`（全部 500 题 × 每题均值 47.7 场 115K 干草堆）

- 去重 19,195 场真实多轮会话、**615,728 块**全量 `bge-m3` 零失败（Int8 向量池 `1,037 MB`）；30 道偏好题完整 1,400 场干草堆全量独立画像提炼；DeepSeek `deepseek-flash` 全程总账单仅 **¥4.93**（画像 ¥1.26 + Agentic ¥2.49 + 500 题作答 ¥0.90 + 判分 ¥0.27）。

| 维度 / 题型 | 题数 | FTS5 Top-5 | v3 Stage 0 Top-5 (All) | v3 全栈 Any (All) | 端到端 QA（`deepseek-flash` 非思考） |
| --- | :---: | :---: | :---: | :---: | :---: |
| **全量总榜（Overall 500）** | **500** | 84.6% (423) | **96.8% (484)** *(可排 99.4%)* | 87.0% (**82.2%**) | **74.6% (373/500)** |
| Dev 35 / **Hold-out 465（纯盲测）** | 35 / **465** | 88.6% / 84.3% | 94.3% / **97.0%** | 80.0% / **82.4%** (All) | 77.1% / **74.4% (346/465)** |
| `abstention`（诚实拒答） | 30 | 20.0% | 56.7% | 56.7% | **96.7% (29/30)** |
| `knowledge-update`（事实更新） | 72 | 98.6% | 100.0% (100.0%) | 94.4% (77.8%) | **80.6% (58/72)** |
| `single-session-user`（用户事实） | 64 | 90.6% | 100.0% (100.0%) | 90.6% (90.6%) | **79.7% (51/64)** |
| `multi-session`（跨会话盘点） | 121 | 87.6% | 100.0% (93.4%) | 100.0% (**97.5%**) | **79.3% (96/121)** |
| `single-session-assistant`（助手曾答） | 56 | 100.0% | 100.0% (100.0%) | 96.4% (96.4%) | **69.6% (39/56)** |
| `temporal-reasoning`（时序推理） | 127 | 88.2% | 98.4% (85.8%) | 73.2% (66.1%) | **64.6% (82/127)** |
| `single-session-preference`（隐式偏好） | 30 | 46.7% | 96.7% (96.7%) | 80.0% (80.0%) | **60.0% (18/30)** |

- **127 道失分题根因诊断**：底层检索真漏检仅 **4 题（0.8%）**；最大失分项为 ① 手写正则路由器漏判 `temporal-reasoning` 时间线排序题（触发 Agentic 82 题答对 **`97.6% (80/82)`**，未触发 45 题跌至 **`4.4% (2/45)`**）与门控拦杀合计 **49 题（38.6%）**；② 全部正确会话已入上下文但仍答错 **61 题（48.0%）**，核心指向跨节点问答对（`user ↔ assistant`）拼接断链、同会话更新多块去重与画像强译中文跨语种余弦衰减。

### 6.3 Retrieval v3.1 纯通用修复与全量双榜盲测对比（2026-12-08）

针对上述 127 题诊断与十万级延迟画像，仅落地 **5 项模型无关、语种无关的第一性原理通用修复**（显式拒绝针对单题/单集的启发式补丁）：
1. **`getSession` `O(1)` 哈希索引**（`lib/sessions.ts`）：维护 `sessionById` Map 与增删/导入/淘汰同步，消除十万会话下回表线性扫描。
2. **RRF 宽松 OR 词法覆盖率降权**（`lib/search.ts`）：开启向量检索时，对非严格 AND 的宽松 OR 命中按 `lexCoverage` 缩放 FTS 权重，抑制单泛词噪音压制纯语义首位。
3. **跨节点问答对（`user ↔ assistant`）拼接 + Top-1 高置信多块合并**（`lib/rag-recall.ts`）：命中提问节点自动补配对回复、命中回复节点前置提问；同一 Top-1 会话存在非相邻高置信块时按时间序合并进首槽，不占其他会话多样性名额。
4. **时间线多跳覆盖 + 信号驱动自适应升级**（`lib/rag-recall.ts`、`lib/http-chat.ts`）：扩充中英通用时间线/先后顺序多跳模式；Stage 0 被 `0.20` 门控挡空但粗排呈现强语义/跨会话分散信号时，经 `shouldEscalateFromStage0` 自动升级 Stage 2 Agentic 核查。
5. **画像保留原文语种与自包含事实 + Embedding 超时重试**（`lib/user-profile.ts`、`lib/embeddings.ts`）：消除强译中文导致的跨语种余弦衰减，并给 Embedding 内部超时增加 1 次退避重试（1,400 场画像提炼 0 次超时）。

#### 双公榜全量 Before (`3230364`) vs After (`v3.1`) 对比

| 基准与指标 | `3230364` 基线 | **`v3.1` 通用修复** | 净变化 |
| --- | :---: | :---: | :---: |
| **`DuRetrieval` 100k · FTS5（全 2,000q）** | `82.65% R@5` · `0.5189 NDCG` · `153.1 ms` | `82.65% R@5` · `0.5189 NDCG` · **`59.6 ms`** | **快 2.57×**（质量零损） |
| **`DuRetrieval` 100k · Hybrid Int8（全 2,000q）** | `80.65% R@1` / `93.20% R@5` / `95.65% R@10` / `0.7686 NDCG` · `1,176.3 ms` | `79.85% R@1` / **`93.90% R@5`** / **`96.15% R@10`** / **`0.7808 NDCG`** · **`528.3 ms`** | **快 2.23×** · `R@5 +0.70%` · `NDCG +0.0122`（`R@1 -0.80%`） |
| **`DuRetrieval` 100k · Hybrid Hold-out 1,900q** | `80.68% R@1` / `93.26% R@5` / `95.63% R@10` / `0.7684 NDCG` · `1,180 ms` | `80.05% R@1` / **`93.95% R@5`** / **`96.16% R@10`** / **`0.7812 NDCG`** · **`514.5 ms`** | **快 2.29×** · `R@5 +0.69%` · `NDCG +0.0128`（`R@1 -0.63%`） |
| **`DuRetrieval` 100k · Hybrid+Rerank Hold-out 100q** | `85.0% R@1` / `96.0% R@5` / `98.0% R@10` / `0.830 NDCG` · `1,670 ms` | `84.0% R@1` / **`96.0% R@5`** / **`98.0% R@10`** / `0.821 NDCG` · **`1,046 ms`** | **快 1.60×**（R@5/R@10 持平） |
| **`LongMemEval_S` · 全量总榜（Overall 500）** | `74.6% (373/500)` · `¥4.93` | **`77.0% (385/500)`** · `¥5.74` | **`+2.4%`（+12 题）**；同口径真实路由 **`+4.6%`（+23 题）** |
| **`LongMemEval_S` · Dev 35 / Hold-out 465** | `77.1% (27/35)` / `74.4% (346/465)` | **`82.9% (29/35)`** / **`76.6% (356/465)`** | `+5.7%` / **`+2.2%`（+10 题）** |
| `temporal-reasoning` (127) | `64.6% (82/127)` | **`72.4% (92/127)`** | **`+7.9%`**（时间线 + 信号升级 `0/10→8/10`） |
| `single-session-user` (64) | `79.7% (51/64)` | **`84.4% (54/64)`** | **`+4.7%`**（+3/-0 零回退） |
| `knowledge-update` (72) | `80.6% (58/72)` | **`84.7% (61/72)`** | **`+4.2%`**（+4/-1） |
| `single-session-assistant` (56) | `69.6% (39/56)` | **`73.2% (41/56)`** | **`+3.6%`**（问答对拼接生效） |
| `abstention` (30) | `96.7% (29/30)` | **`96.7% (29/30)`** | **`+0.0%`**（17 题进 Agentic 零幻觉、升级 0 误触发） |
| `single-session-preference` (30) | `60.0% (18/30)` | **`60.0% (18/30)`** | `+0.0%`（+5/-5） |
| `multi-session` (121) | `79.3% (96/121)` *(基线脚本强送 Stage 2)* | **`74.4% (90/121)`** *(100% 真实生产路由)* | `-5.0%` 源于移除基线题型直通（15 题回落 `stage0`）；留在 `stage2-complex` 的 **104 题同口径反升 `77.9% → 82.7% (+4.8%)`** |

- **路由与成本实证**：`v3.1` 在 `LongMemEval_S` 全 500 题中完全去除题型作弊后，`stage2-escalated` 触发 17 次并把端到端准确率从 **`2/17 (11.8%)` 拉升至 `14/17 (82.4%)`**（0 回退、对 `abstention` 0 误触发）；总账单 **¥5.74**（画像 ¥1.53 + Agentic ¥2.87 + QA ¥1.06 + Judge ¥0.28）。
