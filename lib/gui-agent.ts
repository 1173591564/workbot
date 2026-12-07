/**
 * Generative UI v2 · GUI Synthesizer 子代理（GENUI-Harness 双 Agent 的「画界面」专职代理）。
 *
 * 职责分离：
 *   - Hermes（Tool Agent）专注搜索、读网页、代码/工具推理，最终产出结构化 `ui-brief`（data × ambiguities）；
 *   - 本模块接收 `ui-brief`（或 L1 纯视图动作），调用轻量快速的 DeepSeek 流式接口（默认 deepseek-flash，
 *     可通过 GUI_AGENT_MODEL 切换），以 NDJSON 原子指令流实时喂给 SurfaceStreamCompiler，
 *     让前端边编译边生长、全程展示 Live Build Trace，且 80%+ 交互用 Zero-Script Reactive DAG 完成。
 */
import { errorMessage, isAbortError } from './errors.js';
import { getConfig } from './config.js';
import {
  SurfaceStreamCompiler,
  type CompileCreateResult,
  type CompilePatchResult,
  type CompilerEmit,
} from './surface-compiler.js';
import type { Surface, SurfaceAction, UiBrief, Usage } from './types.js';
import { normalizeUsage } from './token-budget.js';

const GUI_TIMEOUT_MS = 60_000;
const UI_BRIEF_OPEN = /^ {0,3}```ui-brief[ \t]*\r?$/m;
const FENCE_CLOSE = /^ {0,3}`{3,}[ \t]*$/m;

const isPlainObject = (v: unknown): v is Record<string, any> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export function guiAgentModel(): string {
  return (process.env.GUI_AGENT_MODEL || 'deepseek-flash').trim() || 'deepseek-flash';
}

function guiAgentEndpoint(baseUrl: string): string {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  return `${base}/chat/completions`;
}

/**
 * 从 Hermes 最终回复里剥离 ```ui-brief 围栏并做结构校验。
 * 返回 null 表示本轮不含 ui-brief（普通文字回答或旧格式围栏）。
 */
export function extractUiBrief(text: string): {
  content: string;
  brief?: UiBrief;
  rawJson?: string;
  error?: string;
} | null {
  if (typeof text !== 'string') return null;
  const open = UI_BRIEF_OPEN.exec(text);
  if (!open) return null;

  const before = text.slice(0, open.index);
  const afterOpenIdx = open.index + open[0].length;
  const rest = text.slice(afterOpenIdx).replace(/^\r?\n/, '');
  const close = FENCE_CLOSE.exec(rest);
  const rawJson = (close ? rest.slice(0, close.index) : rest).trim();
  const after = close ? rest.slice(close.index + close[0].length) : '';
  const content = [before.trimEnd(), after.trimStart()].filter(Boolean).join('\n\n').trim();

  if (!rawJson) return { content, error: 'ui-brief 围栏为空' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { content, rawJson, error: 'ui-brief JSON 解析失败' };
  }
  if (!isPlainObject(parsed)) {
    return { content, rawJson, error: 'ui-brief 根对象必须是 JSON Object' };
  }
  const title = typeof parsed.title === 'string' && parsed.title.trim()
    ? parsed.title.trim().slice(0, 80)
    : '交互工作台';
  const goal = typeof parsed.goal === 'string' && parsed.goal.trim()
    ? parsed.goal.trim().slice(0, 400)
    : title;
  const ambiguities = Array.isArray(parsed.ambiguities)
    ? parsed.ambiguities.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((s) => s.trim().slice(0, 120)).slice(0, 10)
    : [];
  const data = isPlainObject(parsed.data) ? parsed.data : {};
  const preferredActions = Array.isArray(parsed.preferredActions)
    ? parsed.preferredActions
        .filter((a): a is Record<string, any> => isPlainObject(a) && typeof a.action === 'string' && typeof a.label === 'string')
        .map((a) => ({
          action: a.action.trim(),
          label: a.label.trim().slice(0, 80),
          scope: a.scope === 'ui_only' ? 'ui_only' as const : 'research' as const,
        }))
        .slice(0, 8)
    : [];

  return {
    content,
    rawJson,
    brief: {
      title,
      goal,
      ambiguities,
      data,
      preferredActions,
      patchMode: parsed.patchMode === true,
    },
  };
}

/** GUI Synthesizer 的系统提示词：专精 NDJSON 流式编译 + 零脚本 Reactive DAG */
export function buildGuiSystemPrompt({ mode, allowScripts = true }: { mode: 'create' | 'patch'; allowScripts?: boolean }): string {
  const scriptBlock = allowScripts
    ? `\n- 仅当存在无法用声明式组件+计算图表达的强图形/自定义画布时，才可使用 Script：{"id","type":"Script","title"?,"height"?:320,"code":"...","edits":[...],"reads":[...],"actions"?:{...}}。普通筛选、排序、加权、进度、指标严禁使用 Script。`
    : `\n- 本轮禁用 Script 组件：严禁输出 type="Script"，全部使用声明式组件与 Reactive DAG。`;

  const modeRules = mode === 'create'
    ? `你的任务是把上游调研 Agent 交付的 ui-brief（真实结构化数据 + 待决策歧义）实时编译为交互式工作台。
严格按以下顺序逐行输出 NDJSON（每行一条合法 JSON，不加 Markdown 代码围栏、不加任何解释文字）：
1. {"op":"meta","title":"工作台标题","ambiguities":["歧义1","歧义2"]}
2. {"op":"step","label":"简短语义步骤","detail":"可选补充"}（可在关键阶段穿插 2-4 条，向用户展示你如何搭建界面）
3. 必须先输出 root 布局组件（可前向引用子组件 id，前端会立刻呈现骨架占位）：
   {"op":"component","value":{"id":"root","type":"Column","children":["kpiRow","controls","tbl","actions"]}}
4. 按视觉层次依次输出容器、交互控件（紧扣 ambiguities）、数据视图与动作按钮。
5. 注入初始筛选状态与真实数据（用 {"op":"data","path":"/filters","value":{...}} 和 {"op":"data","path":"/items","value":[...]} 或分批 {"op":"data_append","path":"/items","items":[...]}）。所有真实数据必须原样来自 brief.data，严禁编造或篡改数字。
6. 输出零脚本响应式计算图 {"op":"compute","path":"/derived/...","expr":{...}}，让用户拖动滑块/点标签时在本地毫秒级重算 Metric / Bar / Table / visibleWhen。
7. 末尾输出 {"op":"done"}。`
    : `你的任务是对已有工作台执行局部增量更新（Patch 模式）。
严格按 NDJSON 逐行输出（每行一条合法 JSON，不加 Markdown 代码围栏、不加任何解释文字）：
- 只能修改已存在的 data 路径（{"op":"data","path":"/已有路径","value":新值} 或 {"op":"data_append","path":"/已有数组路径","items":[...]}），不要凭空创造未绑定的顶层孤立路径；若需新增数组字段或新视图，可同时更新/新增 component 与 compute。
- 更新组件用 {"op":"component","value":{完整组件定义}}（同 id 原地替换，新增组件需挂进某父组件的 children）；删除冗余组件用 {"op":"remove","id":"组件id"}（不能删 root）。
- 更新派生计算用 {"op":"compute","path":"/derived/...","expr":{...}}。
- 穿插 1-2 条 {"op":"step","label":"..."} 说明正在改什么，最后输出 {"op":"done"}。`;

  return `你是 Workbot 的专职 GUI Synthesizer（界面编译子代理）。
${modeRules}

可用组件目录（必须严格遵守字段名）：
布局：
- Column / Row: {"id","type":"Column"|"Row","children":[id...],"visibleWhen"?:规则}
- Card: {"id","type":"Card","title"?,"children":[id...],"visibleWhen"?:规则}
- Divider: {"id","type":"Divider"}
展示：
- Heading / Text: {"id","type":"Heading"|"Text","text":字符串|{"path":"/a"},"visibleWhen"?:规则}
- Badge: {"id","type":"Badge","text":字符串|{"path":"/a"},"tone"?:"info"|"ok"|"warn"}
- Metric: {"id","type":"Metric","label":"标签","value":字符串|数字|{"path":"/derived/count"},"unit"?:"元","delta"?:{"path":"/derived/delta"},"tone"?:"info"|"ok"|"warn"}
- Bar: {"id","type":"Bar","label":"标签","value":数字|{"path":"/derived/used"},"max"?:数字|{"path":"/filters/maxBudget"},"display"?:{"path":"/derived/pctText"},"tone"?:"info"|"ok"|"warn"}
  （注意：Badge/Metric/Bar 的 tone 只能是字面量 "info"|"ok"|"warn"，不可传 {"path":...}；需按条件变色请用 visibleWhen 控制两个不同 tone 的组件）
- Table: {"id","type":"Table","columns":[{"key":"列键","label":"列名"}],"rows":{"path":"/derived/matched"}}
交互控件（bind 必须是非 /derived/ 的 JSON Pointer，且必须在 data 中给出初值）：
- Slider: {"id","type":"Slider","label":"预算上限","bind":"/filters/maxBudget","min":100,"max":1000,"step":50,"unit"?:"元"}
- TagFilter: {"id","type":"TagFilter","label":"特色标签","bind":"/filters/tags","mode"?:"multi"|"single","options":[{"value":"v","label":"展示名"}]}
- Select / Choice: {"id","type":"Select"|"Choice","label":"排序","bind":"/filters/sortBy","options":[{"value":"v","label":"展示名"}]}
- Checkbox: {"id","type":"Checkbox","label":"仅看有房","bind":"/filters/onlyAvail"}
- TextField / TextArea: {"id","type":"TextField"|"TextArea","label":"备注","bind":"/notes/a","placeholder"?}
动作按钮：
- Button: {"id","type":"Button","label":"按钮文字","action":"snake_case","scope":"ui_only"|"research","variant"?:"primary"|"secondary"|"danger","context"?:{"键":{"path":"/derived/..."}}}
  · 纯改视图/增删筛选器/切换展示形态的按钮标 "scope":"ui_only"（1-3 秒直达本地 UI 重排）；
  · 需要查外部新数据/深入规划/改写内容的按钮标 "scope":"research"（回流给调研 Agent）。${scriptBlock}

零脚本响应式计算图（compute，路径必须以 /derived/ 开头，无环）：
- 引用：{"op":"ref","path":"/filters/maxBudget"}、当前条目字段 {"op":"item","key":"price"}、常量 {"op":"lit","value":0}
- 集合：
  · filter: {"op":"filter","input":{"op":"ref","path":"/items"},"where":{"op":"and","args":[...]}}
  · sort: {"op":"sort","input":{...},"by":"price"或{"op":"ref","path":"/filters/sortBy"},"dir":"asc"|"desc"}
  · slice: {"op":"slice","input":{...},"start":0,"end":10}
  · count: {"op":"count","input":{"op":"ref","path":"/derived/matched"}}
  · sum / avg / min / max: {"op":"avg","input":{"op":"ref","path":"/derived/matched"},"key":"price"}
- 比较与逻辑：eq / neq / lt / lte / gt / gte / in / includes / includesAll / contains（均用 "args":[a,b]）、and / or（"args":[...]）、not（"arg":e）、if（"cond","then","else"）
- 算术与格式化：add / sub / mul / div（"args":[a,b]）、round（"args":[expr, 0]）、clamp（"args":[expr,min,max]）、fmt（"template":"已选 {0} 项","args":[expr]）
- visibleWhen 规则：{"path":"/derived/count","eq":0} 或 {"path":"/derived/matched","truthy":false} 或 {"path":"/filters/mode","in":["a","b"]}

硬性约束：
- 只输出纯 NDJSON，每条 JSON 严格占一行（单条内禁止换行），绝对不要输出 \`\`\` 代码块标记或解释性段落！
- 所有 Slider/TagFilter/Select/Choice/Checkbox 的 bind 路径必须被至少一条 compute 表达式引用，确保用户调节任意控件都能实时驱动 /derived/* 变化。
- 复杂计算拆成多个浅层节点（如先 /derived/filtered 过滤，再 /derived/matched 排序），单条表达式嵌套不超过 6 层；ref 引用派生路径时只写完整键名（如 /derived/matched），不要写 /derived/matched/0/name 子路径。
- Button.context 与组件中引用的每一个 /derived/... 路径都必须在 compute 中实际定义，不留悬空引用；每个组件都必须挂在 root 可达的 children 链中。
- 禁止收集密码/验证码/令牌等敏感凭据。
- 组件总数 ≤ 60，嵌套深度 ≤ 8，计算节点 ≤ 32。`;
}

function buildCreateUserMessage(brief: UiBrief, userPrompt: string, proseSummary: string): string {
  return [
    `用户原始诉求：${userPrompt.slice(0, 800)}`,
    proseSummary ? `调研摘要（已在聊天正文展示，工作台不要大段重复文字）：${proseSummary.slice(0, 800)}` : '',
    '上游调研 Agent 移交的 ui-brief（严格基于其中的 data 构造面板）：',
    JSON.stringify(brief),
  ].filter(Boolean).join('\n\n');
}

function buildPatchUserMessage({
  baseSurface,
  brief,
  actionRequest,
  proseSummary,
}: {
  baseSurface: Surface;
  brief?: UiBrief;
  actionRequest?: { action: SurfaceAction; drafts: { path: string; value: unknown }[]; payload?: unknown };
  proseSummary?: string;
}): string {
  const parts: string[] = [
    `当前工作台标题：「${baseSurface.title}」（版本 r${baseSurface.revision}）`,
    `现有组件：\n${JSON.stringify(baseSurface.components)}`,
    `现有数据：\n${JSON.stringify(baseSurface.data).slice(0, 16_000)}`,
  ];
  if (baseSurface.computed && Object.keys(baseSurface.computed).length) {
    parts.push(`现有计算图：\n${JSON.stringify(baseSurface.computed)}`);
  }
  if (actionRequest) {
    parts.push(`用户点击的动作：${actionRequest.action.name}，参数：${JSON.stringify(actionRequest.action.context || {})}`);
    if (actionRequest.payload !== undefined) parts.push(`动作附带载荷：${JSON.stringify(actionRequest.payload)}`);
    if (actionRequest.drafts?.length) parts.push(`用户当前本地草稿：${JSON.stringify(actionRequest.drafts)}`);
  }
  if (proseSummary) parts.push(`调研补充结论：${proseSummary.slice(0, 800)}`);
  if (brief) parts.push(`上游移交的增量 ui-brief：\n${JSON.stringify(brief)}`);
  parts.push('请输出精准的 NDJSON 增量补丁指令流（以 {"op":"done"} 结束）。');
  return parts.join('\n\n');
}

/**
 * 调用 GUI Synthesizer 子代理流式生成工作台（create 或 patch），
 * 边吐 token 边通过 SurfaceStreamCompiler 向前端推 surface_start / surface_op / surface_trace。
 */
export async function synthesizeSurfaceStream(opts: {
  mode: 'create' | 'patch';
  brief?: UiBrief;
  userPrompt?: string;
  proseSummary?: string;
  baseSurface?: Surface | null;
  actionRequest?: { action: SurfaceAction; drafts: { path: string; value: unknown }[]; payload?: unknown };
  allowScripts?: boolean;
  model?: string;
  signal?: AbortSignal;
  emit?: CompilerEmit;
  streamId?: string;
}): Promise<(CompileCreateResult | CompilePatchResult) & { usage?: Usage | null; model?: string }> {
  const cfg = getConfig();
  const apiKey = (process.env.GUI_AGENT_API_KEY || cfg.apiKey || '').trim();
  const baseUrl = (process.env.GUI_AGENT_BASE_URL || cfg.baseUrl || 'https://api.deepseek.com').trim();
  const model = opts.model || guiAgentModel();

  const compiler = new SurfaceStreamCompiler({
    mode: opts.mode,
    baseSurface: opts.baseSurface || null,
    surfaceId: opts.baseSurface?.id,
    title: opts.brief?.title || opts.baseSurface?.title,
    streamId: opts.streamId,
    emit: opts.emit,
  });
  compiler.start(opts.brief?.title || opts.baseSurface?.title);

  if (!apiKey) {
    const res = compiler.finalize();
    res.ok = false;
    res.errors = ['未配置 DeepSeek API Key，无法启动界面编译子代理'];
    return res;
  }

  const systemPrompt = buildGuiSystemPrompt({ mode: opts.mode, allowScripts: opts.allowScripts !== false });
  const userMessage = opts.mode === 'create'
    ? buildCreateUserMessage(opts.brief!, opts.userPrompt || '', opts.proseSummary || '')
    : buildPatchUserMessage({
        baseSurface: opts.baseSurface!,
        brief: opts.brief,
        actionRequest: opts.actionRequest,
        proseSummary: opts.proseSummary,
      });

  const body = {
    model,
    stream: true,
    stream_options: { include_usage: true },
    thinking: { type: 'disabled' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ],
  };

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), GUI_TIMEOUT_MS);
  const onAbort = () => ctl.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) ctl.abort();

  try {
    const res = await fetch(guiAgentEndpoint(baseUrl), {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      const compiled = compiler.finalize();
      compiled.ok = false;
      compiled.errors = [`界面编译子代理返回 HTTP ${res.status}${raw ? `：${raw.slice(0, 180)}` : ''}`];
      return compiled;
    }
    if (!res.body) {
      const compiled = compiler.finalize();
      compiled.ok = false;
      compiled.errors = ['界面编译子代理响应流为空'];
      return compiled;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    let sawDone = false;
    let finishReason = '';
    let usage: Usage | null = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const lines = sseBuf.split(/\r?\n/);
      sseBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') {
          sawDone = true;
          continue;
        }
        let chunk: any;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }
        if (chunk?.usage) usage = normalizeUsage(chunk.usage);
        const choice = chunk?.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = String(choice.finish_reason);
        const delta = choice.delta?.content;
        if (typeof delta === 'string' && delta) {
          compiler.feed(delta);
        }
      }
    }

    const compiled = Object.assign(compiler.finalize(), { usage, model });
    if (!sawDone && !finishReason && !compiled.ok) {
      compiled.errors.push('界面编译流在未收到结束信号前意外中断');
    }
    return compiled;
  } catch (err) {
    const compiled = compiler.finalize();
    compiled.ok = false;
    const msg = isAbortError(err)
      ? (opts.signal?.aborted ? '界面构建已取消' : `界面编译超时（${GUI_TIMEOUT_MS / 1000}s）`)
      : `界面编译失败：${errorMessage(err)}`;
    compiled.errors = [msg];
    return compiled;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
