# Workbot Retrieval v2 实施计划（大规模多会话 · 超长文档 · Cross-Encoder Reranker · 压力评测集）

> **状态**：计划中（已确认产品契约，待按 R0 → R3 落地）  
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
- **Contextual 分块与分支写穿透（`lib/tokenizer.ts`、`lib/sessions.ts`、`lib/search-index.ts`）**：每块自动拼接 `[会话标题 · YYYY-MM-DD · 章节标题]` 用于分词与嵌入；`sessions.ts` 变更 `leafId` 时派发 `branch_changed` 同步更新 `isActive`。
- **内存 Int8 向量池（计划中：`lib/vector-slab.ts`）**：启动按当前 `vecModel` 仅加载向量列进连续 `Int8Array` 内存池，写穿透增量更新，查询做纯整数内积零 SQLite 读取。
- **可选 Cross-Encoder Reranker（计划中：`lib/reranker.ts`，接入 `lib/config.ts`、`lib/http-search.ts`、`public/index.html`、`public/shell.ts`）**：
  - 配置项：`RERANK_BASE_URL` / `RERANK_API_KEY`（与 Embedding 同源且留空时可便捷复用 Key）/ `RERANK_MODEL`；
  - 新增 `POST /api/test-rerank` 连通测试接口与设置页独立配置卡片；
  - 侧栏与跨会话引用条补充日期标签与 `精排` 徽章。
- **双层压力评测集（`scripts/eval-memory-rag.mjs` + 计划中：`scripts/eval-corpus-v2.mjs`）**：
  - **Tier 1 确定性离线回归（`npm run eval:memory`）**：~120 会话 / ~2,400 块（支持 `--scale 10000`），覆盖词法边界、长口语虚词问句、2.5 万字超长报告针孔与块尾、硬负样本/反义/无主语段落、跨会话知识更新与多跳、假前提拒答共 6 大分桶（52 条查询），输出 Recall@5、Precision@3、MRR@5、NDCG@5、Long-Doc Tail Recall、Abstention Accuracy 与 p50/p95 延迟。
  - **Tier 2 真模型四列消融（`npm run eval:memory -- --live`）**：直连真实 Embedding + Reranker 对比 `v1 基线 / v2 FTS5 / v2 Hybrid Int8 / v2 Hybrid + Reranker`，并支持加载本地 gitignore 的 `data/eval-personal.json` 私有题库。

---

## 4. 实施里程碑（R0 → R3）

| 里程碑 | 计划交付范围 | 验收标准 |
| --- | --- | --- |
| **R0：双层压力评测集与 v1 基线** | 计划中：`scripts/eval-corpus-v2.mjs`；升级 `scripts/eval-memory-rag.mjs` | 10 秒内跑完 6 分桶离线基线，复现并量化 B1–B6 基线分与万块延迟。 |
| **R1：去截断 + Contextual + ORM v4 懒回表** | `lib/orm/{schema,migrations}.ts`、`lib/tokenizer.ts`、`lib/sessions.ts`、`lib/search-index.ts`、`lib/search.ts`、`tests/hybrid-search.test.mjs` | `SCHEMA_VERSION=4` 双栈通过；超长文档尾段与长口语问句召回 ≥ 90%；1 万块纯 FTS5 `p95 < 25 ms`。 |
| **R2：Int8 向量池 + Reranker + 带日期邻块 RAG** | 计划中：`lib/vector-slab.ts`、`lib/reranker.ts`、`tests/reranker.test.mjs`；升级 `lib/embeddings.ts`、`lib/config.ts`、`lib/http-search.ts`、`lib/rag-recall.ts`、`lib/types.ts`、`tests/rag-recall.test.mjs` | Int8 体积降 75%、Recall 损益 < 1%、万块混合 `p95 < 60 ms`；Reranker 8s 超时自动降级；假前提拒答率 ≥ 90%；RAG 100% 标精确日期并支持邻块扩展。 |
| **R3：前端设置与引用 UI + 全量门禁与部署** | `public/{index.html,shell.ts,chat-ui.ts,store.ts,style.css}`、`docs/features/MEMORY-RAG.md`、`README.md` | 设置页 Reranker 卡片与引用日期徽章 360px/桌面视觉零溢出；`npm run gate` + 全量测试（SQLite/File `skipped=0`）+ CI 3 矩阵全绿 + 线上部署验收。 |
