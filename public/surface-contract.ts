/**
 * 工作台（surface）协议 —— 服务端与浏览器共用的纯函数。
 *
 * 约定（设计讨论见 https://github.com/1173591564/workbot/issues/1）：
 *   - 模型在最终回复的 ```surface 围栏里交付 JSON：首轮是完整工作台，动作轮是补丁。
 *   - 组件是扁平数组，靠 id 互相引用；输入类组件用 bind 绑定到 data 的 JSON Pointer 路径。
 *   - 路径就是「稳定字段 ID」：草稿、冲突、过期判断全部按路径做。
 *   - 这里只有纯函数，不碰 DOM / fs，浏览器和 Node 都能直接 import。
 */

export const SURFACE_FENCE = /^```surface[ \t]*\r?$/m;
export const MAX_SURFACE_LENGTH = 60_000;

export const LIMITS = Object.freeze({
  components: 60,      // 组件总数
  depth: 8,            // 组件树深度
  buttons: 20,         // 按钮总数
  dataBytes: 200_000,  // data 序列化后的字节数
  dataDepth: 6,
  dataArray: 500,
  dataKeys: 200,
  text: 20_000,        // data 里单个字符串的长度
  propText: 2_000,     // 组件里静态文案的长度
  options: 50,
  columns: 12,
  contextKeys: 12,
  contextText: 500,
  patchPaths: 40,
  patchComponents: 30,
  drafts: 60,
  scripts: 4,          // 单个工作台里的脚本岛上限
  scriptCode: 30_000,  // 脚本源码长度
  scriptEdits: 12,     // 单个脚本可写的路径数
  scriptReads: 24,     // 单个脚本可声明的读取路径数
  scriptActions: 6,    // 单个脚本可声明的动作数
  payloadBytes: 4_000, // 脚本动作的 payload 序列化体积
  computed: 32,        // 单个工作台里的响应式计算节点上限
  exprNodes: 64,       // 单条计算表达式 AST 节点上限
  exprDepth: 8,        // 单条计算表达式最大嵌套深度
  evalSteps: 5_000,    // 单次全图求值操作步数上限（防 DoS）
  tagFilterSelected: 50,
});

export const DERIVED_PREFIX = '/derived/';

/** 合法的派生路径：必须位于 /derived/ 命名空间且通过 RFC 6901 指针校验 */
export function isDerivedPath(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith(DERIVED_PREFIX) && parsePath(path) !== null;
}

/** 保留给计算图的命名空间：输入 bind、脚本 edits 与补丁 data 均不得写入 */
export function isReservedDerived(path: unknown): boolean {
  return typeof path === 'string' && (path === '/derived' || path.startsWith(DERIVED_PREFIX));
}

export interface VisibleWhenRule {
  path: string;
  truthy?: boolean;
  eq?: string | number | boolean | null;
  neq?: string | number | boolean | null;
}

/**
 * 落库工作台在协议层的最小形状：服务端 Surface 与客户端快照都有这几项。
 * components 是模型产出的动态 JSON，除 id/type 外不钉死。
 */
export interface SurfaceLike {
  data: any;
  computed?: Record<string, any> | null;
  fieldRev?: Record<string, number>;
  components: {
    id: string;
    type?: string;
    bind?: string;
    action?: string;
    context?: Record<string, unknown>;
    actions?: Record<string, unknown>;
    edits?: string[];
    [k: string]: any;
  }[];
}
/** 一个路径上的未提交草稿（baseRev 是草稿基于的字段版本） */
export interface SurfaceDraft { value: any; baseRev: number; conflict?: { value: any; rev: number } }

export const COMPONENT_TYPES = Object.freeze([
  'Column', 'Row', 'Card',
  'Heading', 'Text', 'Badge', 'Divider', 'Table', 'Metric', 'Bar',
  'TextField', 'TextArea', 'Select', 'Checkbox', 'Choice', 'Slider', 'TagFilter',
  'Button', 'Script',
]);
const TYPE_SET = new Set(COMPONENT_TYPES);
export const INPUT_TYPES = new Set(['TextField', 'TextArea', 'Select', 'Checkbox', 'Choice', 'Slider', 'TagFilter']);

const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const ACTION_RE = /^[a-z][a-z0-9_]{0,47}$/;
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const INDEX_RE = /^(0|[1-9]\d*)$/;
const PATH_RE = /^\/(?:[^/]*)(?:\/[^/]*)*$/;
const EVENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// 工作台不收集凭据：标签/提示里出现这些词就整份拒绝
const SENSITIVE_RE = /密码|口令|验证码|动态码|校验码|令牌|密钥|password|passcode|one[-\s]?time|otp\b|token|secret|api[\s_-]?key|cvv/i;

/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

const isPlainObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const literalText = (v: unknown, max: number = LIMITS.propText): boolean => typeof v === 'string' && v.length <= max;
/** 只有一个 path 键的对象：{"path": "/a"} */
export const isPathRef = (v: unknown): v is { path: string } => isPlainObject(v) && Object.keys(v).length === 1 && parsePath(v.path) !== null;

/** JSON Pointer → 键数组；非法路径（空键、原型链键）返回 null */
export function parsePath(path: unknown): string[] | null {
  if (typeof path !== 'string' || path.length > 200 || !PATH_RE.test(path)) return null;
  const raw = path.split('/').slice(1);
  // 裸 ~（不是 ~0/~1 的转义）按 RFC 6901 是非法指针。放行它就等于承认
  // 「/a~b」和规范写法「/a~0b」指向同一个键、却是两个不同的字符串身份——
  // fieldRev / drafts / edits 全按字符串比对，一字段两身份就是静默的版本错位。
  if (raw.some((seg) => /~(?![01])/.test(seg))) return null;
  const keys = raw.map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  return keys.some((k) => !k || FORBIDDEN_KEYS.has(k)) ? null : keys;
}

export function getPath(data: any, path: unknown): any {
  const keys = parsePath(path);
  if (!keys) return undefined;
  let cur = data;
  for (const k of keys) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur) && !INDEX_RE.test(k)) return undefined;
    cur = cur[k];
  }
  return cur;
}

/** 写入已存在的容器；父级不存在或数组下标越界返回 false（不创建中间层，避免模型凭空造结构） */
export function setPath(data: any, path: unknown, value: unknown): boolean {
  const keys = parsePath(path);
  if (!keys || !keys.length) return false;
  let cur = data;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (cur === null || typeof cur !== 'object') return false;
    cur = cur[keys[i]];
  }
  if (cur === null || typeof cur !== 'object') return false;
  const last = keys[keys.length - 1];
  if (Array.isArray(cur)) {
    if (!INDEX_RE.test(last) || Number(last) > cur.length) return false;
  }
  cur[last] = value;
  return true;
}

/** 路径不存在且父级存在时补一个默认值；返回是否新建 */
export function ensurePath(data: any, path: unknown, value: unknown): boolean {
  if (getPath(data, path) !== undefined) return false;
  const keys = parsePath(path);
  if (!keys || !keys.length) return false;
  let cur = data;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (cur === null || typeof cur !== 'object') return false;
    cur = cur[keys[i]];
  }
  if (cur === null || typeof cur !== 'object') return false;
  const last = keys[keys.length - 1];
  if (Array.isArray(cur) && (!INDEX_RE.test(last) || Number(last) > cur.length)) return false;
  cur[last] = value;
  return true;
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const arrA = a as unknown[];
    const arrB = b as unknown[];
    return arrA.length === arrB.length && arrA.every((v, i) => deepEqual(v, arrB[i]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const ka = Object.keys(objA);
  const kb = Object.keys(objB);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(objB, k) && deepEqual(objA[k], objB[k]));
}

/** data 里的值：字符串 / 有限数字 / 布尔 / null / 数组 / 对象；限制体积与深度 */
export function validValue(v: unknown, depth = 0): boolean {
  if (v === null) return true;
  const t = typeof v;
  if (t === 'string') return (v as string).length <= LIMITS.text;
  if (t === 'boolean') return true;
  if (t === 'number') return Number.isFinite(v);
  if (t !== 'object' || depth >= LIMITS.dataDepth) return false;
  if (Array.isArray(v)) return v.length <= LIMITS.dataArray && v.every((x) => validValue(x, depth + 1));
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  return keys.length <= LIMITS.dataKeys && keys.every((k) => !FORBIDDEN_KEYS.has(k) && validValue(obj[k], depth + 1));
}

/** 展示用：把任意 JSON 值转成纯文本 */
export function formatValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

/* ------------------------------------------------------------------ */
/* 围栏解析                                                             */
/* ------------------------------------------------------------------ */

/**
 * 从最终回复里取出 ```surface 围栏。
 * 返回 { json, content }（content 已去掉围栏）；没有围栏返回 null；
 * 围栏有问题（多个 / 不是 JSON / 超长）时返回 { json: null, content, error }——围栏照样摘掉，不把坏 JSON 甩给用户。
 */
export function splitSurface(content: string): { json: string | null; content: string; error?: string } {
  let open;
  const found = [];
  for (const marker of content.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const [line, fence, info] = marker;
    if (!open) {
      open = { start: marker.index, body: marker.index + line.length, fence, surface: SURFACE_FENCE.test(line) };
    } else if (fence[0] === open.fence[0] && fence.length >= open.fence.length && !info.trim()) {
      if (open.surface) {
        found.push({ json: content.slice(open.body, marker.index).trim(), start: open.start, end: marker.index + line.length });
      }
      open = null;
    }
  }
  if (!found.length) return null;

  const pieces = [];
  let cursor = 0;
  for (const f of found) {
    pieces.push(content.slice(cursor, f.start));
    cursor = f.end;
  }
  pieces.push(content.slice(cursor));
  const stripped = pieces.map((s) => s.trim()).filter(Boolean).join('\n\n');

  if (found.length > 1) return { json: null, content: stripped, error: '一次回复只能有一个工作台' };
  const [only] = found;
  if (!only.json.startsWith('{')) return { json: null, content: stripped, error: '工作台内容不是 JSON 对象' };
  if (only.json.length > MAX_SURFACE_LENGTH) return { json: null, content: stripped, error: '工作台内容超过长度上限' };
  return { json: only.json, content: stripped };
}

/* ------------------------------------------------------------------ */
/* 组件                                                                 */
/* ------------------------------------------------------------------ */

function normalizeOptions(v: unknown): { path: string } | { value: string; label: string }[] | null {
  if (isPathRef(v)) return { path: v.path };
  if (!Array.isArray(v) || !v.length || v.length > LIMITS.options) return null;
  const seen = new Set();
  const out = [];
  for (const o of v) {
    if (!isPlainObject(o) || !literalText(o.value, 100) || !literalText(o.label, 200) || seen.has(o.value)) return null;
    seen.add(o.value);
    out.push({ value: o.value, label: o.label });
  }
  return out;
}

function normalizeContext(v: unknown): Record<string, unknown> | null | undefined {
  if (v === undefined) return undefined;
  if (!isPlainObject(v)) return null;
  const keys = Object.keys(v);
  if (keys.length > LIMITS.contextKeys) return null;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (!KEY_RE.test(k)) return null;
    const val = v[k];
    if (isPathRef(val)) out[k] = { path: val.path };
    else if (val === null || typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val)) || literalText(val, LIMITS.contextText)) out[k] = val;
    else return null;
  }
  return out;
}

const isSensitive = (c: { label?: unknown; placeholder?: unknown; hint?: unknown; [k: string]: unknown }) =>
  SENSITIVE_RE.test([c.label, c.placeholder, c.hint].filter(Boolean).join(' '));
const textOrPath = (v: unknown) => literalText(v) || isPathRef(v);
const finiteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numberOrPath = (v: unknown) => finiteNumber(v) || isPathRef(v);
const primitiveScalar = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === 'boolean' || finiteNumber(v) || literalText(v, LIMITS.contextText);

function normalizeVisibleWhen(raw: unknown): VisibleWhenRule | null | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw) || typeof raw.path !== 'string' || !parsePath(raw.path)) return null;
  const out: VisibleWhenRule = { path: raw.path };
  if (raw.truthy !== undefined) {
    if (typeof raw.truthy !== 'boolean') return null;
    out.truthy = raw.truthy;
  }
  if (raw.eq !== undefined) {
    if (!primitiveScalar(raw.eq)) return null;
    out.eq = raw.eq;
  }
  if (raw.neq !== undefined) {
    if (!primitiveScalar(raw.neq)) return null;
    out.neq = raw.neq;
  }
  return out;
}

/** 计算声明式条件显隐规则（空数组按 falsy 处理，方便表达「无匹配项时显示提示」） */
export function evalVisibleWhen(rule: VisibleWhenRule | null | undefined, data: unknown): boolean {
  if (!rule) return true;
  const val = getPath(data, rule.path);
  if (rule.eq !== undefined) return deepEqual(val, rule.eq);
  if (rule.neq !== undefined) return !deepEqual(val, rule.neq);
  const truthy = Array.isArray(val) ? val.length > 0 : Boolean(val);
  return rule.truthy === false ? !truthy : truthy;
}

function childIds(raw: { children?: unknown }): string[] | null {
  if (!Array.isArray(raw.children)) return null;
  const list = [...new Set((raw.children as unknown[]).filter((x) => typeof x === 'string' && ID_RE.test(x) as boolean))] as string[];
  return list.length ? list.slice(0, LIMITS.components) : null;
}

/** 校验并规范化单个组件；非法返回 null（调用方决定丢弃还是报错） */
export function normalizeComponent(raw: unknown): { id: string; type: string; [k: string]: any } | null {
  if (!isPlainObject(raw)) return null;
  const { id, type } = raw;
  if (typeof id !== 'string' || !ID_RE.test(id) || typeof type !== 'string' || !TYPE_SET.has(type)) return null;
  const vis = normalizeVisibleWhen(raw.visibleWhen);
  if (vis === null) return null;
  const c: { id: string; type: string; [k: string]: any } = { id, type };
  if (vis) c.visibleWhen = vis;

  switch (type) {
    case 'Column':
    case 'Row': {
      const kids = childIds(raw);
      if (!kids) return null;
      c.children = kids;
      return c;
    }
    case 'Card': {
      const kids = childIds(raw);
      if (!kids) return null;
      c.children = kids;
      if (raw.title !== undefined) {
        if (!literalText(raw.title, 200)) return null;
        c.title = raw.title;
      }
      return c;
    }
    case 'Heading':
    case 'Text': {
      if (!textOrPath(raw.text)) return null;
      c.text = raw.text;
      return c;
    }
    case 'Badge': {
      if (!textOrPath(raw.text)) return null;
      c.text = raw.text;
      if (raw.tone !== undefined) {
        if (!['info', 'ok', 'warn'].includes(raw.tone)) return null;
        c.tone = raw.tone;
      }
      return c;
    }
    case 'Metric': {
      if (!textOrPath(raw.label)) return null;
      if (!textOrPath(raw.value) && !finiteNumber(raw.value)) return null;
      c.label = raw.label;
      c.value = raw.value;
      if (raw.unit !== undefined) {
        if (!literalText(raw.unit, 24)) return null;
        c.unit = raw.unit;
      }
      if (raw.delta !== undefined) {
        if (!textOrPath(raw.delta)) return null;
        c.delta = raw.delta;
      }
      if (raw.tone !== undefined) {
        if (!['info', 'ok', 'warn'].includes(raw.tone)) return null;
        c.tone = raw.tone;
      }
      return c;
    }
    case 'Bar': {
      if (!textOrPath(raw.label)) return null;
      if (!numberOrPath(raw.value)) return null;
      c.label = raw.label;
      c.value = raw.value;
      if (raw.max !== undefined) {
        if (isPathRef(raw.max)) c.max = { path: raw.max.path };
        else if (finiteNumber(raw.max) && raw.max > 0) c.max = raw.max;
        else return null;
      } else {
        c.max = 100;
      }
      if (raw.display !== undefined) {
        if (!textOrPath(raw.display)) return null;
        c.display = raw.display;
      }
      if (raw.tone !== undefined) {
        if (!['info', 'ok', 'warn'].includes(raw.tone)) return null;
        c.tone = raw.tone;
      }
      return c;
    }
    case 'Divider':
      return c;
    case 'Table': {
      if (!Array.isArray(raw.columns) || !raw.columns.length || raw.columns.length > LIMITS.columns) return null;
      const cols = [];
      for (const col of raw.columns) {
        if (!isPlainObject(col) || typeof col.key !== 'string' || !KEY_RE.test(col.key) || !literalText(col.label, 200)) return null;
        cols.push({ key: col.key, label: col.label });
      }
      if (!isPathRef(raw.rows)) return null;
      c.columns = cols;
      c.rows = { path: raw.rows.path };
      return c;
    }
    case 'Slider': {
      if (!literalText(raw.label, 200) || typeof raw.bind !== 'string' || !parsePath(raw.bind) || isReservedDerived(raw.bind)) return null;
      if (!finiteNumber(raw.min) || !finiteNumber(raw.max) || raw.max <= raw.min) return null;
      c.label = raw.label;
      c.bind = raw.bind;
      c.min = raw.min;
      c.max = raw.max;
      if (raw.step !== undefined) {
        if (!finiteNumber(raw.step) || raw.step <= 0) return null;
        c.step = raw.step;
      } else {
        c.step = 1;
      }
      if (raw.unit !== undefined) {
        if (!literalText(raw.unit, 24)) return null;
        c.unit = raw.unit;
      }
      if (raw.hint !== undefined) {
        if (!literalText(raw.hint, 500)) return null;
        c.hint = raw.hint;
      }
      return isSensitive(c) ? null : c;
    }
    case 'TagFilter': {
      if (!literalText(raw.label, 200) || typeof raw.bind !== 'string' || !parsePath(raw.bind) || isReservedDerived(raw.bind)) return null;
      const opts = normalizeOptions(raw.options);
      if (!opts) return null;
      c.label = raw.label;
      c.bind = raw.bind;
      c.options = opts;
      if (raw.mode !== undefined) {
        if (raw.mode !== 'multi' && raw.mode !== 'single') return null;
        c.mode = raw.mode;
      } else {
        c.mode = 'multi';
      }
      if (raw.hint !== undefined) {
        if (!literalText(raw.hint, 500)) return null;
        c.hint = raw.hint;
      }
      return isSensitive(c) ? null : c;
    }
    case 'TextField':
    case 'TextArea':
    case 'Select':
    case 'Choice':
    case 'Checkbox': {
      if (!literalText(raw.label, 200) || typeof raw.bind !== 'string' || !parsePath(raw.bind) || isReservedDerived(raw.bind)) return null;
      c.label = raw.label;
      c.bind = raw.bind;
      if (raw.placeholder !== undefined) {
        if (!literalText(raw.placeholder, 200)) return null;
        c.placeholder = raw.placeholder;
      }
      if (raw.hint !== undefined) {
        if (!literalText(raw.hint, 500)) return null;
        c.hint = raw.hint;
      }
      if (type === 'Select' || type === 'Choice') {
        const opts = normalizeOptions(raw.options);
        if (!opts) return null;
        c.options = opts;
      }
      return isSensitive(c) ? null : c;
    }
    case 'Button': {
      if (!literalText(raw.label, 200) || typeof raw.action !== 'string' || !ACTION_RE.test(raw.action)) return null;
      const ctx = normalizeContext(raw.context);
      if (ctx === null) return null;
      c.label = raw.label;
      c.action = raw.action;
      if (ctx) c.context = ctx;
      if (raw.variant !== undefined) {
        if (!['primary', 'secondary', 'danger'].includes(raw.variant)) return null;
        c.variant = raw.variant;
      }
      if (raw.scope !== undefined) {
        if (raw.scope !== 'ui_only' && raw.scope !== 'research') return null;
        c.scope = raw.scope;
      }
      return c;
    }
    case 'Script': {
      // 脚本岛：模型写的 JS 在沙箱 iframe 里跑，经窄桥读写。代码本身就是不可信输入，
      // 这里的校验只管形状与体积——真正的边界在渲染层：sandbox 无 same-origin、
      // CSP connect-src/form-action/navigate-to 'none'、执行时遮蔽 location/parent/eval。
      if (typeof raw.code !== 'string' || !raw.code.trim() || raw.code.length > LIMITS.scriptCode) return null;
      c.code = raw.code;
      if (raw.title !== undefined) {
        if (!literalText(raw.title, 200)) return null;
        c.title = raw.title;
      }
      if (raw.height !== undefined) {
        if (!Number.isFinite(raw.height)) return null;
        c.height = Math.min(900, Math.max(120, Math.round(raw.height)));
      }
      // edits 是这个脚本允许写草稿的路径白名单：和输入组件的 bind 同等地位。
      // 没声明的路径，脚本写了服务端也不认——防止脚本凭空捏造模型看到的内容
      if (!Array.isArray(raw.edits) || raw.edits.length > LIMITS.scriptEdits) return null;
      const edits: string[] = [];
      for (const p of raw.edits) {
        if (typeof p !== 'string' || !parsePath(p) || isReservedDerived(p) || edits.includes(p)) return null;
        // 凭据路径不许进草稿，和输入组件的敏感词规则同源
        if (SENSITIVE_RE.test(p)) return null;
        edits.push(p);
      }
      c.edits = edits;
      /* reads 是这只脚本允许**读**的路径白名单。同样是安全边界：
         岛默认看得到整份 data（含用户简历、手机号、别的岛的输入），
         一个只会画滑块的脚本没有任何理由读那些东西。
         校验规则与 edits 同源——连凭据路径的规则也一样。 */
      if (raw.reads !== undefined) {
        if (!Array.isArray(raw.reads) || raw.reads.length > LIMITS.scriptReads) return null;
        const reads: string[] = [];
        for (const p of raw.reads) {
          if (typeof p !== 'string' || !parsePath(p) || reads.includes(p)) return null;
          // 凭据外观的路径不进白名单，但**不因此整份工作台作废**：
          // 岛运行时会把「读了 /apiKey 却没声明」报在岛头部，模型下一轮自己改。
          // （这里若 return null，模型写错一条读路径就丢掉整个界面，代价太不对等）
          if (SENSITIVE_RE.test(p)) continue;
          reads.push(p);
        }
        c.reads = reads;
      }
      if (raw.actions !== undefined) {
        if (!isPlainObject(raw.actions)) return null;
        const entries = Object.entries(raw.actions);
        if (entries.length > LIMITS.scriptActions) return null;
        const acts: Record<string, { label: string }> = {};
        for (const [name, spec] of entries) {
          if (!ACTION_RE.test(name) || !isPlainObject(spec) || !literalText(spec.label, 200)) return null;
          acts[name] = { label: String(spec.label) };
        }
        if (entries.length) c.actions = acts;
      }
      return c;
    }
    default:
      return null;
  }
}

/** 组件引用的全部数据路径（展示、选项、表格、指标、条件显隐、动作参数） */
export function refPaths(c: {
  text?: unknown;
  label?: unknown;
  value?: unknown;
  delta?: unknown;
  max?: unknown;
  display?: unknown;
  rows?: unknown;
  options?: unknown;
  visibleWhen?: VisibleWhenRule;
  context?: Record<string, unknown>;
  [k: string]: unknown;
}): string[] {
  const out: string[] = [];
  for (const field of [c.text, c.label, c.value, c.delta, c.max, c.display, c.rows, c.options]) {
    if (isPathRef(field)) out.push(field.path);
  }
  if (c.visibleWhen?.path) out.push(c.visibleWhen.path);
  for (const v of Object.values(c.context || {})) if (isPathRef(v)) out.push(v.path);
  return out;
}

/**
 * 一只脚本岛能读的路径。
 * **安全默认：没声明 reads 就等于只读自己 edits 的那几条**——不能「不写就全给」。
 * 老工作台靠渲染层的兼容窗口（归档态照旧全量）兜，不靠这里放松。
 */
export function scriptReadPaths(c: { reads?: string[]; edits?: string[] }): string[] {
  const reads = Array.isArray(c.reads) ? c.reads : null;
  if (reads && reads.length) return [...new Set([...reads, ...(c.edits || [])])];
  return [...new Set(c.edits || [])];
}

/**
 * 按路径白名单切出一份 data。
 * 宿主发给岛的是切片后的对象，不是整份快照——岛连「另一张表长什么样」都看不见。
 * 路径不存在就跳过（不造空壳），否则岛会渲染出一堆空行还以为是数据没了。
 */
export function sliceData(data: unknown, paths: string[] | null | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  if (!data || typeof data !== 'object') return out;
  for (const path of paths || []) {
    const keys = parsePath(path);
    if (!keys || !keys.length) continue;
    let src: any = data;
    let dst: any = out;
    let alive = true;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (src === null || typeof src !== 'object' || !(k in src)) { alive = false; break; }
      const v = src[k];
      if (i === keys.length - 1) {
        dst[k] = cloneJson(v);
        break;
      }
      if (v === null || typeof v !== 'object') { alive = false; break; }
      if (dst[k] === undefined) dst[k] = Array.isArray(v) ? [] : {};
      src = v;
      dst = dst[k];
    }
    if (!alive) continue;
  }
  return out;
}

/** data 本来就是 JSON（落库/传输都过它），克隆走同一条路最省事也最不会带出原型 */
function cloneJson(v: unknown): unknown {
  try {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  } catch {
    return undefined;
  }
}

/** 可编辑路径 —— 输入组件的 bind ∪ 脚本岛声明的 edits，也就是「字段」 */
export function inputPaths(components: Array<{ type?: string; bind?: string; edits?: string[] }>): Set<string> {
  const out = new Set<string>();
  for (const c of components) {
    if (INPUT_TYPES.has(c.type) && c.bind) out.add(c.bind);
    if (c.type === 'Script') for (const p of c.edits || []) out.add(p);
  }
  return out;
}

const defaultFor = (c: { type?: string; min?: number; mode?: string }): number | boolean | null | string | string[] => {
  if (c.type === 'Checkbox') return false;
  if (c.type === 'Slider') return finiteNumber(c.min) ? c.min : 0;
  if (c.type === 'TagFilter') return c.mode === 'single' ? null : ([] as string[]);
  if (c.type === 'Select' || c.type === 'Choice') return null;
  return '';
};

/* ------------------------------------------------------------------ */
/* 无脚本响应式计算图（Zero-Script Reactive DAG）                       */
/* ------------------------------------------------------------------ */

export type ComputedExpr = { op: string; [k: string]: any };

const BINARY_OPS = new Set([
  'eq', 'neq', 'lt', 'lte', 'gt', 'gte',
  'in', 'contains', 'includesAll', 'includesAny',
]);
const VARIADIC_LOGIC_OPS = new Set(['and', 'or']);
const ARITH_OPS = new Set(['add', 'sub', 'mul', 'div']);
const AGG_OPS = new Set(['sum', 'avg', 'min', 'max']);

function safeKey(v: unknown): string | null {
  if (typeof v !== 'string' || !v || v.length > 64 || FORBIDDEN_KEYS.has(v)) return null;
  return v;
}

function normalizeExpr(
  raw: unknown,
  budget: { nodes: number },
  depth: number,
  deps: Set<string>,
): ComputedExpr | null {
  if (depth > LIMITS.exprDepth) return null;
  budget.nodes += 1;
  if (budget.nodes > LIMITS.exprNodes) return null;

  // 允许在参数位置直接写标量字面量，自动归一化为 lit 节点
  if (primitiveScalar(raw)) return { op: 'lit', value: raw };
  if (!isPlainObject(raw) || typeof raw.op !== 'string') return null;

  const op = raw.op;
  if (op === 'lit') {
    if (primitiveScalar(raw.value)) return { op: 'lit', value: raw.value };
    if (Array.isArray(raw.value) && raw.value.length <= 50 && raw.value.every((x) => primitiveScalar(x))) {
      return { op: 'lit', value: [...raw.value] };
    }
    return null;
  }
  if (op === 'ref') {
    if (typeof raw.path !== 'string' || !parsePath(raw.path)) return null;
    if (isDerivedPath(raw.path)) deps.add(raw.path);
    return { op: 'ref', path: raw.path };
  }
  if (op === 'item') {
    if (raw.key === undefined) return { op: 'item' };
    const k = safeKey(raw.key);
    return k ? { op: 'item', key: k } : null;
  }
  if (op === 'filter') {
    const input = normalizeExpr(raw.input, budget, depth + 1, deps);
    const where = normalizeExpr(raw.where, budget, depth + 1, deps);
    return input && where ? { op: 'filter', input, where } : null;
  }
  if (op === 'sort') {
    const input = normalizeExpr(raw.input, budget, depth + 1, deps);
    if (!input) return null;
    const out: ComputedExpr = { op: 'sort', input };
    if (raw.by !== undefined) {
      if (typeof raw.by === 'string') {
        const k = safeKey(raw.by);
        if (!k) return null;
        out.by = k;
      } else {
        const byExpr = normalizeExpr(raw.by, budget, depth + 1, deps);
        if (!byExpr) return null;
        out.by = byExpr;
      }
    }
    if (raw.dir !== undefined) {
      if (raw.dir === 'asc' || raw.dir === 'desc') out.dir = raw.dir;
      else {
        const dirExpr = normalizeExpr(raw.dir, budget, depth + 1, deps);
        if (!dirExpr) return null;
        out.dir = dirExpr;
      }
    }
    return out;
  }
  if (op === 'map') {
    const input = normalizeExpr(raw.input, budget, depth + 1, deps);
    const expr = normalizeExpr(raw.expr, budget, depth + 1, deps);
    return input && expr ? { op: 'map', input, expr } : null;
  }
  if (op === 'slice') {
    const input = normalizeExpr(raw.input, budget, depth + 1, deps);
    if (!input) return null;
    const out: ComputedExpr = { op: 'slice', input };
    if (raw.start !== undefined) {
      const s = normalizeExpr(raw.start, budget, depth + 1, deps);
      if (!s) return null;
      out.start = s;
    }
    if (raw.end !== undefined) {
      const e = normalizeExpr(raw.end, budget, depth + 1, deps);
      if (!e) return null;
      out.end = e;
    }
    return out;
  }
  if (op === 'count') {
    const input = normalizeExpr(raw.input, budget, depth + 1, deps);
    return input ? { op: 'count', input } : null;
  }
  if (AGG_OPS.has(op)) {
    const input = normalizeExpr(raw.input, budget, depth + 1, deps);
    if (!input) return null;
    const out: ComputedExpr = { op, input };
    if (raw.key !== undefined) {
      const k = safeKey(raw.key);
      if (!k) return null;
      out.key = k;
    }
    return out;
  }
  if (BINARY_OPS.has(op)) {
    if (!Array.isArray(raw.args) || raw.args.length !== 2) return null;
    const a = normalizeExpr(raw.args[0], budget, depth + 1, deps);
    const b = normalizeExpr(raw.args[1], budget, depth + 1, deps);
    return a && b ? { op, args: [a, b] } : null;
  }
  if (VARIADIC_LOGIC_OPS.has(op)) {
    if (!Array.isArray(raw.args) || !raw.args.length || raw.args.length > 16) return null;
    const args: ComputedExpr[] = [];
    for (const item of raw.args) {
      const e = normalizeExpr(item, budget, depth + 1, deps);
      if (!e) return null;
      args.push(e);
    }
    return { op, args };
  }
  if (op === 'not') {
    const src = raw.arg !== undefined ? raw.arg : (Array.isArray(raw.args) && raw.args.length === 1 ? raw.args[0] : undefined);
    const arg = normalizeExpr(src, budget, depth + 1, deps);
    return arg ? { op: 'not', arg } : null;
  }
  if (op === 'if') {
    const cond = normalizeExpr(raw.cond, budget, depth + 1, deps);
    const thenExpr = normalizeExpr(raw.then, budget, depth + 1, deps);
    const elseExpr = normalizeExpr(raw.else, budget, depth + 1, deps);
    return cond && thenExpr && elseExpr ? { op: 'if', cond, then: thenExpr, else: elseExpr } : null;
  }
  if (ARITH_OPS.has(op)) {
    if (!Array.isArray(raw.args) || raw.args.length < 2 || raw.args.length > 16) return null;
    const args: ComputedExpr[] = [];
    for (const item of raw.args) {
      const e = normalizeExpr(item, budget, depth + 1, deps);
      if (!e) return null;
      args.push(e);
    }
    return { op, args };
  }
  if (op === 'round') {
    const single = raw.arg !== undefined ? raw.arg : (raw.value !== undefined ? raw.value : raw.input);
    const rawArgs = Array.isArray(raw.args)
      ? raw.args
      : single !== undefined
        ? (raw.digits !== undefined ? [single, raw.digits] : [single])
        : null;
    if (!rawArgs || (rawArgs.length !== 1 && rawArgs.length !== 2)) return null;
    const a = normalizeExpr(rawArgs[0], budget, depth + 1, deps);
    if (!a) return null;
    if (rawArgs.length === 1) return { op: 'round', args: [a] };
    const b = normalizeExpr(rawArgs[1], budget, depth + 1, deps);
    return b ? { op: 'round', args: [a, b] } : null;
  }
  if (op === 'clamp') {
    if (!Array.isArray(raw.args) || raw.args.length !== 3) return null;
    const a = normalizeExpr(raw.args[0], budget, depth + 1, deps);
    const b = normalizeExpr(raw.args[1], budget, depth + 1, deps);
    const c = normalizeExpr(raw.args[2], budget, depth + 1, deps);
    return a && b && c ? { op: 'clamp', args: [a, b, c] } : null;
  }
  if (op === 'fmt') {
    if (!literalText(raw.template, 500)) return null;
    if (raw.args === undefined) return { op: 'fmt', template: raw.template };
    if (Array.isArray(raw.args)) {
      if (raw.args.length > 16) return null;
      const args: ComputedExpr[] = [];
      for (const item of raw.args) {
        const e = normalizeExpr(item, budget, depth + 1, deps);
        if (!e) return null;
        args.push(e);
      }
      return { op: 'fmt', template: raw.template, args };
    }
    if (isPlainObject(raw.args)) {
      const entries = Object.entries(raw.args);
      if (entries.length > 16) return null;
      const args: Record<string, ComputedExpr> = {};
      for (const [k, item] of entries) {
        if (!KEY_RE.test(k)) return null;
        const e = normalizeExpr(item, budget, depth + 1, deps);
        if (!e) return null;
        args[k] = e;
      }
      return { op: 'fmt', template: raw.template, args };
    }
    return null;
  }
  return null;
}

/** 收集单条已规范化表达式引用的 /derived/* 依赖 */
function collectDerivedDeps(expr: unknown, out: Set<string>): void {
  if (!isPlainObject(expr)) return;
  if (expr.op === 'ref' && isDerivedPath(expr.path)) {
    out.add(expr.path);
    return;
  }
  for (const [k, v] of Object.entries(expr)) {
    if (k === 'op' || k === 'value' || k === 'template') continue;
    if (Array.isArray(v)) for (const item of v) collectDerivedDeps(item, out);
    else if (isPlainObject(v)) collectDerivedDeps(v, out);
  }
}

/** Kahn 拓扑排序：返回无环求值顺序，有环时返回环上节点列表 */
export function topoSortComputed(
  computed: Record<string, ComputedExpr>,
  depMap?: Map<string, Set<string>>,
): { ok: true; order: string[] } | { ok: false; cycle: string[] } {
  const nodes = Object.keys(computed).sort();
  const nodeSet = new Set(nodes);
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n, 0);
    dependents.set(n, []);
  }
  for (const n of nodes) {
    let deps = depMap?.get(n);
    if (!deps) {
      deps = new Set<string>();
      collectDerivedDeps(computed[n], deps);
    }
    for (const d of deps) {
      if (!nodeSet.has(d)) continue;
      inDegree.set(n, (inDegree.get(n) || 0) + 1);
      (dependents.get(d) as string[]).push(n);
    }
  }
  const queue = nodes.filter((n) => inDegree.get(n) === 0);
  const order: string[] = [];
  while (queue.length) {
    const cur = queue.shift() as string;
    order.push(cur);
    for (const nxt of dependents.get(cur) || []) {
      const deg = (inDegree.get(nxt) || 0) - 1;
      inDegree.set(nxt, deg);
      if (deg === 0) queue.push(nxt);
    }
  }
  if (order.length < nodes.length) {
    return { ok: false, cycle: nodes.filter((n) => !order.includes(n)) };
  }
  return { ok: true, order };
}

/** 校验并规范化 computed 映射，执行 Kahn 拓扑排环 */
export function normalizeComputed(raw: unknown): {
  ok: boolean;
  computed: Record<string, ComputedExpr>;
  order: string[];
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (raw === undefined || raw === null) return { ok: true, computed: {}, order: [], errors, warnings };
  if (!isPlainObject(raw)) return { ok: false, computed: {}, order: [], errors: ['computed 必须是对象'], warnings };
  const entries = Object.entries(raw);
  if (entries.length > LIMITS.computed) {
    return { ok: false, computed: {}, order: [], errors: [`computed 节点过多（上限 ${LIMITS.computed}）`], warnings };
  }
  const computed: Record<string, ComputedExpr> = {};
  const depMap = new Map<string, Set<string>>();
  for (const [path, exprRaw] of entries) {
    if (!isDerivedPath(path)) {
      errors.push(`computed 路径必须位于 /derived/ 下：${path}`);
      continue;
    }
    const deps = new Set<string>();
    const expr = normalizeExpr(exprRaw, { nodes: 0 }, 0, deps);
    if (!expr) {
      errors.push(`computed 表达式无效或超限：${path}`);
      continue;
    }
    computed[path] = expr;
    depMap.set(path, deps);
  }
  if (errors.length) return { ok: false, computed: {}, order: [], errors, warnings };

  for (const [path, deps] of depMap) {
    for (const d of deps) {
      if (!(d in computed)) warnings.push(`computed ${path} 引用了未定义的派生路径：${d}`);
    }
  }
  const topo = topoSortComputed(computed, depMap);
  if ('cycle' in topo) {
    return { ok: false, computed: {}, order: [], errors: [`computed 存在循环依赖：${topo.cycle.join(' → ')}`], warnings };
  }
  return { ok: true, computed, order: topo.order, errors, warnings };
}

class EvalBudgetExceeded extends Error {}

function setDerivedPath(root: Record<string, any>, path: string, value: unknown): void {
  const keys = parsePath(path);
  if (!keys || keys.length < 2 || keys[0] !== 'derived') return;
  let cur: Record<string, any> = root;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const k = keys[i];
    if (!isPlainObject(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

function toNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function cmpValues(a: unknown, b: unknown): number {
  const na = toNum(a);
  const nb = toNum(b);
  if (na !== null && nb !== null) return na - nb;
  const sa = formatValue(a);
  const sb = formatValue(b);
  return sa.localeCompare(sb);
}

function evalExpr(
  expr: ComputedExpr,
  root: Record<string, any>,
  itemVal: unknown,
  budget: { steps: number; limit: number },
): any {
  budget.steps += 1;
  if (budget.steps > budget.limit) throw new EvalBudgetExceeded();

  switch (expr.op) {
    case 'lit':
      return expr.value;
    case 'ref':
      return getPath(root, expr.path);
    case 'item': {
      if (!expr.key) return itemVal;
      if (itemVal && typeof itemVal === 'object' && Object.prototype.hasOwnProperty.call(itemVal, expr.key)) {
        return (itemVal as Record<string, unknown>)[expr.key];
      }
      return undefined;
    }
    case 'filter': {
      const list = evalExpr(expr.input, root, itemVal, budget);
      if (!Array.isArray(list)) return [];
      const out: unknown[] = [];
      for (const el of list) {
        if (evalExpr(expr.where, root, el, budget)) out.push(el);
      }
      return out;
    }
    case 'sort': {
      const list = evalExpr(expr.input, root, itemVal, budget);
      if (!Array.isArray(list)) return [];
      const dirRaw = typeof expr.dir === 'string'
        ? expr.dir
        : expr.dir ? evalExpr(expr.dir, root, itemVal, budget) : 'asc';
      const sign = dirRaw === 'desc' ? -1 : 1;
      const byIsStr = typeof expr.by === 'string';
      // Schwartzian transform：每个元素只求一次 sort key，消耗 O(N) 步数且排序稳定
      const decorated = list.map((el, idx) => {
        let key: unknown = el;
        if (byIsStr) {
          key = el && typeof el === 'object' && Object.prototype.hasOwnProperty.call(el, expr.by)
            ? (el as Record<string, unknown>)[expr.by]
            : undefined;
        } else if (expr.by) {
          const dyn = evalExpr(expr.by, root, el, budget);
          // 支持 by: { op: 'ref', path: '/filters/sortBy' } 这种动态字段名用法
          if (typeof dyn === 'string' && el && typeof el === 'object' && Object.prototype.hasOwnProperty.call(el, dyn)) {
            key = (el as Record<string, unknown>)[dyn];
          } else {
            key = dyn;
          }
        }
        return { el, idx, key };
      });
      decorated.sort((a, b) => {
        const d = cmpValues(a.key, b.key);
        return d !== 0 ? d * sign : a.idx - b.idx;
      });
      return decorated.map((x) => x.el);
    }
    case 'map': {
      const list = evalExpr(expr.input, root, itemVal, budget);
      if (!Array.isArray(list)) return [];
      return list.map((el) => evalExpr(expr.expr, root, el, budget));
    }
    case 'slice': {
      const list = evalExpr(expr.input, root, itemVal, budget);
      if (!Array.isArray(list)) return [];
      const start = expr.start ? (toNum(evalExpr(expr.start, root, itemVal, budget)) ?? 0) : 0;
      const end = expr.end ? toNum(evalExpr(expr.end, root, itemVal, budget)) : null;
      return end === null ? list.slice(start) : list.slice(start, end);
    }
    case 'count': {
      const list = evalExpr(expr.input, root, itemVal, budget);
      return Array.isArray(list) ? list.length : 0;
    }
    case 'sum':
    case 'avg':
    case 'min':
    case 'max': {
      const list = evalExpr(expr.input, root, itemVal, budget);
      if (!Array.isArray(list) || !list.length) return expr.op === 'sum' ? 0 : null;
      const nums: number[] = [];
      for (const el of list) {
        budget.steps += 1;
        if (budget.steps > budget.limit) throw new EvalBudgetExceeded();
        const rawV = expr.key && el && typeof el === 'object'
          ? (el as Record<string, unknown>)[expr.key]
          : el;
        const n = toNum(rawV);
        if (n !== null) nums.push(n);
      }
      if (!nums.length) return expr.op === 'sum' ? 0 : null;
      if (expr.op === 'sum') return nums.reduce((a, b) => a + b, 0);
      if (expr.op === 'avg') return nums.reduce((a, b) => a + b, 0) / nums.length;
      if (expr.op === 'min') return Math.min(...nums);
      return Math.max(...nums);
    }
    case 'eq':
      return deepEqual(evalExpr(expr.args[0], root, itemVal, budget), evalExpr(expr.args[1], root, itemVal, budget));
    case 'neq':
      return !deepEqual(evalExpr(expr.args[0], root, itemVal, budget), evalExpr(expr.args[1], root, itemVal, budget));
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const a = toNum(evalExpr(expr.args[0], root, itemVal, budget));
      const b = toNum(evalExpr(expr.args[1], root, itemVal, budget));
      if (a === null || b === null) return false;
      if (expr.op === 'lt') return a < b;
      if (expr.op === 'lte') return a <= b;
      if (expr.op === 'gt') return a > b;
      return a >= b;
    }
    case 'in': {
      const needle = evalExpr(expr.args[0], root, itemVal, budget);
      const hay = evalExpr(expr.args[1], root, itemVal, budget);
      if (!Array.isArray(hay) || !hay.length) return true;
      return hay.some((x) => deepEqual(x, needle));
    }
    case 'contains': {
      const hay = evalExpr(expr.args[0], root, itemVal, budget);
      const needle = evalExpr(expr.args[1], root, itemVal, budget);
      if (needle === null || needle === undefined || needle === '') return true;
      if (Array.isArray(hay)) return hay.some((x) => deepEqual(x, needle));
      return formatValue(hay).toLowerCase().includes(formatValue(needle).toLowerCase());
    }
    case 'includesAll':
    case 'includesAny': {
      const hay = evalExpr(expr.args[0], root, itemVal, budget);
      const needles = evalExpr(expr.args[1], root, itemVal, budget);
      if (!Array.isArray(needles) || !needles.length) return true;
      if (!Array.isArray(hay)) return false;
      return expr.op === 'includesAll'
        ? needles.every((n) => hay.some((x) => deepEqual(x, n)))
        : needles.some((n) => hay.some((x) => deepEqual(x, n)));
    }
    case 'and': {
      for (const a of expr.args) if (!evalExpr(a, root, itemVal, budget)) return false;
      return true;
    }
    case 'or': {
      for (const a of expr.args) if (evalExpr(a, root, itemVal, budget)) return true;
      return false;
    }
    case 'not':
      return !evalExpr(expr.arg, root, itemVal, budget);
    case 'if':
      return evalExpr(expr.cond, root, itemVal, budget)
        ? evalExpr(expr.then, root, itemVal, budget)
        : evalExpr(expr.else, root, itemVal, budget);
    case 'add':
    case 'sub':
    case 'mul':
    case 'div': {
      const vals = expr.args.map((a: ComputedExpr) => toNum(evalExpr(a, root, itemVal, budget)));
      if (vals.some((v: number | null) => v === null)) return null;
      let acc = vals[0] as number;
      for (let i = 1; i < vals.length; i += 1) {
        const v = vals[i] as number;
        if (expr.op === 'add') acc += v;
        else if (expr.op === 'sub') acc -= v;
        else if (expr.op === 'mul') acc *= v;
        else {
          if (v === 0) return null;
          acc /= v;
        }
      }
      return Number.isFinite(acc) ? acc : null;
    }
    case 'round': {
      const v = toNum(evalExpr(expr.args[0], root, itemVal, budget));
      if (v === null) return null;
      const d = expr.args[1] ? Math.min(8, Math.max(0, Math.round(toNum(evalExpr(expr.args[1], root, itemVal, budget)) ?? 0))) : 0;
      const factor = 10 ** d;
      return Math.round(v * factor) / factor;
    }
    case 'clamp': {
      const v = toNum(evalExpr(expr.args[0], root, itemVal, budget));
      const lo = toNum(evalExpr(expr.args[1], root, itemVal, budget));
      const hi = toNum(evalExpr(expr.args[2], root, itemVal, budget));
      if (v === null || lo === null || hi === null) return null;
      return Math.min(hi, Math.max(lo, v));
    }
    case 'fmt': {
      let resolved: Record<string, unknown> = {};
      if (Array.isArray(expr.args)) {
        expr.args.forEach((a: ComputedExpr, idx: number) => {
          resolved[String(idx)] = evalExpr(a, root, itemVal, budget);
        });
      } else if (isPlainObject(expr.args)) {
        for (const [k, a] of Object.entries(expr.args)) {
          resolved[k] = evalExpr(a as ComputedExpr, root, itemVal, budget);
        }
      }
      return String(expr.template).replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (
        Object.prototype.hasOwnProperty.call(resolved, k) ? formatValue(resolved[k]) : m
      ));
    }
    default:
      return null;
  }
}

/**
 * 纯函数求值：在 baseData 之上计算所有 computed 派生路径并返回合并后的只读视图（不修改 baseData）。
 */
export function evaluateComputed(
  baseData: unknown,
  computed: Record<string, ComputedExpr> | null | undefined,
  order?: string[],
): Record<string, any> {
  const base = isPlainObject(baseData) ? baseData : {};
  if (!computed || !isPlainObject(computed) || !Object.keys(computed).length) return base;
  const evalOrder = order || (() => {
    const topo = topoSortComputed(computed);
    return topo.ok ? topo.order : [];
  })();
  if (!evalOrder.length) return base;
  const out: Record<string, any> = { ...base, derived: {} };
  const budget = { steps: 0, limit: LIMITS.evalSteps };
  for (const path of evalOrder) {
    const expr = computed[path];
    if (!expr) continue;
    try {
      const val = evalExpr(expr, out, undefined, budget);
      setDerivedPath(out, path, val);
    } catch (err) {
      if (err instanceof EvalBudgetExceeded) {
        setDerivedPath(out, path, null);
        // 预算耗尽后后续节点直接置 null，避免重复抛出
        budget.steps = budget.limit;
      } else {
        setDerivedPath(out, path, null);
      }
    }
  }
  return out;
}

/**
 * 从 root 出发整理组件树：丢弃悬空引用、重复引用、环、超深节点和不可达节点。
 * 会就地修正 children；返回 { components, errors, warnings }。
 */
export function validateGraph(list: { id: string; type?: string; children?: string[]; [k: string]: any }[]): {
  components: { id: string; type?: string; children?: string[]; [k: string]: any }[];
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const byId = new Map<string, { id: string; children?: string[]; [k: string]: any }>();
  for (const c of list) {
    if (byId.has(c.id)) {
      errors.push(`组件 id 重复：${c.id}`);
      continue;
    }
    byId.set(c.id, c);
  }
  if (!byId.has('root')) {
    errors.push('缺少 id 为 root 的组件');
    return { components: [], errors, warnings };
  }
  const parent = new Map<string | null, string | null>([['root', null]]);
  const depth = new Map<string, number>([['root', 1]]);
  const queue: string[] = ['root'];
  while (queue.length) {
    const id = queue.shift() as string;
    const c = byId.get(id);
    const kept = [];
    for (const k of c.children || []) {
      if (!byId.has(k)) {
        warnings.push(`组件 ${id} 引用了不存在的 ${k}`);
      } else if (parent.has(k)) {
        warnings.push(k === 'root' ? 'root 不能作为子组件' : `组件 ${k} 被重复引用`);
      } else if ((depth.get(id) as number) + 1 > LIMITS.depth) {
        warnings.push(`组件 ${k} 超过最大嵌套深度`);
      } else {
        parent.set(k, id);
        depth.set(k, (depth.get(id) as number) + 1);
        kept.push(k);
        queue.push(k);
      }
    }
    if (c.children) c.children = kept;
  }
  const components = list.filter((c) => parent.has(c.id));
  for (const c of list) if (!parent.has(c.id)) warnings.push(`组件 ${c.id} 从 root 不可达，已丢弃`);
  return { components, errors, warnings };
}

/** 补齐输入绑定缺失的默认值；返回新建的路径 */
function ensureBindings(
  components: { id: string; type?: string; bind?: string; min?: number; mode?: string; edits?: string[] }[],
  data: any,
  warnings: string[],
  computed?: Record<string, unknown>,
): string[] {
  const created = [];
  for (const c of components) {
    if (INPUT_TYPES.has(c.type) && ensurePath(data, c.bind, defaultFor(c))) created.push(c.bind);
    for (const p of refPaths(c)) {
      if (computed && isDerivedPath(p) && Object.prototype.hasOwnProperty.call(computed, p)) continue;
      if (getPath(data, p) === undefined) warnings.push(`组件 ${c.id} 引用的路径不存在：${p}`);
    }
  }
  return created;
}

/* ------------------------------------------------------------------ */
/* 完整工作台                                                           */
/* ------------------------------------------------------------------ */

/**
 * 校验模型交付的完整工作台。尽量修复（丢弃无效组件、断开坏引用），修不动才算失败。
 * 返回 { ok, surface: { title, components, data, computed? }, errors, warnings }。
 */
export function normalizeSurface(input: unknown) {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ['工作台必须是 JSON 对象'], warnings };
  if (input.patch !== undefined) return { ok: false, errors: ['首轮工作台不能是补丁'], warnings };
  if (!Array.isArray(input.components) || !input.components.length) return { ok: false, errors: ['components 不能为空'], warnings };
  if (input.components.length > LIMITS.components) return { ok: false, errors: ['components 太多'], warnings };

  const title = literalText(input.title, 80) ? input.title : '';
  const normalized = [];
  for (const raw of input.components) {
    const c = normalizeComponent(raw);
    if (c) normalized.push(c);
    else warnings.push('丢弃了一个无效组件');
  }
  const graph = validateGraph(normalized);
  errors.push(...graph.errors);
  warnings.push(...graph.warnings);
  if (errors.length) return { ok: false, errors, warnings };

  if (!isPlainObject(input.data)) return { ok: false, errors: ['data 必须是对象'], warnings };
  const data = clone(input.data);
  if (!validValue(data) || JSON.stringify(data).length > LIMITS.dataBytes) {
    return { ok: false, errors: ['data 无效或超过体积上限'], warnings };
  }
  if (graph.components.filter((c) => c.type === 'Button').length > LIMITS.buttons) {
    return { ok: false, errors: ['按钮太多'], warnings };
  }
  if (graph.components.filter((c) => c.type === 'Script').length > LIMITS.scripts) {
    return { ok: false, errors: ['脚本岛太多'], warnings };
  }
  const compChecked = normalizeComputed(input.computed);
  warnings.push(...compChecked.warnings);
  if (!compChecked.ok) return { ok: false, errors: compChecked.errors, warnings };

  ensureBindings(graph.components, data, warnings, compChecked.computed);
  const hasComputed = Object.keys(compChecked.computed).length > 0;
  return {
    ok: true,
    surface: {
      title,
      components: graph.components,
      data,
      ...(hasComputed ? { computed: compChecked.computed } : {}),
    },
    errors,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* 补丁                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 把补丁应用到工作台状态（纯函数，不改入参）。
 * patch = { data: { 路径: 新值 }, components: [完整组件...], remove: [id...], computed?: { '/derived/...': expr | null } }
 * 返回 { ok, components, data, computed, appliedPaths, changedPaths, errors, warnings }：
 *   appliedPaths 是成功写入的路径，changedPaths 是值真的变了的路径（落库时只给这些路径记新版本）。
 */
export function applyPatch(
  surface: { data: any; computed?: Record<string, ComputedExpr> | null; components: { id: string; type?: string; [k: string]: any }[] },
  patch: { data?: Record<string, unknown>; components?: unknown[]; remove?: string[]; computed?: Record<string, unknown> },
) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const data = clone(surface.data);
  const applied: string[] = [];
  const changed: string[] = [];

  const entries = Object.entries(patch.data || {});
  if (entries.length > LIMITS.patchPaths) return { ok: false, errors: ['补丁改动的路径太多'], warnings };
  for (const [path, value] of entries) {
    if (isReservedDerived(path)) {
      warnings.push(`补丁不能直接写入派生路径，已忽略：${path}`);
      continue;
    }
    if (getPath(data, path) === undefined) {
      warnings.push(`补丁路径不存在，已忽略：${path}`);
      continue;
    }
    if (!validValue(value)) {
      warnings.push(`补丁路径的值无效，已忽略：${path}`);
      continue;
    }
    const before = getPath(data, path);
    if (!setPath(data, path, clone(value))) {
      warnings.push(`补丁路径无法写入：${path}`);
      continue;
    }
    applied.push(path);
    if (!deepEqual(before, value)) changed.push(path);
  }

  const byId = new Map(surface.components.map((c) => [c.id, clone(c)]));
  const list = Array.isArray(patch.components) ? patch.components : [];
  if (list.length > LIMITS.patchComponents) return { ok: false, errors: ['补丁组件太多'], warnings };
  for (const raw of list) {
    const c = normalizeComponent(raw);
    if (!c) {
      warnings.push('丢弃了一个无效的补丁组件');
      continue;
    }
    byId.set(c.id, c);
  }
  for (const id of patch.remove || []) {
    if (id === 'root') warnings.push('root 不能删除');
    else if (!byId.has(id)) warnings.push(`要删除的组件不存在：${id}`);
    else byId.delete(id);
  }
  const merged = [...byId.values()] as { id: string; type: string; children?: string[]; [k: string]: any }[];
  for (const c of merged) {
    if (c.children) c.children = c.children.filter((k) => byId.has(k) && k !== 'root');
  }
  const graph = validateGraph(merged);
  errors.push(...graph.errors);
  warnings.push(...graph.warnings);
  if (errors.length) return { ok: false, errors, warnings };

  const mergedComputedRaw: Record<string, unknown> = { ...(surface.computed ? clone(surface.computed) : {}) };
  if (patch.computed && isPlainObject(patch.computed)) {
    for (const [k, v] of Object.entries(patch.computed)) {
      if (v === null) delete mergedComputedRaw[k];
      else mergedComputedRaw[k] = v;
    }
  }
  const compChecked = normalizeComputed(mergedComputedRaw);
  warnings.push(...compChecked.warnings);
  if (!compChecked.ok) return { ok: false, errors: compChecked.errors, warnings };

  for (const p of ensureBindings(graph.components, data, warnings, compChecked.computed)) {
    applied.push(p);
    changed.push(p);
  }
  if (!validValue(data) || JSON.stringify(data).length > LIMITS.dataBytes) {
    return { ok: false, errors: ['补丁会让 data 超过体积上限'], warnings };
  }
  return {
    ok: true,
    components: graph.components,
    data,
    computed: Object.keys(compChecked.computed).length ? compChecked.computed : undefined,
    appliedPaths: [...new Set(applied)],
    changedPaths: [...new Set(changed)],
    errors,
    warnings,
  };
}

/**
 * 校验模型交付的补丁（不修改 surface）。
 * 返回 { ok, patch, errors, warnings }。
 */
export function normalizePatch(
  input: unknown,
  surface: { data: any; computed?: Record<string, ComputedExpr> | null; components: { id: string; type?: string; [k: string]: any }[] },
) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const raw = isPlainObject(input) ? input.patch : null;
  if (!isPlainObject(raw)) return { ok: false, errors: ['补丁必须是 {"patch": {...}}'], warnings };
  if (raw.data !== undefined && !isPlainObject(raw.data)) errors.push('patch.data 必须是对象');
  if (raw.components !== undefined && !Array.isArray(raw.components)) errors.push('patch.components 必须是数组');
  if (raw.remove !== undefined && !Array.isArray(raw.remove)) errors.push('patch.remove 必须是数组');
  if (raw.computed !== undefined && !isPlainObject(raw.computed)) errors.push('patch.computed 必须是对象');
  if (errors.length) return { ok: false, errors, warnings };

  const patch: { data: Record<string, unknown>; components: unknown[]; remove: string[]; computed?: Record<string, unknown> } = {
    data: (raw.data as Record<string, unknown>) || {},
    components: raw.components || [],
    remove: raw.remove || [],
    ...(raw.computed !== undefined ? { computed: raw.computed as Record<string, unknown> } : {}),
  };
  const dry = applyPatch(surface, patch);
  if (!dry.ok) return { ok: false, errors: dry.errors, warnings: [...warnings, ...dry.warnings] };

  // 干跑通过后，把「被忽略的条目」从正式补丁里剔掉，保证落库内容与干跑结果一致
  const applied = new Set(dry.appliedPaths);
  const data: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(patch.data)) {
    if (applied.has(path)) data[path] = value;
  }
  const remove = patch.remove.filter((id) => id !== 'root' && surface.components.some((c) => c.id === id));
  const components = patch.components.filter((raw2) => {
    const c = normalizeComponent(raw2);
    return c && !remove.includes(c.id);
  });
  return {
    ok: true,
    patch: { data, components, remove, ...(patch.computed !== undefined ? { computed: patch.computed } : {}) },
    errors,
    warnings: [...warnings, ...dry.warnings],
  };
}

/* ------------------------------------------------------------------ */
/* 草稿与冲突（客户端用，服务端也用同一套规则做过期判断）                 */
/* ------------------------------------------------------------------ */

/**
 * 新快照到来时把草稿合进去（三路合并）：
 *   - 服务端没改过这个字段 → 保留草稿，baseRev 跟到最新
 *   - 服务端改过、且和草稿值相同 → 草稿作废
 *   - 服务端改过、且和草稿不同 → 冲突，两边都留着
 * 返回 { drafts, conflicts }。
 */
export function mergeDrafts(drafts: Record<string, any> | null | undefined, snapshot: SurfaceLike) {
  const next: Record<string, SurfaceDraft> = {};
  const conflicts: string[] = [];
  for (const [path, draft] of Object.entries(drafts || {})) {
    if (!isPlainObject(draft) || !('value' in draft)) continue;
    const serverRev = snapshot.fieldRev?.[path] || 0;
    const serverValue = getPath(snapshot.data, path);
    const d: { value: any; baseRev: number; conflict?: { value: any; rev: number } } = { value: draft.value, baseRev: Number.isInteger(draft.baseRev) ? draft.baseRev : 0 };
    if (serverRev > d.baseRev) {
      if (deepEqual(d.value, serverValue)) continue;
      d.conflict = { value: serverValue === undefined ? null : serverValue, rev: serverRev };
      conflicts.push(path);
    }
    next[path] = d;
  }
  return { drafts: next, conflicts };
}

/** 用户处理冲突：'server' 丢掉草稿用服务端的；'mine' 保留草稿并把 baseRev 推到最新 */
export function resolveDraft(drafts: Record<string, SurfaceDraft> | null | undefined, snapshot: SurfaceLike, path: string, choice: 'server' | 'mine') {
  const next = { ...(drafts || {}) };
  if (!next[path]) return next;
  if (choice === 'server') delete next[path];
  else next[path] = { value: next[path].value, baseRev: snapshot.fieldRev?.[path] || 0 };
  return next;
}

/** 按组件声明解析动作参数：{ path } 取数据里的值，其余用字面量 */
export function resolveContext(context: Record<string, unknown> | null | undefined, data: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(context || {})) {
    out[k] = isPathRef(spec) ? (getPath(data, spec.path) ?? null) : spec;
  }
  return out;
}

export const previewValue = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v) ?? '').slice(0, 200);

/**
 * 校验动作请求。
 *   - 动作必须由当前组件里的某个 Button 或 Script 声明；参数键必须是声明过的。
 *   - Button 的路径参数由服务端按「快照 + 草稿」重新解析；客户端传来的值只用来对账。
 *   - Script 动作没有声明参数，用户输入走 payload（限体积的自由 JSON）和草稿。
 *   - 草稿按字段 baseRev 判过期；路径参数按 baseRevision 判过期。
 * 返回 { ok, action, stale, errors }。stale 非空表示有字段在客户端上次看到之后被服务端改过。
 */
export function validateActionRequest(body: unknown, surface: SurfaceLike) {
  const fail = (msg: string): { ok: false; errors: string[]; stale: never[] } => ({ ok: false, errors: [msg], stale: [] });
  if (!isPlainObject(body)) return fail('请求体必须是 JSON 对象');
  const { eventId, baseRevision, action, sourceComponentId, context, drafts } = body;
  if (typeof eventId !== 'string' || !EVENT_ID_RE.test(eventId)) return fail('eventId 无效');
  if (!Number.isInteger(baseRevision) || baseRevision < 1) return fail('baseRevision 无效');
  if (typeof action !== 'string' || !ACTION_RE.test(action)) return fail('action 无效');

  // 动作有两个来源：Button（声明 context，服务端重解析）和 Script 脚本岛
  // （声明在 actions 里，没有 context——用户输入走 payload 和草稿，二者都按用户输入对待）
  const buttons = surface.components.filter((c) => c.type === 'Button' && c.action === action);
  const scripts = surface.components.filter((c) => c.type === 'Script' && c.actions && Object.prototype.hasOwnProperty.call(c.actions, action));
  if (!buttons.length && !scripts.length) return fail('这个工作台没有声明该动作');
  let button = null;
  let script = null;
  if (sourceComponentId !== undefined) {
    button = buttons.find((b) => b.id === sourceComponentId) || null;
    script = button ? null : scripts.find((s) => s.id === sourceComponentId) || null;
    if (!button && !script) return fail('sourceComponentId 与动作不匹配');
  } else {
    button = buttons[0] || null;
    script = button ? null : scripts[0] || null;
  }

  const declared: Record<string, unknown> = button?.context || {};
  const clientContext: Record<string, unknown> = context === undefined ? {} : (context as Record<string, unknown>);
  if (!isPlainObject(clientContext)) return fail('context 必须是对象');
  for (const k of Object.keys(clientContext)) if (!(k in declared)) return fail(`context 含未声明的参数：${k}`);

  // payload 是脚本动作的自由参数：模型声明不了它的形状（就像聊天里的自由文本），
  // 所以只能限体积和结构深度；语义对不对由模型自己判断
  const { payload } = body;
  let cleanPayload;
  if (payload !== undefined) {
    if (!script) return fail('只有脚本动作可以携带 payload');
    if (!validValue(payload) || JSON.stringify(payload).length > LIMITS.payloadBytes) return fail('payload 无效或超过体积上限');
    cleanPayload = clone(payload);
  }

  // 草稿的合法路径：输入组件的 bind ∪ 脚本岛声明的 edits
  const bound = new Map<string, SurfaceLike['components'][number]>();
  for (const c of surface.components) if (INPUT_TYPES.has(c.type) && !bound.has(c.bind)) bound.set(c.bind, c);
  const scriptEdits = new Set<string>();
  for (const c of surface.components) if (c.type === 'Script') for (const p of c.edits) scriptEdits.add(p);
  const stale: string[] = [];
  const draftList: { path: string; value: any; baseRev: number }[] = [];
  if (drafts !== undefined) {
    if (!Array.isArray(drafts) || drafts.length > LIMITS.drafts) return fail('drafts 无效');
    const seen = new Set<string>();
    for (const d of drafts as Record<string, any>[]) {
      if (!isPlainObject(d) || typeof d.path !== 'string' || !parsePath(d.path) || !validValue(d.value) ||
          !Number.isInteger(d.baseRev) || d.baseRev < 0 || seen.has(d.path)) return fail('drafts 条目无效');
      seen.add(d.path);
      // 只认输入组件绑定的路径和脚本声明的 edits：没声明的路径没有草稿可言（组件刚被补丁删掉等），忽略即可。
      // 绝不能拿它去改动作参数——那等于让客户端凭空伪造模型看到的内容。
      const input = bound.get(d.path);
      const fromScript = !input && scriptEdits.has(d.path);
      if (!input && !fromScript) continue;
      // 输入组件的草稿要过类型检查（不能拿对象冒充文本框内容）；脚本路径的值形状由脚本自己定
      if (input) {
        const typeOk = input.type === 'Checkbox' ? typeof d.value === 'boolean'
          : input.type === 'Slider' ? finiteNumber(d.value)
            : input.type === 'TagFilter' ? (
              input.mode === 'single'
                ? (d.value === null || typeof d.value === 'string')
                : (Array.isArray(d.value) && d.value.length <= LIMITS.tagFilterSelected && d.value.every((x) => typeof x === 'string'))
            )
              : input.type === 'Select' || input.type === 'Choice' ? d.value === null || typeof d.value === 'string'
                : typeof d.value === 'string';
        if (!typeOk) return fail('drafts 条目无效');
      }
      if ((surface.fieldRev[d.path] || 0) > d.baseRev) stale.push(d.path);
      draftList.push({ path: d.path, value: d.value, baseRev: d.baseRev });
    }
  }

  const effective = clone(surface.data);
  for (const d of draftList) setPath(effective, d.path, clone(d.value));
  const evalEffective = evaluateComputed(effective, surface.computed);

  const resolved: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(declared)) {
    if (isPathRef(spec)) {
      const value = getPath(evalEffective, spec.path) ?? null;
      resolved[k] = value;
      if (!isDerivedPath(spec.path) && (surface.fieldRev[spec.path] || 0) > baseRevision) stale.push(spec.path);
      else if (k in clientContext && !deepEqual(clientContext[k], value)) stale.push(spec.path);
    } else {
      resolved[k] = spec;   // 字面量参数以组件声明为准，客户端改不了
    }
  }

  return {
    ok: true,
    errors: [] as string[],
    stale: [...new Set(stale)],
    action: {
      eventId,
      baseRevision,
      name: action,
      sourceComponentId: (button || script).id,
      context: resolved,
      ...(cleanPayload !== undefined ? { payload: cleanPayload } : {}),
      // 草稿原文只在本次执行里用（拼进提示词）；落库时只留摘要
      drafts: draftList.map((d) => ({ path: d.path, value: d.value, baseRev: d.baseRev })),
    },
  };
}
