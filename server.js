import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getConfig, publicConfig, setConfig, paths } from './lib/config.js';
import {
  listSessions,
  getSession,
  createSession,
  updateSession,
  deleteSession,
  addNode,
  setLeaf,
  pathOf,
  siblingsOf,
  deepestLeaf,
  findNode,
  toApiMessages,
  userContent,
  flush,
  importSessions,
  truncatePathFrom,
} from './lib/sessions.js';
import { runChat, UserError, MODELS, supportsServerTools } from './lib/deepseek.js';
import { browserPreviewEnabled, chatDeep, hermesConfigured } from './lib/hermes.js';
import { SurfaceStore, SurfaceError, briefAction } from './lib/surfaces.js';
import { formatArtifactResponse, splitArtifact, validArtifactFields } from './public/artifact-contract.js';
import { splitSurface, validateActionRequest } from './public/surface-contract.js';

// 深度任务运行登记表: sessionId -> { startedAt, surfaceId?, actionId? }
// 关键语义: 深度执行与客户端连接解耦——手机锁屏/断网只是观众离席,
// server 作为 hermes 的客户端继续把流吃完并落库,用户回来能追上进度。
// 聊天轮与工作台动作轮共用这把锁: 同一会话同一时刻只有一个 hermes 回合。
const deepRuns = new Map();
// 工作台动作排队表: sessionId -> [{ surfaceId, actionId, drafts }]（锁被占用时先落库再排队）
const surfaceQueue = new Map();

const ARTIFACT_HINT = '\n\n[聊天界面能力] 需要用户审阅或补填多个非敏感字段时，可在最终回复末尾放一个 ```html-form 围栏，'
  + '内含 HTML 片段（不写 JS、CSS、链接或提交按钮）。用 label 包裹有英文 name 的 input（text、number、date、range、checkbox、radio）、textarea 或 select，可以用 fieldset / details 分组。'
  + '聊天页会显示表单，用户确认后下一轮收到 [表单回复] 和 JSON 键值对数组。不要要求密码、验证码或令牌，也不要把表单回传视作对外提交的授权。';

/* ---------------- 工作台（surface）提示词 ----------------
   两套提示词按「这个会话有没有活跃工作台」二选一：
   - 没有：告诉 hermes 可以开一个工作台（完整协议 + 组件目录）；
   - 有：只告诉它怎么打补丁——避免它每轮都重画一张新的。
   WORKBENCH=0 可整体关掉工作台能力，退回一次性 html-form。 */
const WORKBENCH_ENABLED = process.env.WORKBENCH !== '0';

/* 聊天轮：会话里已经有活跃工作台时，先说「别重画、别打补丁」，再附上开新工作台的协议。
   补丁规则只在动作轮给——聊天轮里模型看不到工作台当前状态，补丁也无从谈起；
   而且工作台只能被动作轮更新，否则会绕过版本与冲突规则。 */
const SURFACE_HINT_HAS = `

[聊天界面能力] 这个会话里已经有一个工作台，用户正在里面操作。普通对话里不要重画它，也不要输出补丁——只有用户点了工作台按钮，你才会收到动作说明和补丁规则。用户这句话如果只是想聊，就正常回答；如果确实需要另一个面板（比如换了一个任务），可以按下面的协议再交付一个。`;

const SURFACE_HINT_OPEN = `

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

const SURFACE_HINT_OPEN_SCRIPTS = `

脚本岛（需要本地即时交互时）
声明式组件只能收集输入，不会「动」：拖滑块实时重排、点筛选立即过滤、可视化对比这类需要本地逻辑的界面，用脚本岛：
{"id","type":"Script","title"?,"height"?（像素,默认320）,"code":js字符串,"edits":["/可写路径"],"actions"?{"snake_case名":{"label":"按钮文字"}}}
- code 在隔离沙箱里运行：没有网络、没有外链、没有存储，碰不到页面其他部分。全部自给自足。
- 视觉纪律：沙箱已内置宿主的设计令牌（CSS 变量）和原生控件样式，界面生来融入聊天界面——
  · 颜色只用变量：--surface/--surface-2（卡片底色）、--line/--line-soft（边框）、--text/--text-dim（文字）、--accent/--accent-soft（主色，只给主要操作和选中态）、--ok/--err（只表达真实状态）；亮暗主题自动适配，不要自己发明色板，尤其不要深蓝/暗黑底。
  · 按钮、输入框、滑块、表格已经按宿主样式化好了，直接用原生标签；主按钮加 class="primary"，卡片容器加 class="card"，辅助文字加 class="dim"。
  · 你的精力花在布局、联动和计算上，不要给原生控件重写皮肤。
  · 视觉表达优先：数值用长度/位置/颜色编码（条形、刻度、占比、分布），让人一眼看出大小关系而不是读数字；大段说明文字是失败——那是正文该干的事。
- 通过预置的 wb 对象交互：
  wb.onState(fn) —— 每次状态变化调用 fn({data, draftPaths, revision, readonly})；data 是「服务端+用户草稿」合并后的完整数据。注册时如果已有状态会立刻调用一次。
  wb.setDraft(path, value) —— 写本地草稿（等价于用户在输入框打字，不出设备）。path 必须在 edits 里声明过，否则被丢弃。用户在你的界面里做的每个有意义的选择都要写成草稿，否则刷新、动作执行后状态会丢。
  wb.fireAction(name, payload?) —— 请求 Hermes 执行动作。name 必须在 actions 里声明。payload 是自由 JSON（≤4KB），原样转述给 Hermes。
  wb.resize(height) —— 调整岛的高度（120-900）。
- 界面自己建在 document.body 里。第一帧先画出骨架，再等 wb.onState。
- readonly 为 true 时（动作执行中或已归档）把交互控件禁用。
- 脚本岛的界面元素不需要也不应该重复声明式组件已经做好的事：纯收集输入用声明式，需要计算/联动/可视化才用脚本岛。
- 上限：4 个脚本岛、code ≤30000 字符、edits ≤12 条、每个岛 actions ≤6 个。`;

const SURFACE_HINT_PATCH = `

[聊天界面能力] 这个会话已有一个工作台（见上面的 id 与版本）。用户在工作台里点了按钮，你收到的是动作说明和当前状态。要更新工作台时，在最终回复末尾放一个 \`\`\`surface 围栏，内容是补丁 JSON：
{"patch": {"data": {"/路径": 新值, ...}, "components": [完整组件...], "remove": ["组件id", ...]}}
- data：只写要改的路径，路径必须已经存在；没提到的字段保持不变。
- components：同 id 的组件整体替换，新 id 是追加（仍要挂进某个 children）。
- remove：要删掉的组件 id（root 不能删）。
- 只改这次动作该改的字段；用户没有提交的草稿不要动。
- 当前状态里被截断的长文本只显示开头，不要原样回写；需要改写的内容以「参数」和「草稿」里给出的完整值为准。
- 不需要更新工作台时不要放围栏，直接用正文回答。
- 同样只输出严格 JSON，除 Script.code 之外不放脚本、链接或外部资源。`;

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(paths.ROOT, 'public');

/* ---------------- 访问令牌 ----------------
   优先 AUTH_TOKEN 环境变量；否则首次启动自动生成并持久化到 data/auth-token。
   所有 /api/* 必须带 Authorization: Bearer <token>——静态文件不拦（只是客户端代码）。
   附带收益：simple-request CSRF 一起死掉（自定义头必然触发 preflight，攻击者没有 token）。 */

function loadOrCreateToken() {
  const file = path.join(paths.DATA_DIR, 'auth-token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t) return t;
  } catch {}
  const t = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(paths.DATA_DIR, { recursive: true });
  fs.writeFileSync(file, t, { mode: 0o600 });
  console.log('[auth] 已生成访问令牌 →', file);
  return t;
}
const AUTH_TOKEN = process.env.AUTH_TOKEN || loadOrCreateToken();

/* ---------------- 工作台存储 ----------------
   独立于 data/sessions.json：快照体积大，而且有自己的版本号与动作状态机。
   启动时把上次没跑完的动作标记为「待核实」——结果未知，绝不自动重跑。 */
const surfaces = new SurfaceStore(paths.DATA_DIR);
const recoveredActions = await surfaces.init();
if (recoveredActions.length) {
  console.log(`[surfaces] ${recoveredActions.length} 个动作在服务重启后标记为「待核实」（不会自动重跑）`);
}
// 会话没了（数据被清掉一部分）的工作台没有宿主：归档，别让动作打到一个空会话上
for (const orphan of surfaces.all()) {
  if (orphan.status === 'active' && !getSession(orphan.sessionId)) {
    await surfaces.archive(orphan.id, 'session-missing');
  }
}

/* ---------------- 官方工具调用 → 前端文案 ---------------- */

function shortUrl(u = '') {
  try {
    const x = new URL(u);
    return x.hostname + (x.pathname.length > 1 ? x.pathname.slice(0, 28) : '');
  } catch {
    return String(u).slice(0, 40);
  }
}

/**
 * 深度模式首轮提示词：若会话里已有快速模式的问答历史，
 * 压缩成背景块置顶——hermes 线程只看得到深度消息,不带背景它会失忆。
 */
function buildDeepPrompt(session, userNode, text, firstDeep) {
  if (!firstDeep && !session.deepSeedPending) return text;
  const path = [];
  let cur = userNode?.parentId ? findNode(session, userNode.parentId) : null;
  while (cur) {
    path.unshift(cur);
    cur = cur.parentId ? findNode(session, cur.parentId) : null;
  }
  if (!path.length) return text;
  const lines = path.slice(-8).map((n) => {
    const who = n.role === 'user' ? '用户' : '助手';
    const bodyText = String(n.content || '').replace(/\s+/g, ' ').slice(0, 400);
    return `${who}: ${bodyText}`;
  });
  return [
    '（背景：以下是这次对话此前在快速模式下的问答摘要，仅供你了解上下文，不需要回应）',
    ...lines,
    '（背景结束。以下是用户现在要说的话：）',
    '',
    text,
  ].join('\n');
}

function describeCall(call = {}) {
  const a = call.action || {};
  const kind = call.kind || '';
  if (a.type === 'search') {
    const q = (a.queries || []).join('、');
    return {
      tool: kind === 'image_search' || kind === 'deep_image_search' ? 'image_search' : 'search_web',
      label: q ? `搜索「${q}」` : '搜索',
    };
  }
  if (a.type === 'open_page') {
    return { tool: 'fetch_url', label: `打开 ${shortUrl(a.url)}` };
  }
  if (a.type === 'read_link') {
    return { tool: 'fetch_url', label: `阅读 ${shortUrl(a.url)}` };
  }
  if (a.type === 'find_in_page') {
    return { tool: 'fetch_url', label: `页内查找「${a.pattern || ''}」` };
  }
  return { tool: 'search_web', label: '联网' };
}

/* ---------------- 工作台动作：提示词与执行 ---------------- */

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** 给模型看的当前状态：长字符串只留开头，避免每轮动作都把整份数据塞进提示词 */
function stateView(data, limit = 800) {
  const shrink = (v) => {
    if (typeof v === 'string') return v.length > limit ? `${v.slice(0, limit)}…（共 ${v.length} 字）` : v;
    if (Array.isArray(v)) return v.map(shrink);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shrink(x)]));
    return v;
  };
  let view = shrink(data);
  if (JSON.stringify(view).length > 16_000) {
    limit = 120;
    view = shrink(data);
  }
  return JSON.stringify(view);
}

/** 组件清单：模型靠它知道有哪些路径可以打补丁 */
function componentOutline(components) {
  return components.map((c) => {
    const bits = [c.id, c.type];
    if (c.label) bits.push(`「${c.label}」`);
    if (c.bind) bits.push(`bind=${c.bind}`);
    if (c.text !== undefined) bits.push(typeof c.text === 'string' ? `text=${JSON.stringify(c.text.slice(0, 40))}` : `text=${c.text.path}`);
    if (c.rows) bits.push(`rows=${c.rows.path}`);
    if (c.action) bits.push(`action=${c.action}`);
    if (c.type === 'Script') {
      bits.push(`edits=[${c.edits.join(',')}]`);
      if (c.actions) bits.push(`actions=[${Object.keys(c.actions).join(',')}]`);
    }
    if (c.children) bits.push(`children=[${c.children.join(',')}]`);
    return `- ${bits.join(' ')}`;
  }).join('\n');
}

const clipText = (v, max) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…（共 ${s.length} 字）` : s;
};

/** 动作轮发给 hermes 的完整提示词：动作 + 参数 + 草稿 + 当前状态 + 组件清单 + 补丁规则 */
/** 动作来源可能是按钮，也可能是脚本岛——标签的取法不一样 */
function actionLabel(surface, action) {
  const c = surface.components.find((x) => x.id === action.sourceComponentId);
  if (!c) return action.name;
  if (c.type === 'Button') return c.label;
  if (c.type === 'Script' && c.actions?.[action.name]) return c.actions[action.name].label;
  return action.name;
}

function buildActionPrompt(surface, action, drafts = []) {
  const head = [
    `[工作台动作] 工作台 ${surface.id}（版本 r${surface.revision}，标题「${surface.title || '未命名'}」）`,
    `动作：${action.name}（「${actionLabel(surface, action)}」）`,
    `参数：${clipText(action.context, 12_000)}`,
  ];
  if (action.payload !== undefined) {
    // 脚本岛的自由输入：形状服务端校验不了，原样转述，语义由模型自己判断
    head.push(`用户输入（脚本界面收集，自由形状）：${clipText(action.payload, 6_000)}`);
  }
  if (drafts.length) {
    head.push('用户随动作提交的草稿（用户在工作台里改过、尚未写回的内容）：');
    for (const d of drafts) head.push(`- ${d.path}：${clipText(d.value, 6_000)}`);
  }
  head.push('', '请执行这个动作，并按下面的规则用补丁把结果写回工作台。',
    '如果这个动作的语义是把草稿写回（例如「保存」），就把上面草稿里的路径原样放进 patch.data。');
  const outline = `组件：\n${componentOutline(surface.components)}`;
  const withState = `${head.join('\n')}\n当前状态（JSON，长文本只显示开头）：\n${stateView(surface.data)}\n${outline}${SURFACE_HINT_PATCH}`;
  if (withState.length <= 60_000) return withState;
  return `${head.join('\n')}\n（当前状态过长已省略，字段以参数、草稿和组件清单为准）\n${outline}${SURFACE_HINT_PATCH}`;
}

/** 写进消息树的动作节点：给人看的简版，完整参数在工作台的动作记录里 */
function describeAction(surface, action) {
  // 聊天树里只留一句人话：参数与草稿摘要已经持久化在工作台的动作记录里，
  // 这里再塞原始 JSON 对用户只是噪音。前缀是前端识别「操作痕迹」的标记。
  return `[工作台动作] ${actionLabel(surface, action)}`;
}

/** 工作台当前有没有正在跑的动作（断线恢复用：进度镜像在 deepRuns 里） */
function surfaceRunning(surfaceId) {
  const surface = surfaces.get(surfaceId);
  const run = deepRuns.get(surface.sessionId);
  if (!run || run.surfaceId !== surfaceId) return null;
  return {
    actionId: run.actionId,
    startedAt: run.startedAt,
    content: run.content || '',
    reasoning: run.reasoning || '',
    tools: run.tools || [],
  };
}

function openSse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15000);
  const send = (payload) => {
    if (res.writableEnded) return;
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      /* 客户端已断开：执行不受影响 */
    }
  };
  return { send, close: () => clearInterval(heartbeat) };
}

/**
 * 跑一轮 hermes 深度对话并落库。聊天轮与工作台动作轮共用。
 *   - 锁：deepRuns（调用方先占位，这里兜底）；结束时释放并踢一次动作队列
 *   - 客户端断开只影响 send，执行与落库照常
 *   - surface 给定时是动作轮：只接受补丁；否则是聊天轮：可以新开一个工作台
 */
async function runDeepTurn({ session, userNode, prompt, browserPreview = false, send = () => {}, signal, surface = null }) {
  const sessionId = session.id;
  if (!deepRuns.has(sessionId)) deepRuns.set(sessionId, { startedAt: Date.now() });
  const run = deepRuns.get(sessionId);
  if (surface) run.surfaceId = surface.id;

  // 回退后的第一轮要把逐字稿播种进新线程——必须在清掉 deepSeedPending 之前判断
  const firstDeep = !session.hermesId;
  const seeded = buildDeepPrompt(session, userNode, prompt, firstDeep || !!session.deepSeedPending);
  if (firstDeep) updateSession(sessionId, { hermesId: `cb-${sessionId}` });
  if (session.deepSeedPending) updateSession(sessionId, { deepSeedPending: false });

  let content = '';
  let reasoning = '';
  let streamError = null;
  let result = null;
  const toolLog = [];   // 前端工具卡的持久化摘要

  const emitFn = (evt) => {
    if (evt.type === 'content') {
      content += evt.text;
      run.content = content;
      send({ type: 'content', text: evt.text });
    } else if (evt.type === 'reasoning') {
      reasoning += evt.text;
      run.reasoning = reasoning;
      send({ type: 'reasoning', text: evt.text });
    } else if (evt.type === 'tool_start') {
      const item = {
        key: evt.key || evt.tool,
        tool: evt.tool || 'tool',
        label: evt.label || evt.tool || 'tool',
        status: 'running',
        ts: Date.now(),
      };
      toolLog.push(item);
      run.tools = toolLog.map((x) => ({ tool: x.tool, label: x.label, status: x.status }));
      send({ type: 'tool_start', key: item.key, tool: item.tool, label: item.label });
    } else if (evt.type === 'tool_result') {
      const item = toolLog.find((x) => x.key === evt.key) || toolLog[toolLog.length - 1];
      const ok = evt.ok !== false;
      if (item) {
        item.status = ok ? 'ok' : 'fail';
        item.ms = Date.now() - item.ts;
        run.tools = toolLog.map((x) => ({ tool: x.tool, label: x.label, status: x.status }));
      }
      send({ type: 'tool_result', key: evt.key, ok, ms: item ? item.ms : 0 });
    } else if (evt.type !== 'done') {
      send(evt);
    }
  };

  try {
    result = await chatDeep({
      text: seeded,
      hermesSessionId: session.hermesId,
      browserPreview,
      signal,
      emit: emitFn,
    });
    send({ type: 'done', usage: result.usage, finishReason: result.finishReason });
  } catch (err) {
    streamError = err;
    send({ type: 'error', message: err.message || '未知错误', aborted: !!err.aborted });
  }

  const out = {
    content,
    reasoning,
    toolLog,
    streamError,
    assistantNode: null,
    visible: '',
    artifactHtml: undefined,
    surfaceId: undefined,
    snapshot: undefined,
    surfaceResult: null,   // 动作轮：{ ok, changedPaths, warnings } 或 { ok:false, error }
  };

  // 助手回答挂到刚才那条提问下面，并把「当前分支」移到新回答。
  // setLeaf 必须在 send 之前完成——客户端中途断开时 send 会抛，
  // 一旦跳过 setLeaf，会话就会停在「有节点但 leafId 为空」的坏状态。
  // 中止时 content 里已经有部分文字，也要落库（aborted 只表示没说完）。
  const abortedWithText = !!streamError?.aborted && content.trim().length > 0;
  if ((!streamError || abortedWithText) && content.trim() && userNode) {
    const artifact = !streamError ? splitArtifact(content) : null;
    let visible = artifact?.content ?? content;
    let artifactHtml = artifact?.html;
    const split = !streamError ? splitSurface(visible) : null;
    const parsed = split && !split.error ? parseJson(split.json) : undefined;
    if (split) {
      visible = split.content;
      if (parsed === undefined) {
        const why = split.error || '工作台 JSON 解析失败';
        if (surface) out.surfaceResult = { ok: false, error: why };
        else send({ type: 'notice', text: `${why}，已忽略` });
      } else {
        // 工作台优先：同一轮里若还带了 html-form 围栏，丢掉
        const leftover = splitArtifact(visible);
        if (leftover) {
          visible = leftover.content;
          artifactHtml = undefined;
        }
      }
    }

    const assistantNode = addNode(sessionId, {
      parentId: userNode.id,
      role: 'assistant',
      deep: true,
      content: visible,
      artifactHtml,
      reasoning: reasoning || undefined,
      model: session.model,
      tools: toolLog.length
        ? toolLog.map((t) => ({ tool: t.tool, label: t.label, status: t.status, ms: t.ms }))
        : undefined,
    });
    setLeaf(sessionId, assistantNode?.id || userNode.id);
    out.assistantNode = assistantNode;
    out.visible = visible;
    out.artifactHtml = artifactHtml;

    let surfaceHandled = false;   // 这一轮真的开出/更新了工作台（围栏里是补丁时不算）
    if (parsed !== undefined) {
      // 工作台是独立文件：先把会话树落盘，避免「有工作台、没有锚点消息」的孤儿
      flush();
      if (surface) {
        // 动作轮只接受补丁：整份重画会绕过版本与冲突规则
        if (!isPlainObject(parsed) || !isPlainObject(parsed.patch)) {
          out.surfaceResult = { ok: false, error: '动作轮只接受补丁（{"patch": {...}}）' };
        } else {
          try {
            const { changedPaths, warnings } = await surfaces.applyModelPatch(surface.id, parsed);
            out.surfaceResult = { ok: true, changedPaths, warnings };
            surfaceHandled = true;
            // 自动修正是协议合规性的最好反馈：落日志，别只留在动作记录里
            if (warnings.length) console.warn(`[surface] ${surface.id} 补丁自动修正 ${warnings.length} 处：`, warnings.join('；'));
          } catch (err) {
            out.surfaceResult = { ok: false, error: err.message };
          }
        }
      } else if (isPlainObject(parsed) && isPlainObject(parsed.patch)) {
        // 普通对话里混进来的补丁：工作台只能被动作轮更新，忽略并明说
        send({ type: 'notice', text: '普通对话里的补丁已忽略：更新工作台请点面板里的按钮' });
      } else {
        // 工作台锚在这条回答上：回退/切分支后它跟着这条消息一起失效
        try {
          const created = await surfaces.create({ sessionId, anchorNodeId: assistantNode.id, surface: parsed });
          out.surfaceId = created.surface.id;
          out.snapshot = surfaces.snapshot(created.surface.id);
          surfaceHandled = true;
          if (created.warnings.length) {
            // 同补丁路径：修正是协议反馈，用户 notice 之外还要留服务端日志
            console.warn(`[surface] ${created.surface.id} 创建自动修正 ${created.warnings.length} 处：`, created.warnings.join('；'));
            send({ type: 'notice', text: `工作台已生成（自动修正 ${created.warnings.length} 处）` });
          }
        } catch (err) {
          send({ type: 'notice', text: `工作台未通过校验，已忽略：${err.message}` });
        }
      }
    }

    // 只有围栏、没有正文的回合：给消息树留一句可读的痕迹。
    // 成败要等工作台处理完才知道，所以痕迹在这里补写——节点已经落库，改完要再落一次。
    if (!visible.trim() && parsed !== undefined) {
      const ignoredPatch = !surface && isPlainObject(parsed) && isPlainObject(parsed.patch);
      visible = surfaceHandled ? (surface ? '（已更新工作台）' : '（已生成工作台）')
        : surface ? '（工作台更新失败）' : ignoredPatch ? '（补丁已忽略）' : '（工作台未生成）';
      if (assistantNode) {
        assistantNode.content = visible;
        flush();
      }
      out.visible = visible;
    }

    send({
      type: 'end',
      assistantId: assistantNode?.id || null,
      content: visible,
      ...(artifactHtml ? { artifactHtml } : {}),
      ...(out.surfaceId ? { surfaceId: out.surfaceId, surface: out.snapshot } : {}),
    });
    send({ type: 'title', title: getSession(sessionId)?.title || '新对话' });
  } else {
    // 中止/失败：提问已经落库了，分支停在这条提问上，重试时可以复用它
    if (userNode) setLeaf(sessionId, userNode.id);
    send({ type: 'end', assistantId: null });
  }

  deepRuns.delete(sessionId);
  void pumpSurfaceQueue(sessionId);
  return out;
}

/** 执行一个已落库的工作台动作：动作节点 → hermes 回合 → 补丁 → 动作状态 */
async function runSurfaceAction(session, surface, action, drafts, send, payload) {
  const userNode = addNode(session.id, {
    parentId: session.leafId || null,
    role: 'user',
    content: describeAction(surface, action),
    deep: true,
  });
  if (userNode) setLeaf(session.id, userNode.id);
  // 动作记录马上要落盘：先把会话树（含这条动作节点）写盘，重启后两边的痕迹对得上
  flush();
  await surfaces.markActionRunning(surface.id, action.id, userNode?.id || null);
  send({ type: 'action', actionId: action.id, state: 'running', userNodeId: userNode?.id || null });

  let turn;
  try {
    turn = await runDeepTurn({
      session,
      userNode,
      prompt: buildActionPrompt(surface, payload !== undefined ? { ...action, payload } : action, drafts),
      send,
      surface,
    });
  } catch (err) {
    // runDeepTurn 已经兜住 hermes 的错误；走到这里说明服务端自身出错
    console.error('[surface] 动作执行异常：', err);
    deepRuns.delete(session.id);
    const message = err.message || '服务端错误';
    await surfaces.markActionFailed(surface.id, action.id, message);
    send({ type: 'action_end', actionId: action.id, state: 'failed', error: message, surface: surfaces.snapshot(surface.id) });
    void pumpSurfaceQueue(session.id);
    return;
  }

  const patch = turn.surfaceResult;
  const error = turn.streamError
    ? turn.streamError.message || '执行失败'
    : patch && !patch.ok ? patch.error : null;
  try {
    if (error) {
      await surfaces.markActionFailed(surface.id, action.id, error);
    } else {
      await surfaces.markActionDone(surface.id, action.id, {
        assistantNodeId: turn.assistantNode?.id || null,
        resultingRevision: patch ? surfaces.get(surface.id).revision : null,
        patchSummary: patch ? { changedPaths: patch.changedPaths, warnings: patch.warnings } : null,
      });
    }
  } catch (err) {
    // 执行期间会话被删了：工作台和动作记录都已经不在，收尾直接跳过
    console.error('[surface] 动作收尾失败：', err.message);
    return;
  }
  send({
    type: 'action_end',
    actionId: action.id,
    state: error ? 'failed' : 'done',
    error,
    assistantId: turn.assistantNode?.id || null,
    changedPaths: patch?.changedPaths || [],
    surface: surfaces.snapshot(surface.id),
  });
}

/** 锁空出来之后接着跑排队的动作（没人盯着也跑：客户端靠轮询对账） */
async function pumpSurfaceQueue(sessionId) {
  const queue = surfaceQueue.get(sessionId);
  if (!queue?.length || deepRuns.has(sessionId)) return;
  const next = queue.shift();
  if (!queue.length) surfaceQueue.delete(sessionId);
  try {
    const session = getSession(sessionId);
    if (!session) return;
    let surface;
    let action;
    try {
      ({ surface, action } = surfaces.action(next.surfaceId, next.actionId));
    } catch {
      return;   // 工作台没了（会话被删）：队列已空
    }
    if (surface.status !== 'active') {
      // 排队期间工作台被归档（切分支）：动作不能执行，但要留痕，别让它永远停在「排队中」
      if (action.state === 'queued') {
        await surfaces.markActionFailed(surface.id, action.id, '工作台已归档，排队中的动作已取消');
      }
      void pumpSurfaceQueue(sessionId);
      return;
    }
    if (action.state !== 'queued') {
      void pumpSurfaceQueue(sessionId);
      return;
    }
    deepRuns.set(sessionId, { startedAt: Date.now(), surfaceId: surface.id, actionId: action.id });
    await runSurfaceAction(session, surface, action, next.drafts, () => {}, next.payload);
  } catch (err) {
    console.error('[surface] 队列执行失败：', err);
    deepRuns.delete(sessionId);
    void pumpSurfaceQueue(sessionId);
  }
}

/* ---------------- 工具函数 ---------------- */

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req, limit = 2_000_000) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      // 这个上限最常被图片撞到：base64 会把原始字节放大约 1.37 倍
      const mb = Math.round(limit / 1024 / 1024);
      throw new UserError(
        `请求体超过 ${mb}MB。多半是图片太大——请换小一点的图，或先用截图/压缩再发。`,
        413
      );
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new UserError('请求体不是合法的 JSON', 400);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

/* ---------------- 静态资源版本号 ----------------
   开发期最容易踩的坑：改了 css/js，浏览器还在用缓存里的旧文件。
   这里在返回 index.html 时，把 /style.css 之类改写成 /style.css?v=<mtime>，
   文件一变 URL 就变，浏览器只能重新拉，无需用户手动清缓存。
   --------------------------------------------------- */

function assetVersion(relPath) {
  try {
    const st = fs.statSync(path.join(PUBLIC_DIR, relPath));
    return Math.floor(st.mtimeMs).toString(36);
  } catch (e) {
    return '0';
  }
}

/**
 * ES 模块图共用的版本号：public/ 下任何一个 .js 变了，入口 /app.js 和它所有相对 import 的
 * URL 都跟着变。只给 app.js 自己的 mtime 不够——surface-renderer.js 改了而 app.js 没改时，
 * 手机 WebView 会拿着缓存里的入口去 import 旧版模块。
 */
function moduleVersion() {
  try {
    let max = 0;
    for (const f of fs.readdirSync(PUBLIC_DIR)) {
      if (!f.endsWith('.js')) continue;
      const st = fs.statSync(path.join(PUBLIC_DIR, f));
      if (st.mtimeMs > max) max = st.mtimeMs;
    }
    return Math.floor(max).toString(36);
  } catch (e) {
    return '0';
  }
}

/** 把 `from './x.js'` / `import('./x.js')` 改写成带 `?v=…` 的形式 */
function injectModuleVersions(js) {
  const v = moduleVersion();
  return js.replace(/(\bfrom\s*['"]|\bimport\s*\(\s*['"])(\.\/[\w.-]+\.js)(['"])/g,
    (m, head, spec, tail) => `${head}${spec}?v=${v}${tail}`);
}

function injectVersions(html) {
  return html
    .replace(/(href="\/style\.css)(")/g, '$1?v=' + assetVersion('style.css') + '$2')
    .replace(/(src="\/app\.js)(")/g, '$1?v=' + moduleVersion() + '$2')
    .replace(/(src="\/temml\.js)(")/g, '$1?v=' + assetVersion('temml.js') + '$2')
    .replace(/(href="\/Temml-Local\.css)(")/g, '$1?v=' + assetVersion('Temml-Local.css') + '$2');
}

function serveStatic(req, res, urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    // 畸形转义（/%ZZ、/a%2）：直接当 404，不要让异常冒到顶层变成 500
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Bad Request');
    return;
  }
  if (rel === '/' || rel === '') rel = '/index.html';
  // 防目录穿越：用「目录 + 分隔符」比对，否则 public_evil/ 也能过
  const target = path.normalize(path.join(PUBLIC_DIR, rel));
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    // 开发期不做强缓存：每次都用 ETag 校验，内容没变只回 304，
    // 改了文件立刻生效，避免"改了代码但浏览器还在用旧版"。
    const etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' }).end();
      return;
    }
    // HTML 走注入：把资源引用加上版本号，改了文件浏览器必然重新拉
    if (ext === '.html') {
      fs.readFile(target, 'utf8', (e2, html) => {
        if (e2) { res.writeHead(500).end('Internal Error'); return; }
        const body = Buffer.from(injectVersions(html), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': body.length,
        });
        res.end(body);
      });
      return;
    }

    // 带 ?v= 内容版本号的资源：immutable 长缓存——URL 随内容变化，缓存不可能陈旧，
    // 二次启动零网络直接命中；无版本号的资源维持 no-cache 校验兜底
    const versioned = /[?&]v=/.test(req.url || '');
    // 模块脚本：相对 import 也要带版本号，否则改了子模块手机 WebView 还在跑旧的
    if (ext === '.js') {
      fs.readFile(target, 'utf8', (e2, js) => {
        if (e2) { res.writeHead(500).end('Internal Error'); return; }
        const body = Buffer.from(injectModuleVersions(js), 'utf8');
        res.writeHead(200, {
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
          ETag: etag,
          'Content-Length': body.length,
        });
        res.end(body);
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
      ETag: etag,
    });
    fs.createReadStream(target).pipe(res);
  });
}

/* ---------------- 路由 ---------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;
  const method = req.method || 'GET';

  try {
    /* ---------- 鉴权：所有 /api/* 一律校验 ---------- */
    if (pathname.startsWith('/api/')) {
      const h = req.headers.authorization || '';
      if (h !== 'Bearer ' + AUTH_TOKEN) {
        return json(res, 401, { error: '需要访问令牌' });
      }
    }

    /* ---------- 配置 ---------- */
    if (pathname === '/api/config' && method === 'GET') {
      return json(res, 200, { ...publicConfig(), models: MODELS, browserPreview: browserPreviewEnabled() });
    }

    if (pathname === '/api/config' && method === 'POST') {
      const patch = await readJsonBody(req);
      const next = setConfig(patch);
      return json(res, 200, { ...next, models: MODELS, browserPreview: browserPreviewEnabled() });
    }

    if (pathname === '/api/test-key' && method === 'POST') {
      const cfg = getConfig();
      if (!cfg.apiKey) throw new UserError('还没填 API Key');
      const r = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
      }).catch((e) => {
        throw new UserError(`连接失败：${e.message}`, 502);
      });
      if (r.status === 401) throw new UserError('Key 无效（401）', 401);
      if (!r.ok) throw new UserError(`DeepSeek 返回 ${r.status}`, 400);
      return json(res, 200, { ok: true });
    }

    /* ---------- 文件上传：转发到官方 Files API ---------- */
    if (pathname === '/api/files' && method === 'POST') {
      const cfg = getConfig();
      if (!cfg.apiKey) throw new UserError('还没填 API Key', 400);

      // 浏览器发来的是原始字节 + 文件名/purpose 头，这里重新组 multipart。
      // 官方要求 purpose 字段必须排在 file 之前，否则 400。
      // 文件名是 encodeURIComponent 过的，解不开就退回默认名，别让一条脏头把请求打挂
      let filename = 'file';
      try {
        filename = decodeURIComponent(String(req.headers['x-filename'] || 'file')).slice(0, 180) || 'file';
      } catch {
        /* 保留默认 */
      }
      const PURPOSES = ['user_data', 'text_recognition', 'rich_layout_recognition'];
      const wantPurpose = String(req.headers['x-purpose'] || 'text_recognition');
      const purpose = PURPOSES.includes(wantPurpose) ? wantPurpose : 'text_recognition';
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 100 * 1024 * 1024) throw new UserError('文件超过 100 MiB', 413);
        chunks.push(c);
      }
      if (!chunks.length) throw new UserError('空文件', 400);

      const form = new FormData();
      form.append('purpose', purpose);
      form.append('file', new Blob([Buffer.concat(chunks)]), filename);

      const r = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/files`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        body: form,
      }).catch((e) => {
        throw new UserError(`上传失败：${e.message}`, 502);
      });

      const text = await r.text();
      let data = {};
      try {
        data = JSON.parse(text);
      } catch {
        /* 非 JSON */
      }
      if (!r.ok) {
        const msg = data.error?.message || text.slice(0, 300) || `HTTP ${r.status}`;
        throw new UserError(`文件解析失败（${r.status}）：${msg}`, r.status === 413 ? 413 : 400);
      }
      return json(res, 200, {
        fileId: data.id,
        filename: data.filename || filename,
        bytes: data.bytes || size,
        purpose: data.purpose || purpose,
      });
    }

    /* ---------- 会话 CRUD ---------- */
    if (pathname === '/api/sessions' && method === 'GET') {
      return json(res, 200, { sessions: listSessions() });
    }

    if (pathname === '/api/import' && method === 'POST') {
      const body = await readJsonBody(req, 30_000_000);  // 迁移是全量历史，默认 2MB 不够
      const r = importSessions(body.sessions);
      // 工作台快照是独立文件：会话导入后按 id 补回（已存在的跳过）
      r.surfaces = await surfaces.importAll(body.surfaces);
      // 导入文件里若有孤儿工作台（会话没一起导入），当场归档，别等下次重启
      for (const sf of surfaces.all()) {
        if (sf.status === 'active' && !getSession(sf.sessionId)) await surfaces.archive(sf.id, 'session-missing');
      }
      return json(res, 200, r);
    }

    if (pathname === '/api/sessions' && method === 'POST') {
      const body = await readJsonBody(req);
      const s = createSession({ model: MODELS.includes(body.model) ? body.model : MODELS[0] });
      return json(res, 200, { session: s });
    }

    const sessionMatch = pathname.match(/^\/api\/sessions\/([\w-]+)(\/rewind)?$/);
    if (sessionMatch) {
      const id = sessionMatch[1];
      const s = getSession(id);
      if (!s) throw new UserError('会话不存在', 404);

      if (method === 'GET') {
        // 前端要画「当前分支」和每个分支点的 ‹ 1/2 ›，这里一次算好，
        // 省得把整棵树丢给浏览器再让它自己走一遍。
        const path = pathOf(s);
        const branches = {};
        for (const n of path) {
          const sibs = siblingsOf(s, n);
          if (sibs.length > 1) {
            branches[n.id] = {
              index: sibs.findIndex((x) => x.id === n.id) + 1,
              count: sibs.length,
              ids: sibs.map((x) => x.id),
            };
          }
        }
        // 工作台跟着锚点消息走：只给当前分支上的，前端按 anchorNodeId 挂载
        const onPath = new Set(path.map((n) => n.id));
        return json(res, 200, {
          surfaces: surfaces.bySession(s.id)
            .filter((sf) => onPath.has(sf.anchorNodeId))
            .map((sf) => surfaces.snapshot(sf.id)),
          session: {
            id: s.id,
            title: s.title,
            model: s.model,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            leafId: s.leafId || null,
            hermesId: s.hermesId || null,
            deepRunning: deepRuns.has(s.id)
              ? (() => {
                  const r = deepRuns.get(s.id);
                  return {
                    startedAt: r.startedAt,
                    content: r.content || '',
                    reasoning: r.reasoning || '',
                    tools: r.tools || [],
                  };
                })()
              : null,
            messages: path.map((n) => ({
              id: n.id,
              parentId: n.parentId || null,
              role: n.role,
              content: n.content,
              reasoning: n.reasoning,
              tools: n.tools,
              model: n.model,
              files: n.files,
              annotations: n.annotations,
              artifactHtml: n.artifactHtml,
              deep: n.deep || undefined,
            })),
            branches,
          },
        });
      }

      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        // leafId 支持三种写法：具体节点 → 切分支；'prev'/'next' 配合 leafIdFrom 走兄弟节点
        if (body.leafId === 'prev' || body.leafId === 'next') {
          const from = body.leafIdFrom ? findNode(s, String(body.leafIdFrom)) : null;
          if (!from) throw new UserError('找不到要切换的消息', 400);
          const sibs = siblingsOf(s, from);
          const i = sibs.findIndex((x) => x.id === from.id);
          const next = sibs[body.leafId === 'prev' ? i - 1 : i + 1];
          if (next) setLeaf(id, deepestLeaf(s, next.id));
        } else {
          updateSession(id, body);
        }
        const fresh = getSession(id);
        // 切分支后，锚点不在当前分支上的工作台归档：旧工作台不能再执行动作
        const archivedSurfaces = await surfaces.archiveDetached(id, new Set(pathOf(fresh).map((n) => n.id)));
        return json(res, 200, {
          archivedSurfaces,
          session: {
            id: fresh.id,
            title: fresh.title,
            model: fresh.model,
            updatedAt: fresh.updatedAt,
            leafId: fresh.leafId || null,
          },
        });
      }

      // 深度会话回退: 截断到 targetUserNode 之前(含该条),hermes 线程换代,
      // 下次深发时以逐字稿播种新线程——hermes API 无原生截断,这是验证过的最佳逼近
      if (method === 'POST' && pathname.endsWith('/rewind')) {
        const body = await readJsonBody(req);
        if (!s.hermesId) throw new UserError('只有深度会话支持回退', 400);
        if (deepRuns.has(id)) throw new UserError('任务还在执行中，等它跑完再回退', 409);
        const targetId = String(body.nodeId || '');
        const removed = truncatePathFrom(id, targetId);
        if (!removed.length) throw new UserError('回退锚点无效', 404);
        // 线程换代: cb-<sid> → cb-<sid>-rN,旧线程封存为只读遗迹
        const base = s.hermesId.replace(/-r\d+$/, '');
        const gen = (s.hermesGen || 0) + 1;
        updateSession(id, { hermesId: `${base}-r${gen}`, hermesGen: gen, forceHermes: true, deepSeedPending: true });
        // 被回退掉的消息上的工作台随之归档（含还在排队的动作）
        const archivedSurfaces = await surfaces.archiveDetached(id, new Set(pathOf(getSession(id)).map((n) => n.id)));
        return json(res, 200, { ok: true, removed: removed.length, hermesId: `${base}-r${gen}`, archivedSurfaces });
      }

      if (method === 'DELETE') {
        deleteSession(id);
        await surfaces.removeSession(id);
        surfaceQueue.delete(id);
        return json(res, 200, { ok: true });
      }
    }

    /* ---------- 工作台：快照查询与动作 ---------- */
    const surfaceMatch = pathname.match(/^\/api\/surfaces\/(sf-[0-9a-f]{16})(\/actions)?$/);
    if (surfaceMatch) {
      const surfaceId = surfaceMatch[1];

      if (method === 'GET' && !surfaceMatch[2]) {
        return json(res, 200, { surface: surfaces.snapshot(surfaceId), running: surfaceRunning(surfaceId) });
      }

      if (method === 'POST' && surfaceMatch[2]) {
        const body = await readJsonBody(req);
        const surface = surfaces.get(surfaceId);
        const session = getSession(surface.sessionId);
        if (!session) throw new SurfaceError(409, '工作台所属的会话已删除');

        // 幂等：同一个 eventId 只受理一次，重放直接回放已受理的那一条
        const claimed = typeof body?.eventId === 'string' ? surfaces.findAction(body.eventId) : null;
        if (claimed) {
          if (claimed.surface.id !== surfaceId) throw new SurfaceError(409, 'eventId 已被另一个工作台使用');
          return json(res, 200, {
            duplicate: true,
            action: briefAction(claimed.action),
            surface: surfaces.snapshot(surfaceId),
            running: surfaceRunning(surfaceId),
          });
        }

        // 归档判断放在校验之前：回退/切分支后的旧工作台一律不能再执行动作
        const onPath = new Set(pathOf(session).map((n) => n.id));
        if (surface.status !== 'active' || !onPath.has(surface.anchorNodeId)) {
          if (surface.status === 'active') await surfaces.archiveDetached(session.id, onPath);
          throw new SurfaceError(409, '工作台已归档，不能再执行动作', { snapshot: surfaces.snapshot(surfaceId) });
        }

        const validated = validateActionRequest(body, surface);
        if (!validated.ok) throw new UserError(validated.errors[0], 400);
        // 过期版本不执行：用户没见过的服务端改动，不能被一次动作悄悄带走
        if (validated.stale.length) {
          throw new SurfaceError(409, '工作台已更新，请先确认冲突再试', {
            stale: validated.stale,
            snapshot: surfaces.snapshot(surfaceId),
          });
        }

        // 先落库再执行：之后即使服务重启，这个动作也留有「待核实」的痕迹
        const { action } = await surfaces.acceptAction(surfaceId, validated.action);
        const drafts = validated.action.drafts;

        if (deepRuns.has(session.id) || surfaceQueue.get(session.id)?.length) {
          const queue = surfaceQueue.get(session.id) || [];
          queue.push({ surfaceId, actionId: action.id, drafts, payload: validated.action.payload });
          surfaceQueue.set(session.id, queue);
          return json(res, 202, {
            action: briefAction(action),
            surface: surfaces.snapshot(surfaceId),
            running: surfaceRunning(surfaceId),
          });
        }

        // 锁空闲：立刻执行并把进度流给客户端（与 /api/chat 同一套 SSE 语义）
        deepRuns.set(session.id, { startedAt: Date.now(), surfaceId, actionId: action.id });
        const sse = openSse(res);
        try {
          await runSurfaceAction(session, surface, action, drafts, sse.send, validated.action.payload);
        } finally {
          sse.close();
        }
        return res.end();
      }

      throw new UserError('方法不允许', 405);
    }

    /* ---------- 核心：流式聊天 ---------- */
    if (pathname === '/api/chat' && method === 'POST') {
      // 聊天体可能带图片 base64（前端已压到 ~1MB，最多若干张），给 24MB 上限
      const body = await readJsonBody(req, 24 * 1024 * 1024);
      const cfg = getConfig();

      const model = MODELS.includes(body.model) ? body.model : MODELS[0];
      // message 只接受字符串。以前用 String(body.message) 兜底，
      // 结果传对象会被转成 "[object Object]" 照常发出去，还顺手建了个空会话。
      if (body.message !== undefined && body.message !== null && typeof body.message !== 'string') {
        throw new UserError('message 必须是字符串', 400);
      }
      const sessionId = String(body.sessionId || '');
      const hasFiles = Array.isArray(body.files) && body.files.length > 0;
      const artifactResponse = body.artifactResponse;
      let text = (body.message || '').trim();
      if (artifactResponse !== undefined) {
        if (body.deep !== true || text || hasFiles || body.regenFrom || 'parentId' in body ||
            typeof artifactResponse?.assistantId !== 'string' || !validArtifactFields(artifactResponse.fields)) {
          throw new UserError('表单回复格式无效', 400);
        }
        const session = getSession(sessionId);
        if (!session?.hermesId || session.leafId !== artifactResponse.assistantId ||
            !findNode(session, session.leafId)?.artifactHtml) {
          throw new UserError('这张表单已不是当前回合的表单，请刷新会话', 409);
        }
        text = formatArtifactResponse(artifactResponse.fields);
      }
      if (!text && !body.regenFrom && !hasFiles) throw new UserError('消息不能为空', 400);
      if (text.length > 32000) throw new UserError('单条消息太长了（上限 32000 字符）', 400);

      // 先校验密钥，避免开出空会话、也避免先发 SSE 头再报错
      if (!cfg.apiKey) {
        throw new UserError(
          '还没有配置 DeepSeek API Key。点左下角「设置」填入以 sk- 开头的密钥即可开始聊天。',
          400
        );
      }

      // 深度模式：走 hermes agent 后端（服务端托管会话与执行,锁屏/断网不死）；
      // 会话为线性——不支持重生成/编辑开叉,前端会禁用对应入口
      const deep = body.deep === true;
      const browserPreview = body.browserPreview === true;
      if (browserPreview && (!deep || !browserPreviewEnabled())) {
        throw new UserError('浏览器截图预览仅在启用的深度任务中可用', 400);
      }
      if (deep && !hermesConfigured()) throw new UserError('深度模式未配置（服务端缺 HERMES_API_KEY）', 500);
      if (deep && body.regenFrom) throw new UserError('深度模式暂不支持重新生成——直接追问补充即可', 400);
      if (deep && sessionId && deepRuns.has(sessionId)) throw new UserError('这个会话的深度任务还在执行中，等它跑完再发', 409);
      if (deep && Array.isArray(body.files) && body.files.length) throw new UserError('深度模式暂时不支持附件', 400);

      // v4-pro 不支持官方联网工具：切到它时前端要提示，避免用户以为还在联网
      const toolsOff = !supportsServerTools(model);

      let session = sessionId ? getSession(sessionId) : null;
      // 带了个不存在的 sessionId（比如换了浏览器/清了数据）：直接开新会话，
      // 不要去撞 parentId 校验，否则用户会卡在 409 上没法说话。
      const resumed = !!session;
      if (!session) session = createSession({ model });
      if (session.model !== model) updateSession(session.id, { model });

      // 接在哪条消息下面：编辑旧提问时前端会传被编辑提问的父节点，
      // 这样新提问是「同一父节点的另一个分支」，旧问答仍保留在树里。
      // 注意：编辑第一句时前端传的是 parentId: null（挂根），
      // 必须用 'in' 判断「有没有这个字段」，不能用真假值判断。
      const parentId = resumed
        ? 'parentId' in body
          ? body.parentId
            ? String(body.parentId)
            : null
          : session.leafId || null
        : null;
      // 前端传来的分支锚点必须真实存在：否则 addNode 会把它降级成「挂到根」，
      // 用户的当前对话会突然只剩这一条新消息，看起来像丢历史。
      if (resumed && parentId && !findNode(session, parentId)) {
        throw new UserError('对话锚点已失效，请刷新页面后重试', 409);
      }

      // 重新生成：不新增提问，直接给同一个提问再答一次。
      // 新回答挂在同一提问下，旧回答自动成为可切换的另一版。
      const regenFrom = body.regenFrom ? findNode(session, String(body.regenFrom)) : null;
      if (body.regenFrom && !regenFrom) throw new UserError('要重新生成的那条提问不存在', 400);
      if (regenFrom && regenFrom.role !== 'user') throw new UserError('只能对着提问重新生成', 400);

      // 客户端可以覆盖本轮联网开关：只影响这一次请求，
      // 不再写回全局配置——否则另一台设备/另一个标签页的偏好会被悄悄改掉。
      if (typeof body.useSearch === 'boolean') {
        cfg.webSearch = body.useSearch;
      }
      // 深度思考同样可以按轮覆盖（输入框上的开关），不写回全局配置
      if (typeof body.thinking === 'boolean') {
        cfg.thinking = body.thinking;
      }

      /* SSE 头：注意必须立刻 flush，且关闭代理缓冲 */
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': browserPreview ? 'no-store, no-transform' : 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');

      // 深度模式的关键不变式: 客户端断开≠任务终止。
      // send 吞掉写错误,emit 流不会因观众离席而中断,引擎继续吃到落库。
      const send = (payload) => {
        if (res.writableEnded) return;
        try {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        } catch {
          /* 客户端已断开 */
        }
      };

      // 客户端断开后往已销毁的 socket 写会抛 ERR_STREAM_DESTROYED，
      // 这类事件失败不该影响落库，统一吞掉。
      const trySend = (payload) => {
        try {
          send(payload);
        } catch {
          /* 客户端已断开 */
        }
      };

      // 心跳，防止中间层掐断
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 15000);

      // 注意：req 的 'close' 在响应正常结束后也会触发，
      // 所以要同时看 res.writableEnded，避免把「正常收尾」误判成「用户中断」。
      const abort = new AbortController();
      req.on('close', () => {
        clearInterval(heartbeat);
        // 深度模式刻意不 abort: 锁屏/断网后 hermes 继续跑,结果落库等用户回来
        if (!res.writableEnded && !deep) abort.abort();
      });

      send({ type: 'session', sessionId: session.id, model });
      if (toolsOff && (cfg.webSearch || cfg.readUrl)) {
        send({ type: 'notice', text: 'V4 Pro 不支持联网工具，这条回答不会搜索网页' });
      }

      // 先把提问落库，前端就能拿到 id 作为分支锚点
      // 重新生成时沿用原提问节点，不再新增
      // 附件元数据：name/fileId 是必须的；image 是图片的 data URL，只用于本轮请求。
      // 不限制大小会把「一张手机照片」原样写进 sessions.json，还会在后续每一轮
      // 都被重新塞回请求体——文件会越滚越大，因此这里做两道闸。
      const MAX_INLINE_IMAGE = 1_200_000; // 约 0.9MB 原始字节
      const files = (Array.isArray(body.files) ? body.files.slice(0, 20) : [])
        .filter((f) => f && typeof f === 'object')
        .map((f) => {
          const out = { name: String(f.name || 'file').slice(0, 180) };
          if (f.fileId) out.fileId = String(f.fileId);
          if (f.purpose) out.purpose = String(f.purpose);
          if (typeof f.image === 'string' && f.image.startsWith('data:image/')) {
            if (f.image.length <= MAX_INLINE_IMAGE) out.image = f.image;
            else out.imageDropped = true;
          }
          return out;
        });
      // 落盘版附件：剥掉图片 base64（体积大、且后续轮次用 file_id 引用即可），
      // 但保持「有附件」这个事实，刷新后仍能看到附件条。
      const filesForStore = files.map((f) => {
        if (!f.image) return f;
        const { image, ...rest } = f;
        return { ...rest, imageDropped: true };
      });
      const userNode =
        regenFrom ||
        addNode(session.id, {
          parentId,
          role: 'user',
          content: text,
          files: filesForStore.length ? filesForStore : undefined,
          deep: deep || undefined,
        });
      // 提问一落库就把分支尖指向它: 否则深度任务的分钟级执行窗口里
      // leafId 还是 null,会话详情走 pathOf 什么都拿不出来——重开 app 看到空对话。
      if (!regenFrom) setLeaf(session.id, userNode?.id || null);
      if (!regenFrom) send({ type: 'user', id: userNode?.id || null, parentId: userNode?.parentId || null });
      else send({ type: 'user', id: userNode.id, parentId: userNode.parentId || null });

      if (deep) {
        // 深度轮：占锁 → hermes → 落库 → 放锁，全部交给 runDeepTurn（与工作台动作共用）。
        // 提示词：还没有活跃工作台就直接给协议；已经有了先提醒「别重画、别打补丁」再给协议。
        const active = surfaces.bySession(session.id).find((s) => s.status === 'active');
        // 脚本岛是随请求可关的（输入框旁的「交互应用」开关）：关掉后模型根本学不到
        // 这个协议——提示词层控制，已存在的岛照常渲染。缺省开。
        const openHint = body.scripts === false ? SURFACE_HINT_OPEN : SURFACE_HINT_OPEN + SURFACE_HINT_OPEN_SCRIPTS;
        const hint = !WORKBENCH_ENABLED ? ARTIFACT_HINT : active ? SURFACE_HINT_HAS + openHint : openHint;
        try {
          await runDeepTurn({
            session,
            userNode,
            prompt: text + hint,
            browserPreview,
            send: trySend,
            signal: abort.signal,
          });
        } finally {
          clearInterval(heartbeat);
          // 兜底：runDeepTurn 正常结束时锁已释放；内部异常时不能让它漏锁——
          // 否则这个会话的深度消息会永远 409（工作台动作路径有自己的释放，不受影响）
          deepRuns.delete(session.id);
          void pumpSurfaceQueue(session.id);
        }
        return res.end();
      }

      const messages = toApiMessages(session, cfg.systemPrompt, userNode.parentId || null);
      // 本轮提问带上图片 base64（只在这一次请求里），历史轮次靠 file_id
      messages.push({
        role: 'user',
        content: regenFrom ? userContent(userNode.content, userNode.files) : userContent(text, files),
      });

      let content = '';
      let reasoning = '';
      const toolLog = [];   // 前端工具卡的持久化摘要
      let annotations = null;
      let serverCalls = null;
      let streamError = null;

      let generatedTitle = '';
      const isFirstAnswer = !(getSession(session.id)?.nodes || []).some((n) => n.role === 'assistant');

      // emit 闭包把 deepseek 官方事件翻译成前端统一的事件形态
      const emitFn = (evt) => {
            if (evt.type === 'content') {
              content += evt.text;
              send({ type: 'content', text: evt.text });
            } else if (evt.type === 'reasoning') {
              reasoning += evt.text;
              send({ type: 'reasoning', text: evt.text });
            } else if (evt.type === 'annotations') {
              annotations = evt.list;
              send({ type: 'annotations', list: evt.list });
            }
            else if (evt.type === 'done') {
              if (evt.serverCalls) serverCalls = evt.serverCalls;
              if (evt.annotations) annotations = evt.annotations;
              if (evt.title) generatedTitle = evt.title;
            } else if (evt.type === 'tool_start') {
              // deepseek 官方事件带 evt.call；hermes 事件直接带 key/tool/label
              const t = evt.call
                ? describeCall(evt.call)
                : { tool: evt.tool || 'tool', label: evt.label || evt.tool || 'tool' };
              const item = {
                key: evt.key || `${evt.step}:${evt.call?.index ?? 0}`,
                tool: t.tool,
                label: t.label,
                status: 'running',
                ts: Date.now(),
              };
              toolLog.push(item);
              if (mirror) mirror.tools = toolLog.map((x) => ({ tool: x.tool, label: x.label, status: x.status }));
              send({ type: 'tool_start', key: item.key, tool: t.tool, label: t.label });
            } else if (evt.type === 'tool_result') {
              const key = evt.key || `${evt.step}:${evt.call?.index ?? 0}`;
              const item = toolLog.find((x) => x.key === key) || toolLog[toolLog.length - 1];
              const ok = evt.call?.status !== 'failed';
              const payload = {
                type: 'tool_result',
                key,
                ok,
                ms: item ? Date.now() - item.ts : 0,
                items: (evt.call?.sources || []).slice(0, 6).map((x) => ({
                  title: x.title,
                  url: x.url,
                  snippet: x.snippet,
                })),
                page: evt.call?.page
                  ? {
                      url: evt.call.page.url,
                      title: evt.call.page.title,
                      // 官方不同版本给过 chars / length / content 三种字段，
                      // 都没有就退到正文长度，实在没有才写 0
                      chars:
                        evt.call.page.chars ??
                        evt.call.page.length ??
                        (typeof evt.call.page.content === 'string'
                          ? evt.call.page.content.length
                          : 0),
                      truncated: !!evt.call.page.truncated,
                    }
                  : undefined,
                error: evt.call?.error?.code,
              };
              if (item) {
                item.status = ok ? 'ok' : 'fail';
                item.ms = payload.ms;
                if (payload.items.length) item.items = payload.items;
                if (payload.page) item.page = payload.page;
                if (payload.error) item.error = payload.error;
              }
              send(payload);
            } else if (evt.type !== 'done') {
              send(evt);
            }
      };

      try {
        const result = await runChat({
          messages,
          model,
          cfg,                     // 带上本轮覆盖过的配置（useSearch 等）
          signal: abort.signal,
          emit: emitFn,
        });
        trySend({ type: 'done', usage: result.usage, finishReason: result.finishReason });
      } catch (err) {
        streamError = err;
        trySend({
          type: 'error',
          message: err.message || '未知错误',
          aborted: !!err.aborted,
        });
      } finally {
        clearInterval(heartbeat);
      }

      // 助手回答挂到刚才那条提问下面，并把「当前分支」移到新回答。
      // 注意：setLeaf 必须在 send 之前完成——客户端中途断开时 send 会抛，
      // 一旦跳过 setLeaf，会话就会停在「有节点但 leafId 为空」的坏状态，
      // 前端刷新后拿到的就是一份空对话。
      // 用户中途点「停止」时 content 里已经有部分文字，也要落库，
      // 否则刷新后这段回答凭空消失（aborted 只表示没说完）。
      const abortedWithText = !!streamError?.aborted && content.trim().length > 0;
      if ((!streamError || abortedWithText) && content.trim() && userNode) {
        const assistantNode = addNode(session.id, {
          parentId: userNode.id,   // 重新生成时 userNode 就是原来那条提问
          role: 'assistant',
          content,
          reasoning: reasoning || undefined,
          model,
          annotations: annotations || undefined,
          serverCalls: serverCalls || undefined,
          tools: toolLog.length
            ? toolLog.map((t) => ({
                tool: t.tool,
                label: t.label,
                status: t.status,
                items: t.items,
                page: t.page,
                error: t.error,
                ms: t.ms,
              }))
            : undefined,
        });
        setLeaf(session.id, assistantNode?.id || userNode.id);
        if (generatedTitle && isFirstAnswer) {
          updateSession(session.id, { title: generatedTitle });
        }
        trySend({ type: 'end', assistantId: assistantNode?.id || null });
        trySend({ type: 'title', title: getSession(session.id)?.title || '新对话' });
      } else {
        // 中止/失败：提问已经落库了，分支停在这条提问上，重试时可以复用它
        if (userNode) setLeaf(session.id, userNode.id);
        trySend({ type: 'end', assistantId: null });
      }

      return res.end();
    }

    if (pathname === '/api/health') {
      const cfg = getConfig();
      return json(res, 200, {
        ok: true,
        hasKey: !!cfg.apiKey,
        webSearch: cfg.webSearch,
        node: process.version,
      });
    }

    /* ---------- 静态文件 ---------- */
    if (method === 'GET' || method === 'HEAD') {
      return serveStatic(req, res, pathname);
    }

    res.writeHead(405).end('Method Not Allowed');
  } catch (err) {
    if (res.headersSent) {
      // SSE 已经开始，只能补一个错误事件再收尾
      try {
        res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`);
        res.write('data: {"type":"end"}\n\n');
        res.end();
      } catch {
        /* ignore */
      }
      return;
    }
    const known = err.isUserError || err instanceof SurfaceError;
    const status = known ? err.status || 400 : 500;
    if (!known) console.error('[server]', err);
    const body = { error: err.message || '服务器内部错误' };
    // 工作台冲突/归档时把最新快照一并带回，前端不用再发一次请求
    if (err.stale) body.stale = err.stale;
    if (err.snapshot) body.snapshot = err.snapshot;
    json(res, status, body);
  }
});

/* 退出前把防抖中的会话写盘，避免最后 200ms 的改动丢失 */
let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    flush();
  } catch {
    /* 尽力而为 */
  }
  console.log(`\n[server] 收到 ${sig}，会话已落盘，退出`);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(PORT, HOST, () => {
  const cfg = getConfig();
  console.log(`\n  🐋 DeepSeek 聊天机器人已启动`);
  console.log(`  ➜  http://localhost:${server.address().port}`);
  console.log(`  ➜  API Key: ${cfg.apiKey ? '已配置' : '未配置（打开页面后点右上角「设置」填写）'}`);
  console.log(`  ➜  联网搜索: ${cfg.webSearch ? '开启' : '关闭'}\n`);
});
