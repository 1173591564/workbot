# 工作台脚本岛：安全边界设计与收口方案

状态：**A、B、C 均已落地（2026-12），D 为可选长期项** · 适用代码：`public/surface-renderer.ts`（`createScriptIsland` / `SCRIPT_SHELL`）、
`public/surfaces-client.ts`、`lib/http-surfaces.ts`、`public/surface-contract.ts`
相关测试：`tests/surface-script.test.mjs`、`tests/surface-reads.test.mjs`、`tests/island-sandbox.test.mjs`
延伸阅读：80%+ 日常筛选/联动已由 [GENUI-V2.md](../features/GENUI-V2.md) 的零脚本 Reactive DAG 承担，进一步降低脚本岛攻击面。

---

## 0. 一句话结论

**数据外泄防线（sandbox flags + CSP，实测六条外泄通道 0 请求）、动作用户确认（方案 A）与按声明最小数据下发（方案 B）均已落地并默认开启，且由 `tests/island-sandbox.test.mjs` / `tests/surface-script.test.mjs` / `tests/surface-reads.test.mjs` 回归锁定。**
目前仅剩方案 D（服务端一次性激活票据 / 独立 origin 部署）作为针对页面级 XSS 的长期可选项。

| 声称的防线 | 实际状态 | 依据 |
| --- | --- | --- |
| `sandbox="allow-scripts"` 隔离 | ✅ 真的在挡（不透明源：读不到宿主 DOM / cookie / localStorage，改不了 top） | 本文件 §3 实测表 |
| CSP `connect-src/form-action/img-src/default-src 'none'` | ✅ 真的在挡（fetch / XHR / 图片信标 / 表单 / WebSocket / `window.open` 全部 0 请求落地） | 同上 |
| CSP `navigate-to 'none'` | ⚠️ **无任何浏览器实现**（规范已废弃），只是写在头里当注释 | Chromium 实测：不影响结果 |
| `new Function` 参数影子列表（把 parent/top/open/fetch 换成假货） | ❌ **可被绕过**：`[].constructor.constructor('return this')()` 直接拿到真实全局 | 同上（`realGlobal === true`） |
| 动作必须是用户按的 | ✅ **已补**（方案 A）：脚本发起的动作降级为确认条，用户按「允许执行」才转发 | §4-A（已落地） |
| 岛只拿自己该看的数据 | ✅ **已补**（方案 B）：`sendState` 只下发 `reads ∪ edits` 路径切片，未声明默认等于 `edits` | §3-G2 / §4-B（已落地） |

结论：把「影子列表」当防线是误解——它只是抬高门槛。真正在保护用户的是 sandbox 与 CSP，
所以**任何对未来 flags/CSP 的放宽都等于直接拆防线**，必须用测试钉住（已加 `tests/island-sandbox.test.mjs`）。

---

## 1. 现状：组件与数据流

```
Hermes/模型 产出 ```surface JSON
        │
        ▼
surface-contract.ts 校验（组件白名单、路径、值形状、LIMITS）
        │
        ▼
createSurfaceView ──► createScriptIsland(c, ctx)
                         │  srcdoc = SCRIPT_SHELL（CSP + 设计令牌 + 桥）
                         │  iframe sandbox="allow-scripts"   ← 不透明源
                         ▼
                    岛内：wb.onState / setDraft / fireAction / resize
                         │  postMessage({source:'wb-guest', ...})
                         ▼
宿主 handler（public/surface-renderer.ts）校验：
   · e.source === frame.contentWindow
   · draft: path ∈ c.edits，值形状 + 体积
   · action: name ∈ c.actions（hasOwnProperty，防原型链冒充），status==='active'
   · resize: 120–900px
                         │
                         ▼
             ctx.onDraft / ctx.onAction → surfaces-client.ts
                         │  POST /api/surfaces/:id/actions
                         │  { eventId, baseRevision, action, sourceComponentId, context, drafts }
                         ▼
lib/http-surfaces.ts：eventId 幂等 → 归档判断 → validateActionRequest
   （动作必须由 Button 或 Script 声明；baseRevision；drafts 过期 409）
                         ▼
runSurfaceAction → Hermes（agent 真的开始跑，花钱、真的动服务器）
```

关键事实：**服务端不知道这次动作是人按的还是脚本自己发的**。
请求里没有「谁授权」的字段，也没有激活票据——只要拿到 auth token 就能发（token 就在页面里）。

---

## 2. 威胁模型

| 攻击者 | 能力 | 现状能做什么 |
| --- | --- | --- |
| **A. 恶意/被污染的模型输出**（最现实：一次搜索抓回来的网页里藏了 prompt injection，模型照着写了个岛） | 写任意岛代码；能调 `wb.*`；能读 `state.data` | 读**整个工作台的数据**（不只是它声明 edits 的路径）；**自己触发动作**，让 agent 去执行（消耗额度、产生副作用）；把任意文本塞进 `payload` 送给 agent（二次注入） |
| **B. 第三方页面**（工作台里嵌的外链、用户从别处复制的 HTML） | 同上（只要它进了 `surface` 契约） | 同上 |
| **C. 能执行脚本的页面级攻击**（XSS / 安卓 WebView 桥被劫持 / 恶意扩展） | 直接拿宿主 `window`、`localStorage` 里的 auth token | 本来就能直接打 API；沙箱管不了这一层，**但激活票据能让「动作」这一步多一次人确认** |

明确不在威胁模型内：能读服务器磁盘/进程的攻击者；DeepSeek 官方 API 被攻破。

---

## 3. 缺口（按危害排序）

### G1（高）动作没有「用户授权」这一环 —— 混淆代理人（✅ 已修，方案 A）

**代码**：`SCRIPT_SHELL` 里的 `wb.fireAction(name, payload)` → 宿主 `handler` 的 `d.type === 'action'` 分支
直接 `ctx.onAction(...)` → `POST /api/surfaces/:id/actions`。全链路没有任何 `isTrusted`/手势/确认判断。

**后果**：模型写一个岛，里面 `wb.onState(() => wb.fireAction('research_top', {...}))`。
用户只是**打开**了工作台，agent 就开始跑；动作链还能递归（动作轮又产出新工作台）。
这类「花钱 + 有副作用 + 用户没按过任何东西」的组合，是这类产品最不该有的默认行为。

**这不是理论**：`tests/surface-script.test.mjs` 现有的用例里，岛能在 `onState` 里自由读写——
只差把 `setDraft` 换成 `fireAction`。

### G2（高）数据全量下发 —— 没有最小权限（✅ 已修，方案 B）

**代码**：`sendState()` 里 `data: ctx.getData()`，外加 `draftPaths: Object.keys(ctx.getDrafts())`。
`Script` 契约只有 `edits`（写路径），**没有读路径声明**。

**后果**：一个声明只改 `/weights/salary` 的岛，能读到整份 `data`（简历、手机号、财务数字……）。
我在探针里放的 `data: { secret: '用户简历里的手机号 13800000000' }` 岛侧可读。
同一页面上有多个工作台组件时，任意一个岛都能看到全部字段。

**已修（2026-12，方案 B）**：`Script` 新增 `reads?: string[]`，宿主只发 `slice(data, reads ∪ edits)`；
没声明 `reads` 时读路径 = `edits`（安全默认）。岛读了没声明的键会在岛头部报
「读取 xxx：未在 Script.reads 里声明」，模型下一轮自己补。`WORKBENCH_SCRIPT_READS=legacy` 可一键退回全量。

### G3（中）`navigate-to` 是空文，防线其实在 sandbox flags

CSP `navigate-to` 从来没有浏览器实现（规范已移除）。现在导航隔离靠的是
**没有 `allow-top-navigation` / `allow-popups` / `allow-forms`**。这没问题，
但代码里把它写进 CSP 会让人以为「导航已经被声明式挡住了」——真正挡住的是 flags，
所以 flags 必须当成不可动的清单（见 §4-C）。

### G4（中）参数影子列表可绕过，且被当成了防线

`runGuest()` 用 `new Function('wb','document','location','window',...,'fetch','Fn', ...)` 把
`parent/top/open/fetch/Function` 影子掉。实测 `[].constructor.constructor('return this')()` 即可拿到真实全局。
绕过之后能做的事仍然被 sandbox + CSP 限制（§0 实测表），所以**危害有限**；
风险在于「维护者以为沙箱内的隔离由影子列表保证」，据此放宽 flags 就出事。

### G5（中）`payload` 是给 agent 的自由文本（二次注入面）

服务端对 payload 只做「JSON 值 + 体积」校验（`validateActionRequest`），语义上一路进 Hermes。
脚本既能自触发（G1）、又能塞任意文本，等于**给了不可信代码一个向 agent 注入指令的通道**。

### G6（低）没有频率限制 / 二次 load 检测是启发式

`setDraft`/`resize` 可以在循环里调（每次都会写 localStorage、触发布局）。
二次 load 判自导航是启发式（`loads > 1`），够用但别当作强保证。

---

## 4. 收口方案与落地记录（A / B / C 已落地，D 可选）

### C（已完成，零风险）沙箱清单固化 + 特征测试

- `tests/island-sandbox.test.mjs`：用探针把六条外泄通道（fetch / XHR / img / form / WS / open）
  全部打一遍，断言**攻击者服务器 0 请求**；同时断言 `parent.document` / `localStorage` / `cookie` /
  `top.location` 被浏览器拒绝；并把「影子参数可绕过」也断言成已知事实（谁改了这里会立刻被提醒）。
- `SCRIPT_SHELL` 里给 flags 与 CSP 加一段**不可从简**的注释：列出每条 flag 挡的是什么。

### A（**已落地**，2026-12）脚本发起的动作一律「待确认」

不改线上协议、不动服务端状态机，把混淆代理人从根上掐掉：

1. **宿主侧**：`d.type === 'action'` 不再直接 `ctx.onAction`，改为把请求**挂起**：
   `pendingScriptActions.push({ action, payload, at })`，在冲突兜底条同一区域渲染一条确认条：

   ```
   ┌───────────────────────────────────────────────────────────┐
   │ 脚本想执行「深入调研第一名」                                │
   │ 携带参数：{"top":"A","reason":"…"(截断 120 字)}            │
   │                                    [ 允许执行 ]  [ 忽略 ]  │
   └───────────────────────────────────────────────────────────┘
   ```

2. **用户真按了**才走 `ctx.onAction`（此时 `eventId` 由宿主生成、`via: 'script-user'` 写入请求，仅供审计）。
   「忽略」把该 action 在这个 island 实例上**永久拉黑**（避免脚本无限重弹）。
3. **同一 island 的挂起队列上限 3 条**，超出的丢弃并显示「脚本请求过于频繁」。
4. Button 发起的动作**不变**（本来就是用户点击）。
5. 权限差异：`draft` 写入保留自动（它是"打字同等"的低风险操作，且已有路径白名单），
   但**新增速率上限**（例如 200ms 内最多 20 次，超出丢弃 + 提示）。

**为什么不直接上服务端票据**：这一步之后，任何动作都已经过用户手指，
服务端再加票据的边际收益很小（只对「页面本身被 XSS 控制」有用，那是 C 类攻击者）。
需要时再叠加。

**兼容性**：这是可见的行为变化（以前脚本点了就跑）。开关
`WORKBENCH_SCRIPT_ACTIONS=auto`（默认 `confirm`）恢复旧行为，经 `/api/config` 下发给前端。

**落地记录**（`public/surface-renderer.ts` / `lib/surface-hints.ts` / `lib/config.ts`）：

- `createScriptIsland` 的 `action` 分支不再直接 `ctx.onAction`，改为 `ctx.requestScriptAction`；
  视图侧 `queueScriptAction()` 决定排队还是直发（`scriptActionsMode()` 读 `state.config.scriptActions`）。
- 确认条 `.s-consent-bar`（与冲突兜底条同区域）：标题「脚本想执行「label」」+ payload 原文（截断 200 字，
  `white-space: pre-wrap` 便于看 JSON）+ 说明「脚本自己发起的动作不会直接执行」+「允许执行 / 忽略」。
  归档态按钮禁用。
- 队列上限 3（超出提示「脚本请求的动作太多」）；同一 `componentId:action` 在队列里只保留最新一条；
  点「忽略」的那个 `componentId:action` 进黑名单，本视图内不再弹。
- 顺带做了 §3-G6 的一半：`setDraft` 200ms 内超过 20 次即丢弃并提示「脚本写入过于频繁」。
- 提示词（`SURFACE_HINT_OPEN_SCRIPTS`）已同步：明确告诉模型脚本动作要用户确认，
  别写「打开就自动 fireAction」的界面，把动作绑在用户看得懂的控件上。

**测试**（`tests/surface-script.test.mjs`，4 条新增 + 2 条既有用例改造）：
自带触发不落地 / 确认条内容如实 / 允许后才到 Hermes / 忽略后不再弹 / `auto` 开关退回旧行为 /
刷草稿被限流；既有「动作往返」与「冲突死锁」两条用例改成先过确认条。

**顺带发现的第二件事**：`auto` 模式下「岛自触发动作 → 动作轮产出新快照 → 视图重建岛 → 岛再次自触发」
是一个**自激循环**（实测会把 Hermes 一路打下去、界面持续重排）。确认条恰好把它掐掉了；
这也是默认值不该是 `auto` 的理由。

### B（**已落地 2026-12**）按声明最小下发

1. `Script` 组件加 `reads?: string[]`（与 `edits` 同级、同语法）。
2. 宿主 `sendState` 只发 `slice(data, reads ∪ edits)`，`draftPaths` 同理过滤。
3. `surface-contract.ts` 校验：`reads` 每条都是合法路径；**声明了 `edits` 却没声明 `reads` 时，读路径默认等于 `edits`**（安全默认）。
4. 模型提示词里补一句「只声明你真正要读的路径」；`error` 里提示「读不到 `/x`：未在 reads 里声明」，
   这样模型自己会补声明，不至于让岛默默拿到空数据。
5. 迁移：老工作台（`reads` 缺失且已归档）走「全量 + 打标」，不再新建这种岛。

> 破坏性提示：这一条会让**现有的岛**（比如测试里的权重比较器，读的是整个 `/weights`）拿不到数据，
> 必须同时改提示词 + 给老数据兼容窗口，否则线上会出现"岛空白"。

**落地记录（2026-12）**

| 计划项 | 实际做法 |
| --- | --- |
| `reads?: string[]` | `public/surface-contract.ts`：与 `edits` 同源校验（合法路径、去重、≤24 条）。凭据外观的路径**丢一条**而不是整份工作台作废——模型写错一条读路径不该丢掉整个界面 |
| 最小下发 | `sliceData()` + `scriptReadPaths()`（纯函数，单元测试覆盖）；宿主 `sendState` 发切片，深拷贝，岛改自己的副本不串到宿主 |
| 安全默认 | 没声明 `reads` → 读路径 = `edits`。不是「不写就全给」 |
| 岛内自诊断 | 岛的壳里用 Proxy 盯顶层键，读到切片里没有的键就 `post({type:'reads'})`，宿主写在岛头部：「读取 /jobs：未在 Script.reads 里声明，已按空值处理」 |
| 提示词 | `lib/surface-hints.ts` 写明「state.data 里只有你在 reads 和 edits 里声明过的路径」，并给了 `/weights` / `/jobs/0/company` 两种写法示例；组件清单（动作轮）也带上 `reads=[...]` 给模型看 |
| 兼容窗口 | 归档/冻结的工作台（`status !== 'active'`）照旧全量——它们不会被再次编辑，属于历史遗留；活动工作台一律严格 |
| 开关 | `WORKBENCH_SCRIPT_READS=legacy` → 退回整份 data（应急），`/api/config` 下发 `scriptReads` |

**踩到的两个坑（都记在代码注释里）**

1. 测试里那套权重比较器一开始就空白了——正是文档预言的破坏面。改动方式很朴素：给岛补声明
   `reads: ['/weights','/jobs','/note']`，和提示词现在要求的一模一样。四条既有用例因此改为带声明。
2. `addInitScript` 会注入**每一个** frame，包括沙箱岛；岛没有 `allow-same-origin`，
   注入的 `localStorage.setItem` 必然抛 `SecurityError`。这是测试脚手架噪音，不是产品问题——
   新测试里显式忽略这条，别去「修」它。

### D（可选，长期）激活票据 / 独立源

- **激活票据**（CSRF 式）：`GET /api/surfaces/:id` 返回一次性 `actionTicket`（HMAC、绑定
  `surfaceId|action|payloadDigest`、TTL 30s、用后即焚），POST 必须带。
  好处：即使页面被脚本控制，动作也必须落在「刚刚有过真实手势」的窗口内。
  成本：服务端要存票据表（单进程内存即可）、错误码 +1、所有动作请求都要带票。
- **独立 origin 部署**：把岛壳放到 `sandbox.<host>` 并用 `iframe src` 载入（配合
  `sandbox` 属性的 `allow-scripts`），把「同页不同源」变成真隔离。成本是第二份静态资源 + 部署配置，
  收益是即使 sandbox 属性被误改，SOP 仍然兜底。**现在不建议做**（当前 flags 已足够）。

---

## 5. 验收标准（每条都要能被测试证明）

| 编号 | 验收 | 怎么测 |
| --- | --- | --- |
| G1 ✅ | 岛在 `onState` 里 `fireAction` → 宿主**不**发请求，而是出现确认条 | `tests/surface-script.test.mjs`：脚本自触发的动作不会直连 Hermes |
| G1 ✅ | 「忽略」后同一岛不再弹 | 同上：点忽略后确认条消失且不再出现 |
| G1 ✅ | `auto` 开关可退回旧行为 | 同上：`WORKBENCH_SCRIPT_ACTIONS=auto`
| G2 ✅ | 未声明 `reads` 的路径读不到 | `tests/surface-reads.test.mjs`：`sliceData` 单元测试 + 岛里 `Object.keys(state.data)` + 读未声明键时头部报错 |
| G2 ✅ | 没声明 reads 时只能读自己的 edits | 同上：`scriptReadPaths` 用例 |
| G2 ✅ | `legacy` 开关可退回全量 | 同上：`WORKBENCH_SCRIPT_READS=legacy` |
| G3/G4 ✅ | 六条通道 0 请求、越权访问被拒、影子绕过仍无收益 | `tests/island-sandbox.test.mjs`（已有） |
| G6 ✅ | 高频 `setDraft` 被限流 | `tests/surface-script.test.mjs`：刷草稿被限流（200ms 内超 20 次丢弃并提示） |

---

## 6. 工作量与风险

| 项 | 量 | 风险 |
| --- | --- | --- |
| C（已做） | 0.5 天 | 无 |
| A（确认条 + 限流）✅ 已落地 | 0.5 天（实际） | **行为变更**：交互从「脚本点了就跑」变成「要点确认」。开关可退回 |
| B（最小下发）✅ 已落地 | 0.5 天（实际） | 现存岛拿不到数据——已用「提示词 + 岛内自诊断 + 归档态兼容窗口 + legacy 开关」兜住 |
| D（票据/独立源） | 2–3 天 | 协议变更，收益主要在 C 类攻击者 |

**回滚**：A/B 都有开关（`WORKBENCH_SCRIPT_ACTIONS`、`WORKBENCH_SCRIPT_READS`），出问题一键退回旧行为，
不需要回滚数据；已存档的工作台快照与协议版本无关（`reads` 是可选字段）。

---

## 7. 明确不做的

- **不上第三方 HTML sanitizer**：岛的输入是「模型写的 JS」，不是 HTML，清洗 JS 没有意义。
- **不试图在岛内做"安全 JS 子集"**（禁用 `[].constructor` 之类）：图灵完备语言里的逃逸是打不完的，
  正确做法是「假设岛内代码完全被攻破，靠沙箱与最小数据兜底」——本方案的立足点就是这个。
- **不把 `navigate-to` 当真**：留着当声明，不要以它为据放宽其它限制。

---

## 8. 复现实验（本文件 §0 的实测表怎么来的）

```bash
# 1) 沙箱边界（六条通道 + 越权访问），CI 会跑
PLAYWRIGHT_MODULE=/path/to/playwright node scripts/run-tests.mjs tests/island-sandbox.test.mjs

# 2) 交互式复现：自己起一套 mock，把探针岛塞进工作台
node scripts/android-shoot.mjs        # 只用来起环境；探针代码见测试文件里的 PROBE 常量
```

实测输出（Chromium 125，2026-12）：

```
{"realGlobal":true,
 "parentDocument":"blocked","localStorage":"blocked",
 "cookie":"blocked","topNav":"blocked",
 attackerHits: []}          ← fetch / xhr / img / form / websocket / open 全部未落地
```
