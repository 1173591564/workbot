# 两条架构级问题的实证结论与落地设计（L2-3 / L2-4 已落地）

> 2026-12-05 实测 DeepSeek 官方 API + 源码全链路审计后，原草案的两条核心假设均被实证纠正，
> 并直接按以下更彻底、零历史迁移的方案落地。

---

## L2-3 `annotations` 偏移漂移 —— 已落地

### 源码与实测纠偏

1. **老会话数据库从未错位**：`lib/http-chat.ts` 服务端一直存模型原始 `content` 与原始 `annotations`，
   没有执行客户端的 `roundBreak`。实测 `api.deepseek.com` 返回的 `url_citation.start_index / end_index`
   对原始 `content` 的 Unicode 码点精确匹配（老数据零迁移）。
2. **四个真实 bug**：
   - **流式期左偏 2 字**：联网搜索首轮 `tool_start` 发生在 `content === ''` 时，原 `public/composer.ts`
     在首块正文到达前给本地 `content` 头部拼上 `\n\n`（+2 码点），导致流结束瞬间角标整体左偏 2 字，
     直到 `refreshSession()` 拉回服务端原文才恢复。
   - **同落点倒序**：多条引用共享同一 `end_index` 时，原 `parent.insertBefore(sup, node.nextSibling)` 循环
     导致角标倒排成 `[3][2][1]`。
   - **DOM 渲染后双指针脆弱**：Markdown 销毁标记字符、长 URL（>400 字符）撞破 `guard < 400`、
     Temml 数学符号（`\alpha` → `α`）压低匹配率（`< 0.85` 触发整段放弃角标），以及链接/表格分隔行字符误撞。
   - **参考摘要首部杂字符**：相邻引用 `start_index` 常紧接上一句句号，`stripMarkdownNoise` 摘要开头带出 `。- `。

### 最终实现

1. **原文零改写**（`public/composer.ts`）：快速模式不再触发 `roundBreak` 正文拼换行（仅深度模式保留分段），
   使流式正文、落库正文、多轮回传正文 100% 字节一致。
2. **前置码点注入**（`public/markdown.ts` `renderMarkdownWithCitations` + `public/chat-ui.ts`）：
   - 在 `Array.from(raw)` 精确码点 `end_index` 处先分组按序注入零冲突私用区哨兵（避开围栏代码，
     落在公式/行内代码/链接 URL/图片/裸 URL 内时贴齐到闭合符后，落在换行/表格 `|` 后向左贴齐）；
   - 正常跑完 `renderMarkdown` 再把哨兵替换为正序 `[1][2][3]` `<sup class="cite">` 并绑定点击与键盘焦点事件；
   - `public/references.ts` 的 `stripMarkdownNoise` 顺带剥离摘要首部多余标点/列表符。

---

## L2-4 图片多轮失忆 —— 已落地

### DeepSeek 官方 API 实测结论

1. `POST /files` 使用 `purpose=user_data` **原生支持图片**（JPEG / PNG / GIF / WebP，最大 64 MiB，不收 OCR 费），
   不传 `expires_after` 时永久保留。
2. Chat Completions 传入 `{ type: 'file', file_id }`（即与文档完全一致的结构），`deepseek-flash` 原生读取视觉 token；
   实测 2 轮对话（仅第一轮传 `file_id`，第二轮纯文字追问、全程零 base64）可稳定答出首轮图片内容。
3. 此前失忆的真正原因是上传端把图片错设为 `purpose=text_recognition`（OCR 幻觉，无视觉 token），
   迫使 `userContent` 在第二轮跳过 `file_id`。
4. 边界行为实测：`deepseek-v4-pro` 接收图片 `file_id` 不报错但回复无法看图；
   `file_id` 被删除/过期/跨账号时上游固定返回 HTTP 400 `.messages: the following file_ids do not exist...`。

### 最终实现

1. **原生 `user_data` 上传**（`public/composer.ts` + `public/store.ts`）：
   - JPEG/PNG/GIF/WebP 直接用 `purpose=user_data` 上传（64 MiB 上限），不再在请求体里重复塞 base64；
   - BMP/TIFF 先在客户端转成 JPEG 再按 `user_data` 上传（仅转码失败时保留原 `text_recognition` + base64 兜底）；
   - 选择 `deepseek-v4-pro` 附带图片时提示切到 `deepseek-flash`。
2. **跨轮与重生成全打通**（`lib/sessions.ts` + `lib/http-chat.ts` + `public/chat-ui.ts`）：
   - `userContent` 对 `purpose === 'user_data'` 的图片与所有普通文档统一发 `{ type: 'file', file_id }`，
     消除「重新生成第一轮丢图」「多轮追问失忆」「未知非图片 `text_recognition` 文档误判为图片」三个 bug；
   - 对历史遗留 `text_recognition` / `imageDropped` 旧图片保留占位文案与芯片「仅当轮可见」提示；
     `user_data` 图片刷新后稳定显示「图片」。
3. **失效 `file_id` 自动降级重试**（`lib/http-chat.ts` `extractMissingFileIds` / `stripMissingFileIds`）：
   - 捕获上游 400 `file_ids do not exist`（过期或换 Key），发射提示 `notice` 并把失效分片降级为文字占位后自动重试一次，保证老会话不卡死。
