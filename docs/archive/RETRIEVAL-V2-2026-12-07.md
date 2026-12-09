> **⚠️ 历史归档文档（Retrieval v2 已全部落地并演进至 v4 / `memory-manage@mvp-3`，仅供溯源）**
>
> 本文档记录 R0–R3（Retrieval v2）阶段的问题诊断、架构设计与 9.7k / 37k 校准基线。现行系统已演进为独立四层记忆引擎子模块（Retrieval v4），请查阅 [docs/features/MEMORY-RAG.md](../features/MEMORY-RAG.md) 与 [packages/memory-manage/docs/ARCHITECTURE.md](../../packages/memory-manage/docs/ARCHITECTURE.md)。

# Workbot Retrieval v2 实施计划（大规模多会话 · 超长文档 · Cross-Encoder Reranker · 压力评测集）

> **状态**：✅ 已落地（R0 → R3 全部完成，双引擎与浏览器回归全绿）  
> **前置实现**：[docs/features/MEMORY-RAG.md](../features/MEMORY-RAG.md)（v1 M1–M4 已落地于 `89d8753`）

---

## 1. 已确认的产品与工程契约

1. **规模定位**：个人 / 小团队中长期使用（数百至数千个会话、**1 万–10 万分块**，含 200+ 轮超长对话与 2–6 万字深度报告），继续坚守 **零第三方运行时依赖** 与 **Node 22 `node:sqlite` + Node 20 文件引擎双栈同构**。
2. **时效与知识更新策略**：排序保持时间中立（仅极端同分偏向较新），**每条跨会话注入片段强制标注精确日期 `[YYYY-MM-DD]`**，在系统提示词中引导模型自主对比不同日期的历史记录消解偏好或方案变更，不以激进时间衰减误杀经典旧约束。
3. **三档渐进能力**：
   - 默认零配置：增强 FTS5 + Contextual Prefix + 口语停用词 + 单会话防霸榜配额 + 懒回表；
   - 选填 Embedding：对称 Int8 标量量化 + 内存常驻扁平向量池（`~50 MB / 5 万块`，体积缩 75%，Recall 损益 `< 1%`）；
   - **选填 Cross-Encoder Reranker**：标准 `/rerank` 精排接口（如硅基流动 `BAAI/bge-reranker-v2-m3`、Jina、Cohere、本地 Xinference/vLLM），兼做校准绝对分拒答门控，超时 8s 自动降级 RRF 零阻断。
4. **科学评测驱动**：先建 **Tier 1 确定性离线压力回归集（6 大分桶 + `--scale 10000` 压测）+ Tier 2 `--live` 真模型四列消融对比**，再分步实现并量化对比 Before / After。

---

## 2. v1 实测暴露的 6 项瓶颈与目标

| 编号 | 模块 | v1 实测基线 | 根因 | v2 验收目标 |
| --- | --- | --- | --- | --- |
| **B1** | `lib/search-index.ts` | 553 字满载中文块尾部关键词 **0% 召回** | `tokenizeForIndex(content, 720)` 上限 < 满载中文 ~1,000 token | 优先发射全块 Bigram、上限提至 `1600`，块尾 **100% 召回** |
| **B2** | `lib/tokenizer.ts` | 27,415 字深度报告仅覆盖 **20.0%**，中后段 **0% 召回** | `chunkText` 默认 `maxChunks = 16` 且不感知 Markdown 标题边界 | 按 Markdown 标题与代码围栏切分，`maxChunks = 128`（覆盖 ~6 万字），中后段 **≥ 90% 召回** |
| **B3** | `lib/tokenizer.ts` | 30+ 字中文口语长问句后半句核心实体被截断 | 无停用词过滤 + `relaxedTokens.slice(0, 18)` 前序硬截 | 中英口语停用词剔除（保留否定词）+ 放宽至 36 实词，Recall@3 **≥ 90%** |
| **B4** | `lib/search.ts` | 10,000 块单次查询 **`570 ms` + `+93 MB` RSS**（`db.all()` 独占 `546 ms`） | 每轮查询全表反序列化 `searchChunks` + 全库遍历活跃分支 | `isActive` 写穿透落表 + SQL `WHERE id IN (...)` 懒回表 + 内存 Int8 向量池：纯 FTS5 **`< 20 ms`**、混合 **`< 60 ms`** |
| **B5** | `lib/search.ts` / `lib/rag-recall.ts` | 假前提仍过 `MIN_RRF_SCORE = 0.012` 误注入；400 轮会话霸榜；片段无真实日期 | 纯相对名次无绝对置信度门槛；无单会话配额；`updatedAt` 随重建漂移 | 假前提正确拒答率 **≥ 90%**；单会话粗排配额 ≤ 4；`sourceCreatedAt` 100% 标真实 `YYYY-MM-DD` |
| **B6** | `lib/rag-recall.ts` | 同主题多会话语义拥挤、肯定/否定反义项难仅靠 Bi-Encoder 区分 | 缺少阶段二 Cross-Encoder 细读精排与超长消息邻块扩展 | 可选 `/rerank` 精排 + `score >= 0.35` 拒答门控 + `[idx-1, idx, idx+1]` 邻块扩展 |

---

## 3. 核心架构与数据变更

- **ORM Migration v4（`lib/orm/schema.ts`、`lib/orm/migrations.ts`）**：`searchChunks` 幂等新增 `isActive`（复合索引 `['isActive', 'sessionId']`）、`section`、`chunkIndex`、`sourceCreatedAt`、`vecCodec`（`'i8' | 'f32'`）、`vecScale`，向下 100% 兼容 v3 老库与 Node 20 File 引擎。
- **Contextual 分块与分支写穿透（`lib/tokenizer.ts`、`lib/sessions.ts`、`lib/search-index.ts`）**：每块自动拼接 `[会话标题 · YYYY-MM-DD · 章节标题]` 用于分词与嵌入；`sessions.ts` 变更 `leafId` 时派发 `branch_changed` 同步更新 `isActive`；FTS5 写入改为 `rowid` 对齐的 O(log N) 维护，彻底消除旧版万块建索引卡顿。
- **内存 Int8 向量池（`lib/vector-slab.ts`）**：按当前 `vecModel` 仅投影加载向量列进连续 `Int8Array` 内存池，写穿透增量更新，查询做纯整数内积零 SQLite 读取并施加单会话 ≤ 4 块防霸榜配额。
- **可选 Cross-Encoder Reranker（`lib/reranker.ts`，接入 `lib/config.ts`、`lib/http-search.ts`、`public/index.html`、`public/shell.ts`）**：
  - 配置项：`RERANK_BASE_URL` / `RERANK_API_KEY`（与 Embedding 同源且留空时自动复用 Embedding Key）/ `RERANK_MODEL`；
  - 作用范围：**侧栏搜索 + 跨会话 RAG 共用精排**，8 秒超时或异常无缝降级 RRF；
  - 新增 `POST /api/test-rerank` 连通测试接口与设置页独立配置卡片；侧栏与跨会话引用条均展示日期与 `精排` 徽章。
- **双轨压力评测体系（`scripts/eval-memory-rag.mjs`、`scripts/eval-corpus-v2.mjs`、`scripts/eval-public-bench.mjs`）**：
  - **工程压力回归（`npm run eval:memory`）**：120 会话 / ~1,931 块（支持 `--scale 10000` 扩至 ~9,731 块与 `--live` 真模型消融），覆盖 6 大分桶（52 条查询）。
  - **权威公榜适配器（`npm run eval:public`）**：按需拉取并缓存至 `data/benchmarks/`，支持 **ICLR 2025 LongMemEval** 与 **MIRACL-zh** 公开基准（自动回退 `hf-mirror.com`）。

---

## 4. 实施里程碑与 Before / After 实测结果

| 里程碑 | 交付内容 | 状态 |
| --- | --- | --- |
| **R0：双轨评测集与 v1 基线** | `scripts/eval-corpus-v2.mjs`、`scripts/eval-memory-rag.mjs`、`scripts/eval-public-bench.mjs` | ✅ 已完成 |
| **R1：去截断 + Contextual + ORM v4 懒回表** | `lib/orm/schema.ts`、`lib/orm/migrations.ts`、`lib/tokenizer.ts`、`lib/sessions.ts`、`lib/search-index.ts`、`lib/search.ts` | ✅ 已完成 |
| **R2：Int8 向量池 + Reranker + 带日期邻块 RAG** | `lib/vector-slab.ts`、`lib/reranker.ts`、`lib/embeddings.ts`、`lib/config.ts`、`lib/http-search.ts`、`lib/rag-recall.ts`、`lib/types.ts`、`tests/reranker.test.mjs` | ✅ 已完成 |
| **R3：前端设置与引用 UI + 全量门禁验收** | `public/index.html`、`public/shell.ts`、`public/chat-ui.ts`、`public/store.ts`、`public/app.ts`、`public/style.css`、`docs/features/MEMORY-RAG.md`、`README.md` | ✅ 已完成 |

### 实测 Before → After 对比（120 会话压力集 + 9,731 块压测 + LongMemEval 公榜）

| 评测维度 | v1 基线（1,907 块） | v2 零配置 FTS5（1,931 / 9,731 块） | v2 混合 Int8（9,731 块） | v2 混合 Int8 + Reranker（9,731 块） |
| --- | --- | --- | --- | --- |
| **Recall@5 / MRR@5** | 81.4% / 0.766（FTS） | **95.3% / 0.903**（9.7k: 95.3% / 0.896） | **97.7% / 0.981** | **97.7% / 0.977** |
| **长口语虚词问句（B3）** | 70.0% (7/10) | **100.0% (10/10)** | **100.0% (10/10)** | **100.0% (10/10)** |
| **2.6 万字长文针孔/块尾（B1+B2）** | 12.5%–25.0% | **100.0% (8/8)** | **100.0% (8/8)** | **100.0% (8/8)** |
| **反义硬负样本 Top-1** | 66.7%（Hybrid） | **100.0%** | **100.0%** | **100.0%** |
| **假前提拒答率（Abstention）** | 37.5% (3/8) | **75.0% (6/8)** | 62.5% (5/8) | **87.5% (7/8)** |
| **跨会话日期标明率** | 0.0% | **100.0%** | **100.0%** | **100.0%** |
| **单次查询延迟 p50 / p95** | 44.1 / 57.8 ms（1.9k 块） | **3.9 / 31.0 ms**（9.7k: **4.1 / 30.4 ms**） | **5.6 / 55.1 ms**（9.7k） | **4.8 / 25.1 ms**（9.7k） |
| **查询期 RSS 内存增量** | +172.9 MB（1.9k 块） | **+17.3 MB**（9.7k） | **+5.2 MB**（9.7k） | **+6.8 MB**（9.7k） |
| **ICLR 2025 LongMemEval（真模型 `bge-m3` + `bge-reranker-v2-m3`，30 题 / 2,300 块）** | — | Recall@5 = 92.0% · MRR@5 = 0.817 · 拒答 0/5 | Recall@5 = **100.0%** · MRR@5 = 0.881 · 拒答 0/5 | Recall@10 = **100.0%** · **MRR@5 = 0.910** · **NDCG@5 = 0.897** · **拒答 5/5 (100%)** |

> **真模型校准记录（硅基流动 `BAAI/bge-m3` + `BAAI/bge-reranker-v2-m3` 实测）**：
> - 中文 50 会话 / 811 块 / 52 题实测：`Hybrid Int8 + Reranker` 达到 **Recall@5 = 100.0% (43/43)、Precision@3 = 98.4%、MRR@5 = 0.988、长文针孔 8/8、反义硬负样本 3/3（1.00 vs 0.016）、假前提拒答 8/8 (100%)**；
> - 据真实分数分布校准了 3 处关键工程参数：① Reranker 候选池扩至 32 槽并按会话轮询多样化（每会话首轮 ≤ 2 块，防长会话挤满候选池）；② 侧栏搜索移除 `< 0.15` 一刀切过滤（保留零字面重合短词如 `0.003` 但仍比干扰高 200 倍的正例，仅过滤精排 < 0.001 且向量/词法双弱的纯噪声）；③ 跨会话 RAG 拒答门控精准定为 `0.20`（实测中文 8/8 假前提 ≤ 0.0055、LongMemEval 近义假前提 5/5 ≤ 0.0476），无精排向量门槛按 `bge-m3` 基线调至 `0.58`，并补充 `embedTexts` 429/5xx 指数退避重试。
> - **37,111 块全量 LongMemEval（940 真实会话）边界压测与快赢优化**：① 根治 SQLite 无统计信息下 `stitchAdjacentChunks` 误选低基数 `searchChunks_kind` 导致的全表扫描（改走 `searchChunks_nodeId` 索引并在更新/回表处用 `+kind` 抑制），叠加密集英文停用词清洗与宽松 `OR` 仅对 ≥4 字符实词开前缀 `*`，将 37k 规模 FTS5 + RAG 召回 `p95` 从 **1,618.9 ms 压至 64.4 ms（提速 25 倍）**，全量 500 题 FTS5 `R@5` 升至 **78.5%**；② 修复 `hybridSearchChunks` 遗留的 24 槽上限并将 `RERANK_POOL_SIZE` 定型于收益平台点 **48**（补齐 `/rerank` 429/5xx 退避重试、确认 `MIN_RERANK_SCORE = 0.20` 为帕累托拐点），37,111 块 150 题 7 大类精排 `R@5` 从 **80.0% → 84.2%（+4.2%）**、`R@10 = 90.0%`、`MRR@5 = 0.710`，中文 1,931 块真模型实测保持 `Recall@5 = 100.0% / MRR@5 = 0.988 / 假前提拒答 8/8 (100%)`。
