# 产品路线图（基于当前仓库实况）

仓库：`1173591564/workbot` · 分支 `dev/generative-ui-workbench` · 基线 `2a62d57`，其上 **24 个提交**（工作区干净）
体量：`lib/` + `public/` + `tests/` 约 14k 行 TS/mjs；全量测试全绿、**0 跳过**；零运行时依赖（`node:sqlite` 自带）

> **最后核对：2026-12-02 · `ced1e60` 那次门禁 108/108**
> （条数只跟提交号绑在一起写——「现在有多少条」这种话写进文档第二天就过期，
> 想知道当下的数字直接看门禁输出。）
> 提交号与文件引用由 `scripts/check-roadmap.mjs` 校验（在 `npm run check` 里跑）——
> 文档里写一个不存在的提交号会直接红灯，别再出现「让人去查一个不存在的改动」。

> 这份路线图只写**我读过代码、能指出具体文件和缺口**的条目，不写「以后可以加 AI 功能」这种空话。
> 每项给了「为什么现在」「怎么算做完」。

---

## 0. 现状一句话

核心链路（快速/深度双通道、SSE、会话树、工作台 Generative UI、多端对账）已经能跑、有测试兜底。

「改不动、发不稳」这一层**已经解决**：改动全部落成提交、CI 三条矩阵在跑（node 20/file、22/file、22/sqlite）、
三方版本标识上线、审计 12 条 + 安卓适配 + L3 两项 + 沙箱 A/B 都已落地（全量测试全绿、`skipped=0`）。

现在真正剩的是两类：
1. **长期安全增强**（L2-1 沙箱 D：激活票据 / 独立 origin，可选，长期）；
2. **长期还债**：`strict` 全量收口（`scripts/check-strict.mjs` 是闸门：
   `noImplicitAny` 已从 788 收到 **0**、`useUnknownInCatchVariables` 也是 0——
   现在两项都是「只防回退」，新代码再漏一个隐式 any 门禁就红）。
   部署自检：`scripts/selfcheck.mjs`；错误可诊断：每个响应带 `X-Request-Id`。
   （L2-2 快速通道互斥、L2-3 `annotations` 偏移漂移、L2-4 图片多轮失忆均已落地，见 `docs/ARCH-NOTES.md`。）

---

## 1. 立刻要做（阻塞后面的所有事）—— **已完成**

> 2026-12：1.1 / 1.2 / 1.3 三项已落地并各自通过门禁，见下表的「状态」。
> 提交历史（基线 `2a62d57` 之后，顺序即时间）：
> `5535081` 审计 12 条（57/57）→ `21766bb` 安卓适配（59/59）→ `1a66afe` 工程基建（60/60）→
> `16c6afe` 沙箱特征测试 + 设计草案（61/61）→ `26b01b0` 路线图状态 → `daa6943` 沙箱方案 A（65/65）→
> `6e0b9c1` 会话搜索（68/68）→ `23f2a97` 数据备份 UI（71/71）→ `c6b1c48` 沙箱方案 B（76/76）→
> 之后：文档体检脚本 + 路线图现状对齐（78/78）。
> 每个提交都在独立 worktree 里单独跑过门禁，`skipped=0`、tsc 与构建干净。

### 1.1 把这两轮的活落成提交（0.5h）

现在 `git status` 有 **28 个改动 + 3 个新文件**（本轮 16 条审计修复 + 安卓适配）。
这是目前最大的工程风险：一旦要回退或二分定位，这一坨是黑盒。

建议拆 3 个提交，每个都能独立通过门禁：

| 提交 | 内容 | 状态 |
| --- | --- | --- |
| ① `5535081` | `#5–#16` 审计修复 + markdown/contract/rewind/busy 回归 | ✅ 57/57 |
| ② `21766bb` | 安卓适配（`public/native.ts`、`panel.ts` 首帧隐藏、`style.css`、`migrate.html`、README） | ✅ 59/59 |
| ③ `1a66afe` | 工程基建（CI、严格测试入口、CSS 体检、三方版本标识、巡检脚本入库） | ✅ 60/60 |
| ④ `16c6afe` | 沙箱边界特征测试 + 设计草案 | ✅ 61/61 |

### 1.2 建 CI（2h，一次投入长期收益）—— ✅ 已落地 `.github/workflows/ci.yml`

现在所有门禁都是我在本地手跑的，任何人（包括我）忘了跑就是绿灯假象。最小可用：

```
tsc --noEmit  →  npm run build  →  node --test tests/（装 chromium，断言 skipped=0）
```

关键点：**必须断言 `skipped=0`**。测试在缺 Playwright 时会静默跳过，我之前就踩过「10 skipped 的假绿」。

### 1.3 三方版本标识（3h）—— ✅ 已落地（`lib/build-info.ts` + `/api/health` + 设置页两行版本）

目前前端不知道服务端是哪个版本，壳不知道前端是哪个版本：

- `/api/health` 只有 `{ok, hasKey, webSearch, node}` → 加 `version`（`package.json`）、`commit`（`git rev-parse --short`，构建期注入）、`builtAt`；
- 前端 `public/index.html` 拿到后写进设置页 + `X-Client-Version` 请求头；
- 安卓壳已有 `getVersionName()`（上一轮我顺手显示的），与上面并列展示。

做完的好处：用户报「点不动」时能一句话问清「壳/前端/服务端各是哪版」，也能**在部署后自检**
（`curl /api/health` 一眼看出线上是不是刚发的那版）。这条直接消掉我上一轮写进 README 的「壳没有版本协商」限制。

---

## 2. 四条线（按「风险 × 用户价值 ÷ 工作量」排）

### L1 可靠性与发布（收益最快，建议先做）

| 项 | 为什么现在 | 做完的样子 | 量级 |
| --- | --- | --- | --- |
| 部署自检脚本 | 出问题的第一反应是「重启试试」，但真正常见的原因是环境（令牌、端口、data 目录权限、Node 版本） | **已完成**：`scripts/selfcheck.mjs`（`npm run selfcheck`）只读地查运行时/配置/端口三态/鉴权/局域网地址，`--json` 给 CI | 2h |
| `strict` 渐进开启 | `tsconfig` 是 `strict: false` + `checkJs: true`，`any` 满街跑 | **部分完成**：5 个零成本严格项已开；`useUnknownInCatchVariables` 收到 0（`lib/errors.ts` / `public/errors.ts`）；`noImplicitAny` 装上**下行棘轮**（`scripts/check-strict.mjs` + `strict-baseline.json`，只许变少），**已从 788 收到 0** | 1–2 天（持续） |
| 安卓 APK 构建验证 | 上一轮我只能静态审阅 Java（沙箱没 SDK） | 本地/CI 跑 `gradle assembleDebug`，把 APK 装到真机过一遍验收清单 | 半天（**只能在有 SDK 的机器上做**） |
| 错误可诊断 | 用户只会说「它报错了」，日志里没有关联字段 | **已完成**：每个响应带 `X-Request-Id`，界面显示「（编号 a1b2c3）」，日志一行 `[req a1b2c3] POST /api/chat → 400 原因`；已知错误不带栈、未知错误带栈 | 1 天 |

### L2 架构收口（你之前说「只讨论」，但已经有方向可拍）

依据 `REVIEW.md` 与两轮审计，四条都还成立，按危害排序：

1. **脚本岛安全边界（最严重）** —— 设计文档 `docs/WORKBENCH-SANDBOX.md` 已成文，
   **A（脚本动作改确认条）已落地**：岛自触发的动作不再直连 Hermes，用户按「允许执行」才转发；
   顺带发现 `auto` 模式下「自触发 → 新快照 → 重建岛 → 再自触发」是自激循环，确认条把它一并掐掉。
   边界现状已用 `tests/island-sandbox.test.mjs` 钉住（外泄通道 0 请求、越权访问被拒）。
   **B（`reads` 最小下发）也已落地**：岛只拿到 `reads ∪ edits` 声明过的路径，没声明就只读 `edits`；
   读了没声明的键会在岛头部说出来，`WORKBENCH_SCRIPT_READS=legacy` 可一键退回。→ 0.5 天（实际）
   **仍待做**：D（激活票据 / 独立 origin，可选，长期）。
2. **快速通道会话级互斥 —— 已完成**。`lib/session-lock.ts` 按会话持锁，第二轮 409；
   前端把 409 当「没发出去」：不留幽灵提问、草稿回到输入框、toast 说清是谁在用。
   不同会话互不影响，客户端断开即放锁，15 分钟泄漏兜底。设计取舍写在 `docs/SESSION-CONCURRENCY.md`
   （为什么不用乐观并发、为什么不做自动排队、多实例部署时要改哪里）。
   测试：`tests/session-lock.test.mjs`（服务端契约）、`tests/chat-busy.test.mjs`（界面收场）。
3. **`annotations` 偏移漂移 —— 已完成**。快速模式取消 `roundBreak` 正文改写；
   `public/markdown.ts` 改为前置按精确码点注入私用区哨兵再跑 Markdown 渲染，同落点按序输出 `[1][2][3]`，
   免疫长 URL/Temml 公式/重复短语失配；`tests/annotations.test.mjs` 与 `tests/panel-browser.test.mjs` 回归钉住。
4. **图片多轮失忆 —— 已完成**。实测官方 `/files` `purpose=user_data` 原生支持 JPEG/PNG/GIF/WebP
   通过 `{ type: 'file', file_id }` 跨轮视觉读取（无 OCR 费且无需存 base64）。上传端改用 `user_data`、
   `userContent` 多轮与重新生成直传 `file_id`、失效 `file_id` 400 自动降级重试，并区分旧版「仅当轮可见」芯片提示；
   `tests/image-multiturn.test.mjs` 与 `tests/panel-browser.test.mjs` 回归钉住。

### L3 产品补全（用户能直接感知）

| 项 | 依据 | 量级 | 状态 |
| --- | --- | --- | --- |
| **数据备份 UI（导出/导入）** | 服务端 `GET /api/export`、`POST /api/import` 早就有了，安卓端迁移也在用，**但 Web 界面完全没有入口** | 1 天 | **已完成**（`23f2a97`）|
| **会话搜索** | 旧安卓版有（按标题 + 提问内容过滤），新版 Web 只有联网搜索开关 | 半天 | **已完成**（`6e0b9c1`：标题 + 当前分支正文，带 snippet）|
| **移动端拍照直传** | 壳里 `takePhoto`/分块读还在，前端用的是服务器上传，缺 `<input capture>` 入口 | 1 天 | **已完成**：`+` 菜单 → 原生相机（壳内）/`<input capture>`（浏览器）；顺手补上页面侧从没实现过的 `window.__nativeResolve` |
| **工作台移动体验** | 内联卡片在小屏上被裁一半、嵌套滚动容易「滑不动」；面板占满全屏后回到聊天的入口只有一个 `<` | 1–2 天 | **已完成**（`3cc2d09`）：面板底边跟着键盘抬、焦点字段滚进可见区、出口按钮 40px 带语义、`overscroll-behavior: contain`；顺带修掉「点收起又自己弹开」 |
| **多设备在线提示** | 已有 `visibilitychange` 对账与轮询，但「另一台设备刚更新了」没有任何提示，用户只看到内容自己变了 | 1 天 | **已完成**：`public/session-watch.ts` 空闲时用会话列表当哨兵，出现「另一台设备发来了 N 条新提问 · 查看 / ×」，默认不自动重画 |

### L4 打磨

- ~~横屏布局~~ **已做**：断点从「只看宽度」改成「宽度不够 **或** 屏幕很矮」，
  CSS 与 JS 共用同一个查询串（`public/layout.ts` 的 `NARROW_QUERY`），
  844×390 下侧栏是浮层、输入区仍在视野内、竖向间距压掉一档。
- ~~首屏骨架~~ **已做**：`#messages` 里先放三行占位，主程序画出内容时自然替换（`public/index.html`）。
- ~~无障碍~~ **部分做完**：状态行 `role=status aria-live=polite`、流式期间 `#messages aria-busy`、
  全局 `:focus-visible` 轮廓（`public/style.css`）、次要文字对比度按 WCAG 4.5 验过。
- ~~动态 options 重建时的焦点~~ **已做**：动作执行期间控件和脚本岛一起只读（`disabled`
  会把正在聚焦的元素踢给 `body`），所以要补的不是「重建时」而是「锁解除之后」——
  `public/surface-renderer.ts` 按 `surfaceId` 记账最后落点，动作收尾那次会话刷新会把整块
  工作台重挂（新节点、新视图），照样还原；选项组整组重建过就按 `value` 认人。
  回归：`tests/surface-browser.test.mjs`（字段与按钮两条路径）。
- ~~深度任务面板的读屏路径~~ **已做**：面板「关→开」时焦点落到当前标签，`Esc`/收起之后
  回到把面板顶开的那个角标或入口卡（`public/panel.ts`）；角标补了 `tabindex`/`role=button`/
  Enter·空格激活。回归：`tests/panel-browser.test.mjs`。

---

## 3. 我建议的顺序

```
①落盘提交 + ②CI + ③版本标识        ← 本周内，一天搞定，之后每次改动都受益
        ↓
L3 数据备份 UI + 会话搜索            ← 用户能立刻感知，风险低【已完成】
        ↓
L2-1 脚本岛边界（A + B 已完成）      ← 唯一「出事就不是 bug 而是事故」的一条【A/B 已落地】
        ↓
L2-2 快速通道互斥 → L2-3 偏移漂移    ← 数据正确性
        ↓
L1 strict 收口 / L4 打磨             ← 长期还债
```

理由：**先让「改得动、发得稳」，再补产品，最后收架构**。架构那四条都要动核心链路，
在没有 CI 和版本标识的前提下动，出问题的定位成本会翻倍。

---

## 4. 已经拍板的（记录，别再翻回去问）

| 当初的问题 | 结论 | 结果 |
| --- | --- | --- |
| 提交策略：拆不拆？ | 拆成 3 个本地提交，不推远端 | ✅ `5535081` / `21766bb` / `1a66afe` |
| 架构 L2-1：先文档还是先写码？ | 先设计文档，拍板后再动代码 | ✅ `docs/WORKBENCH-SANDBOX.md`，随后 A、B 都落地 |
| 产品优先级：先做哪两个？ | 数据备份 + 会话搜索 | ✅ `23f2a97` / `6e0b9c1` |

| L2-2：先设计还是先写码？ | 先短设计（`docs/SESSION-CONCURRENCY.md`），再落地 | ✅ 锁 + 前端收场 + 两份测试 |
| L2-3 / L2-4：先实测再落地 | 实测 API + 审计纠偏后按根治方案落地 | ✅ 已全部落地（`docs/ARCH-NOTES.md`） |

L2 核心四项（除可选长期项沙箱 D）、L3 三项与 L4 主要条目均已落地。
