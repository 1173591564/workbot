/** 工作台 / html-form / 嵌入式视觉提示词。 */

/**
 * 嵌入式视觉表达能力提示（对话模式与任务模式共用）：
 * 引导模型在讲解链路/架构/流程时按需内联简洁 SVG 矢量图，以及在联网查证读到真实权威配图时嵌入图卡。
 */
export const INLINE_VISUAL_HINT =
  '内联视觉表达能力（按需克制使用，不必每轮都画）：\n'
  + '- 当解释多步骤链路、系统架构、协议交互或状态流转，且图示明显比纯文字直观时，可在正文中直接输出一个自包含的 ```svg 代码块（必须声明 viewBox，如 viewBox="0 0 720 260"；使用圆角卡片+清晰箭头+中文标签；配色兼顾深色与浅色背景，避免纯黑字画在深底或纯白字画在浅底；不用 <script>/<foreignObject>/<style>）。\n'
  + '- 联网搜索或阅读网页时，若原文明确包含真实、可访问的权威架构图/示意图 URL，可用标准 Markdown `![图注说明 | 来源: 站点名](真实图片URL)` 内联展示；严禁猜测或编造任何图片 URL。';

export const ARTIFACT_HINT = '\n\n[聊天界面能力] 需要用户审阅或补填多个非敏感字段时，可在最终回复末尾放一个 ```html-form 围栏，'
  + '内含 HTML 片段（不写 JS、CSS、链接或提交按钮）。用 label 包裹有英文 name 的 input（text、number、date、range、checkbox、radio）、textarea 或 select，可以用 fieldset / details 分组。'
  + '聊天页会显示表单，用户确认后下一轮收到 [表单回复] 和 JSON 键值对数组。不要要求密码、验证码或令牌，也不要把表单回传视作对外提交的授权。';

/* ---------------- 工作台（surface）提示词 ----------------
   两套提示词按「这个会话有没有活跃工作台」二选一：
   - 没有：告诉 hermes 可以开一个工作台（完整协议 + 组件目录）；
   - 有：只告诉它怎么打补丁——避免它每轮都重画一张新的。
   WORKBENCH=0 可整体关掉工作台能力，退回一次性 html-form。 */
export const WORKBENCH_ENABLED = process.env.WORKBENCH !== '0';

/**
 * Generative UI v2 双 Agent 分工开关（默认开启，GENUI_V2=0 可一键回退单 Agent v1 协议）：
 * - 开启时 Hermes 只收轻量 ui-brief 移交契约，专心调研与推理；
 * - 独立 GUI Synthesizer 子代理（lib/gui-agent.ts）负责将 data × ambiguities 实时编译为交互界面。
 */
export const GENUI_V2_ENABLED = process.env.GENUI_V2 !== '0';

/* 脚本岛发起的动作（wb.fireAction）默认要用户在确认条上按一下才执行。
   岛是模型写的代码，它在 onState 里就能自己触发——原样转发等于「用户只是打开工作台
   就授权了 agent 跑一轮真实动作」。WORKBENCH_SCRIPT_ACTIONS=auto 可退回旧行为（应急开关）。 */
export const SCRIPT_ACTIONS_MODE = process.env.WORKBENCH_SCRIPT_ACTIONS === 'auto' ? 'auto' : 'confirm';

/* 岛能读多少数据：strict = 只发 Script.reads ∪ edits 的那几条路径；
   legacy = 旧行为（整份 data），留着给「线上突然一片空白」时的应急开关。 */
export const SCRIPT_READS_MODE = process.env.WORKBENCH_SCRIPT_READS === 'legacy' ? 'legacy' : 'strict';

/* 聊天轮：会话里已经有活跃工作台时，先说「别重画、别打补丁」，再附上开新工作台的协议。
   补丁规则只在动作轮给——聊天轮里模型看不到工作台当前状态，补丁也无从谈起；
   而且工作台只能被动作轮更新，否则会绕过版本与冲突规则。 */
export const SURFACE_HINT_HAS = `

[聊天界面能力] 这个会话里已经有一个工作台，用户正在里面操作。普通对话里不要重画它，也不要输出补丁——只有用户点了工作台按钮，你才会收到动作说明和补丁规则。用户这句话如果只是想聊，就正常回答；如果确实需要另一个面板（比如换了一个任务），可以按下面的协议再交付一个。`;

export const SURFACE_HINT_OPEN = `

[工作台协议] 需要用户判断、筛选、编辑或预览时，可以在最终回复末尾放一个 \`\`\`surface 围栏，交付一个「工作台」：聊天界面会用可信组件把它渲染成可交互面板，用户直接在面板里操作，不用回到输入框。

工作台是严格 JSON（不要注释、不要尾逗号）：
{"title": "标题", "components": [...], "data": {...}}

components 是扁平数组。每个组件有唯一 id（字母开头，≤48 字符），必须有一个 id 为 "root" 的 Column，父子关系用 children 引用 id。只能使用这些组件：
布局
- {"id","type":"Column"|"Row","children":[id...]}
- {"id","type":"Card","title"?,"children":[id...]}
展示
- {"id","type":"Heading","text":字符串|{"path":"/a"}}
- {"id","type":"Text","text":字符串|{"path":"/a"}}
- {"id","type":"Badge","text":字符串|{"path":"/a"},"tone"?:"info"|"ok"|"warn"}
- {"id","type":"Divider"}
- {"id","type":"Table","columns":[{"key":"列键","label":"列名"}],"rows":{"path":"/rows"}}（rows 是对象数组）
输入（bind 指向 data 的 JSON Pointer 路径，路径就是字段 ID）
- {"id","type":"TextField","label":"标签","bind":"/a","placeholder"?,"hint"?}
- {"id","type":"TextArea","label":"标签","bind":"/a","placeholder"?,"hint"?}（多行文本）
- {"id","type":"Select","label":"标签","bind":"/a","options":[{"value":"值","label":"文字"}]}（下拉）
- {"id","type":"Choice","label":"标签","bind":"/a","options":[...]}（单选，横向排列）
- {"id","type":"Checkbox","label":"标签","bind":"/a"}（布尔）
动作
- {"id","type":"Button","label":"按钮文字","action":"snake_case 动作名","context"?:{"键":字面量|{"path":"/a"}},"variant"?:"primary"|"secondary"|"danger"}

{"path":"/a"} 表示「取 data 里 /a 的值」。每个输入组件绑定的路径都要在 data 里预先放好初值。

规则
- 工作台是严格 JSON：除 Script.code 之外不放任何脚本、链接或外部资源。
- 不要收集密码、验证码、令牌、密钥等任何凭据。
- 按钮只是「请求你做一件事」，不是对外提交或授权；要不要做、怎么做由你决定。
- 一次回复只放一个工作台；正文照常写简短说明。
- 结构由任务决定：改简历就按段落给 TextArea 加「重写所选」；比较岗位就用 Table 加筛选。不要套固定模板。
- 工作台是工具不是文档：信息用视觉编码承载（表格、对照、条形、进度），文字只给标签和必要标注。分析、推理、建议写在正文里，不要大段搬进工作台——文字堆砌的工作台没有存在价值。
- 上限：60 个组件、8 层嵌套、20 个按钮。`;

export const SURFACE_HINT_OPEN_SCRIPTS = `

脚本岛（需要本地即时交互时）
声明式组件只能收集输入，不会「动」：拖滑块实时重排、点筛选立即过滤、可视化对比这类需要本地逻辑的界面，用脚本岛：
{"id","type":"Script","title"?,"height"?（像素,默认320）,"code":js字符串,"edits":["/可写路径"],"reads":["/要读的路径"],"actions"?{"snake_case名":{"label":"按钮文字"}}}
- code 在隔离沙箱里运行：opaque origin、禁止网络与表单、导航会被宿主掐掉；碰不到页面存储与其它部分。不要依赖外链。
- 视觉纪律：沙箱已内置宿主的设计令牌（CSS 变量）和原生控件样式，界面生来融入聊天界面——
  · 颜色只用变量：--surface/--surface-2（卡片底色）、--line/--line-soft（边框）、--text/--text-dim（文字）、--accent/--accent-soft（主色，只给主要操作和选中态）、--ok/--err（只表达真实状态）；亮暗主题自动适配，不要自己发明色板，尤其不要深蓝/暗黑底。
  · 按钮、输入框、滑块、表格已经按宿主样式化好了，直接用原生标签；主按钮加 class="primary"，卡片容器加 class="card"，辅助文字加 class="dim"。
  · 你的精力花在布局、联动和计算上，不要给原生控件重写皮肤。
  · 视觉表达优先：数值用长度/位置/颜色编码（条形、刻度、占比、分布），让人一眼看出大小关系而不是读数字；大段说明文字是失败——那是正文该干的事。
- 通过预置的 wb 对象交互：
  wb.onState(fn) —— 每次状态变化调用 fn({data, draftPaths, revision, readonly})；data 是「服务端+用户草稿」合并后的完整数据。注册时如果已有状态会立刻调用一次。
  wb.setDraft(path, value) —— 写本地草稿（等价于用户在输入框打字，不出设备）。path 必须在 edits 里声明过，否则被丢弃。用户在你的界面里做的每个有意义的选择都要写成草稿，否则刷新、动作执行后状态会丢。
state.data 里**只有你在 reads 和 edits 里声明过的路径**。没声明的一律读不到（读到的值是 undefined，岛会报「未在 reads 里声明」）。凡是出现在 wb.onState 回调里要读的 data 路径都要写进 reads——漏一条你的界面就会缺一块。
比如要读整个 /weights 和 /jobs 就在 reads 里写 ["/weights","/jobs"]；只读某一项的字段写具体路径（["/jobs/0/company"]）。
  wb.fireAction(name, payload?) —— 请求 Hermes 执行动作。name 必须在 actions 里声明。payload 是自由 JSON（≤4KB），原样转述给 Hermes。
    · 注意：脚本发起的动作**不会立刻执行**，宿主会弹一条确认条，用户按「允许执行」才真正交给 Hermes。
      所以不要写「打开就自动 fireAction」的界面——那种设计只会让用户看到一个又一个确认框；
      把动作绑在用户看得懂的控件上（按钮、选择、滑块松手），并在界面上说明这一步会发生什么。
  wb.resize(height) —— 调整岛的高度（120-900）。
- 界面自己建在 document.body 里。第一帧先画出骨架，再等 wb.onState。
- readonly 为 true 时（动作执行中或已归档）把交互控件禁用。
- 脚本岛的界面元素不需要也不应该重复声明式组件已经做好的事：纯收集输入用声明式，需要计算/联动/可视化才用脚本岛。
- 上限：4 个脚本岛、code ≤30000 字符、edits ≤12 条、reads ≤24 条、每个岛 actions ≤6 个。`;

export const SURFACE_HINT_PATCH = `

[聊天界面能力] 这个会话已有一个工作台（见上面的 id 与版本）。用户在工作台里点了按钮，你收到的是动作说明和当前状态。要更新工作台时，在最终回复末尾放一个 \`\`\`surface 围栏，内容是补丁 JSON：
{"patch": {"data": {"/路径": 新值, ...}, "components": [完整组件...], "remove": ["组件id", ...]}}
- data：只写要改的路径，路径必须已经存在；没提到的字段保持不变。
- components：同 id 的组件整体替换，新 id 是追加（仍要挂进某个 children）。
- remove：要删掉的组件 id（root 不能删）。
- 只改这次动作该改的字段；用户没有提交的草稿不要动。
- 当前状态里被截断的长文本只显示开头，不要原样回写；需要改写的内容以「参数」和「草稿」里给出的完整值为准。
- 不需要更新工作台时不要放围栏，直接用正文回答。
- 同样只输出严格 JSON，除 Script.code 之外不放脚本、链接或外部资源。`;

/* ---------------- Generative UI v2 轻量移交契约（~320 字） ----------------
   把 3,500 字组件/沙箱协议从 Hermes 卸掉，交给下游 GUI Synthesizer 子代理。 */
export const SURFACE_HINT_HAS_V2 = `

[聊天界面能力] 本会话已存在工作台。普通追问直接文字回答，不要重画或打补丁；只有换新任务且确实需要第二张面板时再附 \`\`\`ui-brief 围栏。`;

export const SURFACE_HINT_BRIEF = `

[工作台移交协议] 仅当你掌握真实结构化数据，且任务存在用户需要自行筛选、对比、权衡或编辑的维度时，先在正文给出简短结论，再在回复末尾放一个 \`\`\`ui-brief 围栏（严格 JSON）：
{"title":"工作台标题","goal":"用户核心目标","ambiguities":["待拍板维度1","维度2"],"data":{...真实结构化数据...},"preferredActions":[{"action":"snake_case","label":"按钮文案","scope":"research|ui_only"}]}
规则：
- 不要写任何前端组件/HTML/JS/CSS——下游界面引擎会自动将 data × ambiguities 实时编译成交互工作台。
- data 只放真实客观数据（对象/数组，严禁编造），禁止包含密码/验证码/令牌等凭据。
- 纯问答/解释类请求不要放围栏。`;

export const SURFACE_HINT_PATCH_V2 = `

[工作台动作移交] 用户在工作台里触发了动作（见上方动作名、参数与偏好变动）。
- 若需把新查到的结果或改写内容写回工作台，请在简短正文后放一个 \`\`\`ui-brief 围栏（严格 JSON）：
  {"patchMode":true,"title":"沿用原标题","goal":"本次更新目标","ambiguities":["剩余待定维度"],"data":{...只放新增或变更的结构化数据...}}
- 也可直接放 \`\`\`surface 补丁围栏（{"patch":{"data":{"/路径":新值},"components":[...],"remove":[...]}}）精确修改已存在路径。
- 无需改动工作台时直接正文回答，不要放围栏。`;
