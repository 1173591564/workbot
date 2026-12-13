<div align="center">

# 🐋 Workbot

**自托管双通道 AI 助手与 Generative UI 工作台**

集成 **DeepSeek 官方全家桶**（快速对话 / 联网搜索 / 网页阅读 / 原生多轮视觉）、**Hermes Agent**（长耗时深度任务）与 **多轮交互工作台（Surface）**，由单一 TypeScript 服务端与多端统一界面承载，编译后零第三方运行时依赖。

![Node.js](https://img.shields.io/badge/Node.js-20%2B-brightgreen?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-blue?style=flat-square)
![Runtime Deps](https://img.shields.io/badge/Runtime_Deps-0-teal?style=flat-square)
![Storage](https://img.shields.io/badge/Storage-SQLite_%2F_JSON-blueviolet?style=flat-square)
![Clients](https://img.shields.io/badge/Client-Web_%2B_Android-orange?style=flat-square)

[架构总览](#架构总览) ·
[核心特性](#核心特性) ·
[快速开始](#快速开始) ·
[配置参考](#配置参考) ·
[API 文档](#api-文档) ·
[开发与门禁](#开发与门禁) ·
[移动端与桌面端](#移动端与桌面端)

</div>

---

## 架构总览

Workbot 将「低延迟日常问答」「异步长耗时 Agent 任务」与「结构化人机协作工作台」收拢在同一进程、同一份会话树与同一套跨端 UI 中：

```mermaid
flowchart LR
  Web["Web 前端 (Desktop / Mobile)"] --> Auth["Workbot Server (Node 20+ / Bearer Auth / SSE / Session Lock)"]
  Android["Android WebView 壳"] --> Auth
  Auth --> Fast["DeepSeek 官方 API (deepseek-flash / deepseek-v4-pro / Search / Files Vision)"]
  Auth --> Deep["Hermes Agent (Detached Runs / Tools / Generative UI Surface)"]
  Auth --> ORM["Single-Process ORM (node:sqlite on Node 22+ / JSON Engine on Node 20)"]
```

### 双通道定位

| 维度 | 快速模式（Fast Mode） | 深度模式（Deep Mode） |
|---|---|---|
| **执行后端** | DeepSeek 官方直通（`lib/deepseek.ts`） | Hermes Agent 桥接（`lib/hermes.ts`） |
| **典型场景** | 秒级问答、联网查证、网页阅读、图文多轮对话 | 分钟级研究、多步工具链、本地/扩展技能、生成工作台 |
| **生命周期** | SSE 实时直通，客户端断开即中止 | **连接解耦后台执行**：锁屏或断连后服务端持续消费流并落库，重开自动轮询恢复 |
| **会话拓扑** | 完整树形结构，支持任意节点编辑与 `‹ 1/2 ›` 分支切换 | 绑定 `hermesId` 后锁定为线性线程，支持「换线播种」回退 |
| **交互交付** | 富文本、LaTeX 公式、引用角标、工具调用卡片 | 支持交付 **Generative UI 工作台（`surface`）** 或一次性 **`html-form`** |

---

## 核心特性

### 1. 快速对话与多模态
- **双模型协同**：支持 `deepseek-flash`（高速响应，支持联网工具与原生看图）与 `deepseek-v4-pro`（深度推理）；已全面迁移至官方 2026-07 现行模型与服务端工具体系。
- **富文本与公式排版**：支持代码语法高亮、一键复制、可折叠深度思考卡片，以及基于 `public/temml.js` 的 LaTeX → MathML 实时渲染（行内 `$…$` / `\(...\)` 与块级 `$$…$$` / `\[...\]`，免疫 `$5` 类货币误判）。
- **零漂移引用角标**：官方 `deepseek_web_search` 与 `deepseek_read_url` 过程实时可视化；`public/markdown.ts` 在前置阶段按精确 Unicode 码点注入私用区哨兵，规避流式分段、长 URL、公式渲染与重复短语偏移，同落点正序展示 `[1][2][3]` 并支持键盘焦点跳转。
- **原生多轮视觉与文档解析**：
  - 支持 `+` 选择、拖拽、粘贴及移动端原生拍照上传。
  - **图片跨轮可见**：JPEG / PNG / GIF / WebP 通过 `purpose=user_data` 上传，跨轮与重新生成统一发送 `{ type: 'file', file_id }`（零 base64 冗余、免收 OCR 费）；BMP / TIFF 客户端自动转码为 JPEG；上游返回失效 `file_id`（HTTP 400）时自动剥离并降级重试一次；兼容历史 `text_recognition` 旧记录标记。
  - **文档分级路由**：纯文本 / 表格 / 电子书走 `user_data`；PDF / Office 走 `rich_layout_recognition`。
- **树形历史与并发保护**：支持编辑任意历史提问生成分支；`lib/session-lock.ts` 对快速通道实施会话级并发互斥，第二发并发请求返回 `409` 并安全退回草稿。

### 2. 长耗时深度任务（Hermes Agent）
- **断连续跑与重启自动恢复**：提问落库即推进叶节点，`deepRuns` 在内存中持续镜像内容、思考与工具事件；同时在 `meta` 表登记在途记录，即使服务在任务执行中途重启，启动后也会自动只读轮询 Hermes 会话把完成的回答与工作台补回落库（绝不重复发问）。
- **深度模式附件**：支持向 Hermes 发送多模态图片（经原生 `image_url` 通道）与纯文本/代码文件（以 `<attachment>` 块内联发送，数据库仅保存轻量附件芯片元数据）。
- **任务完成提醒**：后台页签自动更新标题栏并触发浏览器桌面通知（已授权时，仅首次发起深度任务询问一次），前台轮询或锁屏回前台自动轻提示结果已就绪。
- **上下文桥接与换线回退**：由快速会话切入深度模式时自动压缩近期历史作为背景；回退（`POST /api/sessions/:id/rewind`）通过本地截断、新一代 `hermesId` 绑定及下轮摘要重播实现线程一致性。
- **浏览器视角预览（可选）**：启用 `HERMES_BROWSER_PREVIEW=1` 后，每轮任务可附带 Hermes 浏览器工作区截图用于观测进度，聊天页不落盘保存图像。

### 3. Generative UI 工作台与交互表单
- **多轮可交互面板**：模型可在回复末尾输出 `surface` 代码块，渲染为由可信组件（布局、展示、表格、输入控件、按钮、受限脚本岛）构成的任务工作台；用户可在面板内完成「编辑草稿 → 触发动作 → 接收局部补丁」闭环，无需反复切回聊天输入框。
- **草稿持久化与三方合并**：未提交表单值存于浏览器 `localStorage`（`public/surface-drafts.ts`），刷新或断线重连不丢失；服务端与本地并发修改同一字段时触发显式冲突提示，由用户决策保留版本。
- **动作排队与幂等恢复**：工作台动作与深度对话共享执行锁（忙时返回 `202` 自动排队，过期/归档返回 `409` 与最新快照），按 `eventId` 去重；服务异常重启时，未决动作统一标记为「待核实」，绝不盲目重放。
- **默认安全边界**：默认按 `Script.reads ∪ edits` 最小路径切片下发数据，脚本自触发动作需经用户确认条点选「允许执行」后转发（设计详见 [docs/architecture/WORKBENCH-SANDBOX.md](docs/architecture/WORKBENCH-SANDBOX.md)）；设置 `WORKBENCH=0` 可整体降级为一次性 `html-form`。
- **移动端与无障碍打磨**：小屏与横屏自适应断点、单行横向滑动工具胶囊（动态双侧渐隐）、工作台/记忆抽屉软键盘避让、纸墨自研轻确认弹窗与 `/` 斜杠快捷指令浮层，以及动作锁释放后的控件/选项焦点自动还原。

### 4. 长期记忆、四层检索与 Token 治理（[docs/features/MEMORY-RAG.md](docs/features/MEMORY-RAG.md)）
- **Token 用量账本与 1M 上下文水位计**（`lib/usage.ts`、`lib/token-budget.ts`）：全通道采集快速、深度、工作台编译、动作、画像与召回消耗，精确统计 DeepSeek 前缀缓存命中率与参考费用；底栏常驻上下文水位条，点击展开「Token 用量与上下文」统计面板。
- **独立零依赖结构化记忆引擎（v2 · `packages/memory-manage`）**：核心记忆引擎收口为极简 4 张核心表（`blocks` / `memoryIndex` / `blockAttachments` / `turnRecalls`，详见 [packages/memory-manage/docs/CONTRACT-V2.md](packages/memory-manage/docs/CONTRACT-V2.md)），经 `lib/memory-bridge.ts` 注入 `MemoryHost` 与 Workbot 共享 ORM 事务与会话树：
  - **L0 结构化工作记忆**（`lib/memory.ts`、`lib/memory-compactor.ts`）：7 维结构（目标 / 约束 / 事实 / 排除项 / 待决 / 脉络 / 置顶永久指令），非破坏性压缩（默认 256K 自动压缩，支持 `/compact` 与手动编辑）；
  - **唯一真相与冷附件隔离**（`lib/block-store.ts`，ORM v8）：对话原文仅存 `nodes`，`blocks` 存 Q↔A 确定性骨架与覆盖链；工具输出、长附件与搜索来源落盘 `data/details/` + `blockAttachments` + 纯词法 `attachment_fts`（零向量池污染）；
  - **三合一索引与两阶段写入**（`lib/search-index.ts`、`lib/struct-extractor.ts`）：同步热写 `content` 切片 + 异步队列为高价值块提取强专名 `entity` 与未来提问场景 `trigger`（向量撞车时自动触发覆写裁决）；
  - **纯算法三路增量召回 + 5 个统一主模型只读工具**（`lib/search.ts`、`lib/recall.ts`、`lib/memory-tools.ts`、`lib/http-search.ts`、`plugins/workbot-memory/__init__.py`）：零前置 Librarian、零重复注入（`turnRecalls` + `visibleBlockIds` 按轮附着保住前缀 KV 缓存），紧凑同构 7 字段 JSON 注入，主模型按需直调 5 个只读工具无损翻页或反查附件。
- **全量公榜实证**（详见 [packages/memory-manage/docs/EXPERIMENTS.md](packages/memory-manage/docs/EXPERIMENTS.md)）：
  - `DuRetrieval` 100k（10 万篇中文）：v4 零重算全量复测 FTS5 p50 `58.7 ms`，Hybrid Int8 `R@1 80.0%` / `R@5 93.9%` / `R@10 96.2%` / `NDCG@10 0.781`（+Rerank Hold-out `R@10 98.0%`）；
  - `LongMemEval_S` 全 500 题（61.5 万块）：v4 7 类宏平均 **`90.4%`**（全量 `87.0%`，偏好 `96.7%`，拒答 `96.7%`）；
  - `LongMemEval-V2` 全 422 题：Small **`73.70%`**（Hold-Out `74.09%`，LAFS `+10.96`）、Medium 500 轨迹 **`68.48%`**（Hold-Out `69.17%`，LAFS `+10.03`，`¥0.036/题`）。

### 5. 多端同步、持久化与可观测性
- **统一鉴权**：全部 `/api/*` 接口校验 `Authorization: Bearer <token>`（优先读取 `AUTH_TOKEN`，否则首次启动生成至 `data/auth-token`）。
- **零外部依赖 ORM**（`lib/orm/index.ts`）：Node.js 22+ 使用内置 `node:sqlite` 持久化至 `data/workbot.db`，Node.js 20 自动降级为同构多表文件引擎 `data/workbot.db.json`；启动时自动迁移历史 JSON 数据，且会话/工作台变更走事务保障一致性。
- **多端协同与备份**：空闲时段通过 `public/session-watch.ts` 检测其余设备的增量更新并温和提示；支持会话标题与当前分支全文检索（`?q=`）及设置页全量 JSON 导入/导出。
- **诊断与版本追踪**：全链路注入 6 位 `X-Request-Id`（如 `a1b2c3`）并关联服务端简洁日志；`/api/health` 提供版本三元组，并在设置页与网页端、安卓壳版本并列展示；`npm run selfcheck` 提供只读部署体检。

---

## 快速开始

### 环境要求

- **Node.js 20+**（推荐使用 **Node.js 22+** 以启用 `node:sqlite`）
- **零运行时依赖**：`package.json` 仅包含编译与类型检查所需的开发依赖（`typescript`、`@types/node`）

### 本地构建与启动

```bash
# 1. 安装开发依赖并编译 TypeScript 源码
npm ci
npm run build

# 2. （可选）预配置环境变量
cp .env.example .env

# 3. 启动服务（默认监听 0.0.0.0:3000）
node server.js
```

启动后访问 <http://localhost:3000>：
1. 根据提示输入访问令牌（见终端输出或 `data/auth-token`，也可通过 `AUTH_TOKEN` 预设）。
2. 在左下角「设置」中填入 `DEEPSEEK_API_KEY`（`sk-...`）即可开始对话，或预先写入 `.env`。

### Docker 部署

由于仓库不提交编译产物（`*.js` 已被 `.gitignore` 忽略），**构建镜像前务必先执行 `npm run build`**：

```bash
npm ci && npm run build
docker build -t workbot .
docker run -d --name workbot \
  -p 3000:3000 \
  -v $(pwd)/data:/app/data \
  --env-file .env \
  workbot
```

### 部署自检与问题定位

```bash
npm run selfcheck
# 常用参数：--root /srv/bot --port 3100 --json
```

`scripts/selfcheck.mjs` 以只读方式核查 Node 版本、`node:sqlite` 可用性、环境变量与配置、令牌、`data/` 读写权限、端口占用、在跑实例健康度与局域网地址，并给出可执行修复建议。

当接口返回错误时，前端会附带 6 位请求编号（例如 `Key 无效（401）（编号 a1b2c3）`），可直接在服务端日志中按 `X-Request-Id` 检索：

```text
[req a1b2c3] POST /api/chat → 400 深度模式暂时不支持附件
```

---

## 配置参考

所有配置项均支持通过 `.env` 或进程环境变量注入：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `DEEPSEEK_API_KEY` | 空（也可页面填写） | DeepSeek 官方 API Key |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | 上游服务地址（仅允许 `http://` 或 `https://`） |
| `SYSTEM_PROMPT` | 内置中文助手提示词 | 默认系统提示词（可通过页面设置覆盖或清空） |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP 服务监听端口与绑定地址 |
| `AUTH_TOKEN` | 读取或生成 `data/auth-token` | `/api/*` Bearer 访问令牌 |
| `HERMES_URL` | `http://127.0.0.1:8642` | Hermes Agent 服务地址 |
| `HERMES_API_KEY` | 空 | 配置后解锁前端深度模式与工作台能力 |
| `HERMES_BROWSER_PREVIEW` | 未开启 | 设为 `1` 且配置 Hermes 时按轮附带浏览器截图预览 |
| `WORKBENCH` | 开启 | 设为 `0` 关闭工作台能力，退回一次性 `html-form` |
| `WORKBENCH_SCRIPT_ACTIONS` | `confirm` | 脚本岛动作授权策略（`auto` 可应急退回自动转发） |
| `WORKBENCH_SCRIPT_READS` | `strict` | 脚本岛数据可见范围（`legacy` 可应急退回全量 `data`） |
| `ORM_ENGINE` | 自动探测 | 设为 `file` 强制使用 JSON 多表引擎（用于兜底回归验证） |
| `AUTO_COMPACT` / `AUTO_COMPACT_THRESHOLD` | `开启` / `256000` | 长对话自动记忆压缩开关与阈值（支持设置页切换 `128K / 256K / 512K / 关闭`） |
| `EMBEDDING_BASE_URL` / `EMBEDDING_API_KEY` / `EMBEDDING_MODEL` | 空（零配置 FTS5） | 可选 OpenAI 兼容 Embedding 服务（如硅基流动 `BAAI/bge-m3`、通义、本机 Ollama） |
| `RERANK_BASE_URL` / `RERANK_API_KEY` / `RERANK_MODEL` | 空（未启用精排） | 可选 Cross-Encoder Reranker（与 Embedding 同源留空 Key 时自动复用） |
| `PROFILE_AUTO_EXTRACT` / `AGENTIC_RECALL` | 均默认开启（`!== '0'`） | 跨会话用户画像后台自动提炼开关 / 流前多步图书管理员检索开关 |

---

## API 文档

> 全部 `/api/*` 端点均要求请求头携带 `Authorization: Bearer <token>`。

| 方法 | 路径 | 用途 |
|---|---|---|
| `GET` | `/api/config` | 读取配置（Key 掩码返回，附带可用模型列表与 `browserPreview` 标志） |
| `POST` | `/api/config` | 更新 `apiKey` / `baseUrl` / `webSearch` / `readUrl` / `thinking` / `safety` / `title` / `systemPrompt` |
| `POST` | `/api/test-key` | 请求上游 `/models` 验证 API Key 连通性 |
| `POST` | `/api/files` | 文件上传代理（原始字节 + `X-Filename` / `X-Purpose`，单文件上限 100 MiB） |
| `GET` | `/api/sessions` | 获取会话列表（可选 `?q=` 检索标题与当前分支正文） |
| `POST` | `/api/sessions` | 创建新会话 |
| `GET` | `/api/sessions/:id` | 获取会话详情（当前分支消息、分支点映射、工作台快照与运行中状态） |
| `PATCH` | `/api/sessions/:id` | 修改标题 / 模型或切换分支（`leafId` 或 `'prev'` / `'next'`） |
| `DELETE` | `/api/sessions/:id` | 删除会话（运行中的深度会话或工作台会被安全拦截） |
| `POST` | `/api/sessions/:id/rewind` | 深度会话换线回退（本地截断并重置新一代 `hermesId`） |
| `GET` / `PUT` | `/api/sessions/:id/memory` | 读取或手动编辑会话结构化工作记忆 |
| `POST` | `/api/sessions/:id/compact` | 手动触发非破坏性记忆压缩（可选 `focus` 聚焦重点） |
| `GET` | `/api/usage/stats` | 查询今日 / 7 天 / 30 天 / 全部 Token 消耗、缓存命中率与分通道趋势 |
| `GET` / `POST` | `/api/search` · `/api/search/status` · `/api/search/reindex` · `/api/test-embedding` · `/api/test-rerank` | 混合语义检索、索引状态查询、强制重建、Embedding 与 Reranker 连通测试 |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/profile` · `/api/profile/:id` · `/api/profile/extract` | 长期用户画像卡片增删改/置顶与近期会话批量提炼 |
| `GET` | `/api/memory/blocks/:id` · `/api/memory/details/search` · `/api/memory/details/:id` · `/api/memory/sessions/:id/blocks` | 只读记忆核验逃生口：按 `blockId`/`detailId` 无损分页或 `match` 100% 全文核验、`detail_fts` 冷箱反查与会话 Block 目录 |
| `GET` | `/api/export` | 全量导出会话树与工作台数据 |
| `POST` | `/api/import` | 事务导入全量备份（上限 30 MB，含树完整性校验与孤儿工作台过滤） |
| `POST` | `/api/chat` | SSE 流式对话（支持 `parentId` / `regenFrom` / `files[]` / `deep`） |
| `GET` | `/api/surfaces/:id` | 查询指定工作台最新快照与当前运行状态 |
| `POST` | `/api/surfaces/:id/actions` | 提交工作台动作（`{eventId, baseRevision, action, sourceComponentId, context, drafts}`） |
| `GET` | `/api/health` | 健康检查与版本三元组（`node`、`version`、`commit`、`builtAt`） |

<details>
<summary><b>展开查看 SSE 事件与 DeepSeek 上游契约细节</b></summary>

#### 1. SSE 事件协议
- **对话通道**（`/api/chat`）：
  `session` · `user` · `reasoning` · `content` · `tool_start` · `tool_result` · `step_done` · `annotations` · `notice` · `done` · `error` · `end`（交付或变更工作台时携带 `surfaceId` / `surface`）· `title`
- **工作台动作**（`/api/surfaces/:id/actions`）：
  `action`（已受理）· `reasoning` · `content` · `tool_start` · `tool_result` · `notice` · `error` · `action_end`（含 `state`、`surface` 与 `changedPaths`）

#### 2. DeepSeek 上游约束（由 `lib/deepseek.ts`、`lib/sessions.ts` 与 `lib/http-files.ts` 保证）
1. 官方联网/阅读工具与原生看图仅支持 `deepseek-flash`；请求 `deepseek-v4-pro` 时必须省略 `tools`。
2. 声明官方 `tools` 时不可同时传递 `web_search_options`、非 `text` 的 `response_format` 或 `logprobs`。
3. 多轮工具对话必须原样回传上一轮 `server_tool_calls`（含 `kind` 与 `signature`）及 `annotations`。
4. `POST /files` 的 `multipart/form-data` 中 `purpose` 字段必须位于 `file` 之前。

</details>

---

## 开发与门禁

项目全部核心代码为 TypeScript（`server.ts`、`lib/*.ts`、`public/*.ts`），请只修改 `.ts` 源文件，切勿手动修改编译产物。

| 命令 | 说明 |
|---|---|
| `npm run build` | 先执行 `npm run build:memory` 编译 `packages/memory-manage` 子模块，再编译全仓 TypeScript 为运行时 JS |
| `npm run dev` | 监听文件改动并增量编译 |
| `npm run typecheck` | 纯类型检查（零错误门禁） |
| `npm run check` | 依次执行 CSS 体检、文档引用体检（`scripts/check-roadmap.mjs`）与严格度棘轮（`scripts/check-strict.mjs`） |
| `npm run gate` | `check` + `typecheck` + `build` 完整发布前门禁 |
| `npm test` | 通过 `scripts/run-tests.mjs` 并发运行全套测试，**强制校验 `skipped=0`** |
| `npm run selfcheck` | 只读检查当前部署环境与端口状态 |
| `npm run deploy` | 通过 `scripts/deploy.mjs` 一键门禁、注入版本元信息、备份并部署到生产容器（支持 `--dry-run` / `--with-apk`，失败自动回滚） |
| `npm run eval:genui` / `npm run eval:memory` | 运行 Generative UI v2 与混合检索/工作记忆自动化基准评测 |

### 回归测试与 Mock 联调

```bash
# 运行完整测试套件（需通过 PLAYWRIGHT_MODULE 指定本地 playwright 路径以覆盖浏览器 E2E）
PLAYWRIGHT_MODULE=/path/to/node_modules/playwright npm test

# 验证 Node 20 文件引擎兜底路径
ORM_ENGINE=file node --test tests/image-multiturn.test.mjs tests/sync-fixes.test.mjs
```

无 API Key 时可启动内置 Mock 服务验证工具卡片、引用角标、文件上传与流式异常状态机：

```bash
node tests/mock-deepseek.mjs     # 终端 A（支持 MOCK_MODE=tools|text|slow|error）
node server.js                   # 终端 B（设置中将 API 地址指向 http://127.0.0.1:3999）
```

GitHub Actions（[.github/workflows/ci.yml](.github/workflows/ci.yml)）在每次 Push / PR 上运行三组矩阵校验：`Node 20 · file`、`Node 22 · file`、`Node 22 · sqlite`。

<details>
<summary><b>展开查看仓库目录结构</b></summary>

```text
server.ts                     HTTP 服务入口、Token 初始化、启动期工作台对账与优雅落盘
lib/
  build-info.ts               版本三元组读取（package.json / git commit / 构建时间戳）
  config.ts                   .env 与 data/config.json 配置管理
  deepseek.ts                 DeepSeek 官方流式客户端与参数约束实现
  hermes.ts                   Hermes Agent 深度任务桥接客户端
  sessions.ts                 会话树、分支导航、图文消息编译与深度回退播种
  session-lock.ts             快速通道会话级并发锁与泄漏兜底
  gui-agent.ts                Generative UI v2 流式 GUI Synthesizer 子代理
  surface-compiler.ts         NDJSON 增量编译状态机与流式围栏分流
  surfaces.ts / workbench.ts  工作台状态机、排队调度、重启恢复与 SSE 推送
  surface-hints.ts            html-form 与 surface 协议系统提示词与安全开关
  memory-bridge.ts            Workbot ↔ packages/memory-manage 宿主桥接层
  block-store.ts / memory.ts / memory-compactor.ts / struct-extractor.ts
  tokenizer.ts / embeddings.ts / reranker.ts / vector-slab.ts
  search-index.ts / search.ts / recall.ts / memory-tools.ts
  token-budget.ts / usage.ts  1M 上下文水位计与全通道 Token 用量账本
  http-routes.ts              总路由、Bearer 鉴权、X-Request-Id 与统一异常处理
  http-chat.ts                双通道对话流式处理与失效 file_id 重试兜底
  http-files.ts               /api/files 上传转发代理
  http-sessions.ts            会话 CRUD、搜索、分支切换、深度回退、导出与导入
  http-surfaces.ts            工作台快照查询与动作执行接口
  http-search.ts / http-usage.ts 混合检索、画像、/api/memory/* 逃生口与用量接口
  http-util.ts                请求体解析与带 mtime 缓存指纹的静态资源服务
  errors.ts / types.ts        错误提取工具与前后端 SSE/领域联合类型契约
  orm/                        单进程多表 ORM（SQLite / JSON 文件双引擎与 Migration v1–v6）
packages/
  memory-manage/              独立零依赖四层记忆引擎子模块（mvp-3）与 LME-V2 评测套件
plugins/
  workbot-memory/             Hermes 深度主模型只读记忆核验逃生插件（Python）
public/
  index.html / style.css / Temml-Local.css / temml.js
  app.ts                      应用初始化、设置管理、搜索、分支与会话切换
  composer.ts                 输入区控制、模型/模式切换、文件与图片上传、流消费
  chat-ui.ts / references.ts  消息渲染、引用交互绑定与去噪参考来源栏
  markdown.ts                 Markdown/Temml 渲染与精确码点前置引用哨兵注入
  panel.ts                    深度任务 / 工作台侧边抽屉与键盘/焦点适配
  surface-contract.ts         工作台组件白名单、补丁、三方合并与动作校验（前后端共享）
  surface-drafts.ts / surface-renderer.ts / surfaces-client.ts
  artifact-contract.ts / artifact-form.ts
  session-watch.ts / backup.ts / native.ts / notify.ts
  http.ts / store.ts / shell.ts / layout.ts / errors.ts
android-app/                  Android WebView 原生壳工程
  app/src/main/assets/www/migrate.html      旧版离线记录一次性迁移与跳转入口
  app/src/main/java/com/arena/deepseekchat/ MainActivity / NativeBridge / FileUtils
docs/                         README.md（导航）· architecture/ · features/ · archive/
scripts/                      selfcheck、质量门禁、安卓自动化验证与 Windows 启动脚本
tests/                        单元测试、HTTP 契约测试、Mock 服务与 Playwright E2E 回归
```

</details>

---

## 移动端与桌面端

### Android WebView 壳（`android-app/`）

Android 端采用**统一托管前端**架构：安装后首次进入先经 `android-app/app/src/main/assets/www/migrate.html` 检查并迁移历史本地记录，随后无缝跳转至服务端托管的统一界面，保障手机端与桌面端的会话、深度任务与工作台实时同步。

- **原生桥接能力（`AndroidBridge`）**：原生相机拍照直传（`takePhoto`）、大文件分块读取（`readChunk`）、外链安全拉起系统浏览器、深浅主题状态栏联动、原生触觉反馈（`haptic`），以及向页面暴露壳版本号以便排查对账。
- **移动交互与稳定性**：原生鹈鹕开屏动画、中部防误触侧滑抽屉手势、`OnBackPressedDispatcher` 逐层关闭浮层与「再按一次返回退出」防误触、安全区与键盘避让、`onReceivedError` 弱网退避重试。
- **构建与分发**：
  ```bash
  cd android-app && gradle assembleDebug
  # 输出路径：android-app/app/build/outputs/apk/debug/app-debug.apk
  ```
  将生成包同步至 `public/app-debug.apk` 即可更新服务端直接下载入口；Debug 包默认开启 `WebView` 远程调试（`chrome://inspect`）。

### Windows 桌面启动器（`scripts/`）

针对桌面本地使用场景，提供零黑窗一键启动器：`scripts/launch.vbs` 通过系统签名 `wscript.exe` 调用 `scripts/start-web.ps1`，在 `localhost:3000` 未就绪时静默拉起服务并打开浏览器；可通过 `scripts/make-shortcut.ps1` 与 `scripts/make-icon.ps1` 重新生成桌面快捷方式与图标。

---

## 计费说明

- **官方联网工具**：`deepseek_web_search` 与 `deepseek_read_url` 由官方服务端按次计费（2026-11 公开参考价约 5 元 / 1000 次，具体以 DeepSeek 官方文档为准）；可在设置中关闭对应开关停用工具。
- **文件与图片上传**：JPEG/PNG/GIF/WebP 图片、纯文本、表格与电子书走 `purpose=user_data`，**免收 OCR 识别费**（按正常对话上下文 token 计费）；PDF 与 Office 文档走 `rich_layout_recognition`。

---

## 相关文档

完整分类索引见 [docs/README.md](docs/README.md)：

| 分类 | 文档 | 内容说明 |
|---|---|---|
| **总览与规划** | [ROADMAP.md](ROADMAP.md) | 活产品路线图：已上线里程碑总表与下一阶段演进方向 |
| **架构与安全** | [docs/architecture/ARCH-NOTES.md](docs/architecture/ARCH-NOTES.md) | L2-3（引用偏移漂移）与 L2-4（多轮图片原生视觉）的实测结论与实现 |
| **架构与安全** | [docs/architecture/WORKBENCH-SANDBOX.md](docs/architecture/WORKBENCH-SANDBOX.md) | 工作台脚本岛安全边界评估与收口（A/B/C 已落地，D 长期） |
| **架构与安全** | [docs/architecture/SESSION-CONCURRENCY.md](docs/architecture/SESSION-CONCURRENCY.md) | 快速通道会话级并发互斥锁的取舍与多实例扩展说明 |
| **核心特性** | [docs/features/GENUI-V2.md](docs/features/GENUI-V2.md) | Generative UI v2 双 Agent 编译架构、流式构建轨迹与 Mini UI-Tau 基准 |
| **核心特性** | [docs/features/MEMORY-RAG.md](docs/features/MEMORY-RAG.md) | 长期记忆与 Token 治理：ORM v6、Retrieval v1→v4、`/api/memory/*` 逃生口与 Hermes 插件 |
| **独立记忆引擎** | [packages/memory-manage/README.md](packages/memory-manage/README.md) · [EXPERIMENTS.md](packages/memory-manage/docs/EXPERIMENTS.md) | 零依赖四层记忆引擎子模块（`mvp-3`）架构规范与全量公榜实验账本 |
| **客户端 / CI** | [android-app/README.md](android-app/README.md) · [.github/workflows/README.md](.github/workflows/README.md) | Android WebView 壳桥接契约与构建指南 · GitHub Actions CI 说明 |
