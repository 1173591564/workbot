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
});

/**
 * 落库工作台在协议层的最小形状：服务端 Surface 与客户端快照都有这几项。
 * components 是模型产出的动态 JSON，除 id/type 外不钉死。
 */
export interface SurfaceLike {
  data: any;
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
  'Heading', 'Text', 'Badge', 'Divider', 'Table',
  'TextField', 'TextArea', 'Select', 'Checkbox', 'Choice',
  'Button', 'Script',
]);
const TYPE_SET = new Set(COMPONENT_TYPES);
const INPUT_TYPES = new Set(['TextField', 'TextArea', 'Select', 'Checkbox', 'Choice']);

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
  const c: { id: string; type: string; [k: string]: any } = { id, type };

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
    case 'TextField':
    case 'TextArea':
    case 'Select':
    case 'Choice':
    case 'Checkbox': {
      if (!literalText(raw.label, 200) || typeof raw.bind !== 'string' || !parsePath(raw.bind)) return null;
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
        if (typeof p !== 'string' || !parsePath(p) || edits.includes(p)) return null;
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

/** 组件引用的全部数据路径（展示、选项、表格、动作参数） */
export function refPaths(c: { text?: unknown; rows?: unknown; options?: unknown; context?: Record<string, unknown>; [k: string]: unknown }): string[] {
  const out: string[] = [];
  if (isPathRef(c.text)) out.push(c.text.path);
  if (isPathRef(c.rows)) out.push(c.rows.path);
  if (isPathRef(c.options)) out.push(c.options.path);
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

const defaultFor = (type: unknown) => (type === 'Checkbox' ? false : type === 'Select' || type === 'Choice' ? null : '');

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
function ensureBindings(components: { id: string; type?: string; bind?: string; edits?: string[] }[], data: any, warnings: string[]): string[] {
  const created = [];
  for (const c of components) {
    if (INPUT_TYPES.has(c.type) && ensurePath(data, c.bind, defaultFor(c.type))) created.push(c.bind);
    for (const p of refPaths(c)) {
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
 * 返回 { ok, surface: { title, components, data }, errors, warnings }。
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
  ensureBindings(graph.components, data, warnings);
  return { ok: true, surface: { title, components: graph.components, data }, errors, warnings };
}

/* ------------------------------------------------------------------ */
/* 补丁                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 把补丁应用到工作台状态（纯函数，不改入参）。
 * patch = { data: { 路径: 新值 }, components: [完整组件...], remove: [id...] }
 * 返回 { ok, components, data, appliedPaths, changedPaths, errors, warnings }：
 *   appliedPaths 是成功写入的路径，changedPaths 是值真的变了的路径（落库时只给这些路径记新版本）。
 */
export function applyPatch(
  surface: { data: any; components: { id: string; type?: string; [k: string]: any }[] },
  patch: { data?: Record<string, unknown>; components?: unknown[]; remove?: string[] },
) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const data = clone(surface.data);
  const applied: string[] = [];
  const changed: string[] = [];

  const entries = Object.entries(patch.data || {});
  if (entries.length > LIMITS.patchPaths) return { ok: false, errors: ['补丁改动的路径太多'], warnings };
  for (const [path, value] of entries) {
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

  for (const p of ensureBindings(graph.components, data, warnings)) {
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
export function normalizePatch(input: unknown, surface: { data: any; components: { id: string; type?: string; [k: string]: any }[] }) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const raw = isPlainObject(input) ? input.patch : null;
  if (!isPlainObject(raw)) return { ok: false, errors: ['补丁必须是 {"patch": {...}}'], warnings };
  if (raw.data !== undefined && !isPlainObject(raw.data)) errors.push('patch.data 必须是对象');
  if (raw.components !== undefined && !Array.isArray(raw.components)) errors.push('patch.components 必须是数组');
  if (raw.remove !== undefined && !Array.isArray(raw.remove)) errors.push('patch.remove 必须是数组');
  if (errors.length) return { ok: false, errors, warnings };

  const patch: { data: Record<string, unknown>; components: unknown[]; remove: string[] } =
    { data: (raw.data as Record<string, unknown>) || {}, components: raw.components || [], remove: raw.remove || [] };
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
  return { ok: true, patch: { data, components, remove }, errors, warnings: [...warnings, ...dry.warnings] };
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

  const resolved: Record<string, unknown> = {};
  for (const [k, spec] of Object.entries(declared)) {
    if (isPathRef(spec)) {
      const value = getPath(effective, spec.path) ?? null;
      resolved[k] = value;
      if ((surface.fieldRev[spec.path] || 0) > baseRevision) stale.push(spec.path);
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
