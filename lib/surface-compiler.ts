/**
 * 流式增量工作台编译器（Streaming Surface Compiler）。
 *
 * 把 NDJSON / JSONL 逐行原子编译指令实时校验并转换为：
 *   1. 前端可渐进挂载的 `surface_op` 流（允许父组件先于子组件到达，前端用骨架占位）；
 *   2. 面向用户的语义构建轨迹 `surface_trace`（基于真实编译事件聚合，不造假进度条）；
 *   3. 终态经过 `normalizeSurface` / `normalizePatch` 严格验收的完整工作台或补丁。
 *
 * 既可直接挂在 Hermes 的 ```surface-ops 围栏流上，也供 M3 的独立 GUI Synthesizer 子代理复用。
 */
import crypto from 'node:crypto';
import {
  INPUT_TYPES,
  LIMITS,
  getPath,
  isDerivedPath,
  isReservedDerived,
  normalizeComponent,
  normalizeComputed,
  normalizePatch,
  normalizeSurface,
  parsePath,
  setPath,
  validValue,
  type ComputedExpr,
  type SurfaceLike,
} from '../public/surface-contract.js';
import type {
  SseSurfaceOpEvt,
  SseSurfaceStartEvt,
  SseSurfaceTraceEvt,
  SurfaceStreamOp,
  SurfaceTraceItem,
} from './types.js';

export const SURFACE_OPS_FENCE = /^ {0,3}```surface-ops[ \t]*\r?$/;
export const UI_BRIEF_FENCE = /^ {0,3}```ui-brief[ \t]*\r?$/;
const MAX_OPS = 240;

const isPlainObject = (v: unknown): v is Record<string, any> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** 在 create 模式下按路径自动创建中间对象并写入值（严禁写入原型链键） */
function setPathCreating(root: Record<string, any>, path: string, value: unknown): boolean {
  const keys = parsePath(path);
  if (!keys || !keys.length) return false;
  let cur: any = root;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const k = keys[i];
    if (!isPlainObject(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
  return true;
}

const LAYOUT_TYPES = new Set(['Column', 'Row', 'Card', 'Divider']);

function componentPhase(type: string): { key: string; label: string } {
  if (LAYOUT_TYPES.has(type)) return { key: 'layout', label: '搭建页面框架' };
  if (INPUT_TYPES.has(type)) return { key: 'controls', label: '挂载交互控件' };
  if (type === 'Script') return { key: 'script', label: '装配自定义交互岛' };
  return { key: 'views', label: '装配数据视图与动作' };
}

const TYPE_LABELS: Record<string, string> = {
  Column: '主框架',
  Row: '横向排布',
  Card: '卡片区块',
  Divider: '分隔线',
  Heading: '标题',
  Text: '说明文本',
  Badge: '状态标签',
  Metric: '指标卡',
  Bar: '进度条',
  Table: '数据表格',
  Slider: '滑块',
  TagFilter: '标签筛选',
  TextField: '输入框',
  TextArea: '多行输入',
  Select: '下拉选择',
  Choice: '单选组',
  Checkbox: '开关',
  Button: '动作按钮',
  Script: '交互岛',
};

function componentDisplayLabel(c: Record<string, any>): string {
  if (typeof c.label === 'string' && c.label) return c.label;
  if (typeof c.title === 'string' && c.title) return c.title;
  if (typeof c.text === 'string' && c.text) return c.text.slice(0, 16);
  return TYPE_LABELS[c.type] || c.type || c.id;
}

export interface CompilerEmit {
  (evt: SseSurfaceStartEvt | SseSurfaceOpEvt | SseSurfaceTraceEvt): void;
}

export interface CompileCreateResult {
  ok: boolean;
  mode: 'create';
  streamId: string;
  surface?: {
    title: string;
    components: { id: string; type?: string; [k: string]: any }[];
    data: Record<string, unknown>;
    computed?: Record<string, ComputedExpr>;
  };
  trace: SurfaceTraceItem[];
  errors: string[];
  warnings: string[];
  stats: { ops: number; components: number; computed: number; durationMs: number };
}

export interface CompilePatchResult {
  ok: boolean;
  mode: 'patch';
  streamId: string;
  patch?: {
    data: Record<string, unknown>;
    components: { id: string; type?: string; [k: string]: any }[];
    remove: string[];
    computed?: Record<string, unknown>;
  };
  changedComponentIds: string[];
  changedPaths: string[];
  trace: SurfaceTraceItem[];
  errors: string[];
  warnings: string[];
  stats: { ops: number; components: number; computed: number; durationMs: number };
}

export class SurfaceStreamCompiler {
  readonly streamId: string;
  readonly mode: 'create' | 'patch';
  readonly surfaceId?: string;
  readonly startedAt: number;

  private readonly emit: CompilerEmit;
  private readonly baseSurface: SurfaceLike | null;
  private buf = '';
  private seq = 0;
  private opCount = 0;
  private started = false;
  private finished = false;
  private badLines = 0;

  private title = '';
  private data: Record<string, any> = {};
  private componentsById = new Map<string, { id: string; type: string; [k: string]: any }>();
  private computed: Record<string, ComputedExpr> = {};

  // patch 模式专用变更记录
  private patchData: Record<string, unknown> = {};
  private patchCompIds = new Set<string>();
  private patchRemoveIds = new Set<string>();
  private patchComputed: Record<string, unknown> = {};
  private hasPatchComputed = false;

  private warnings: string[] = [];
  private traceMap = new Map<string, { item: SurfaceTraceItem; startedAt: number; names: string[]; count: number }>();
  private traceOrder: string[] = [];
  private activeTraceId: string | null = null;

  constructor(opts: {
    mode: 'create' | 'patch';
    baseSurface?: SurfaceLike | null;
    surfaceId?: string;
    title?: string;
    streamId?: string;
    emit?: CompilerEmit;
  }) {
    this.mode = opts.mode;
    this.surfaceId = opts.surfaceId;
    this.streamId = opts.streamId || `st-${crypto.randomBytes(6).toString('hex')}`;
    this.emit = opts.emit || (() => {});
    this.startedAt = Date.now();
    this.baseSurface = opts.baseSurface || null;

    if (opts.mode === 'patch' && opts.baseSurface) {
      this.title = opts.title || '';
      this.data = clone(opts.baseSurface.data || {});
      for (const c of opts.baseSurface.components || []) {
        this.componentsById.set(c.id, clone(c) as { id: string; type: string; [k: string]: any });
      }
      this.computed = clone((opts.baseSurface.computed || {}) as Record<string, ComputedExpr>);
    } else if (opts.title) {
      this.title = opts.title;
    }
  }

  /** 启动流式推送（幂等，只发一次 surface_start） */
  start(initialTitle?: string): void {
    if (this.started) return;
    this.started = true;
    if (initialTitle && !this.title) this.title = initialTitle;
    this.emit({
      type: 'surface_start',
      streamId: this.streamId,
      mode: this.mode,
      ...(this.surfaceId ? { surfaceId: this.surfaceId } : {}),
      ...(this.title ? { title: this.title } : {}),
    });
  }

  private completeActiveTrace(): void {
    if (!this.activeTraceId) return;
    const entry = this.traceMap.get(this.activeTraceId);
    if (entry && entry.item.status === 'running') {
      entry.item.status = 'done';
      entry.item.ms = Math.max(1, Date.now() - entry.startedAt);
      this.emit({ type: 'surface_trace', streamId: this.streamId, item: { ...entry.item } });
    }
    this.activeTraceId = null;
  }

  private touchTrace(id: string, label: string, detail?: string, opts?: { name?: string; status?: 'running' | 'done' | 'warn' }): void {
    let entry = this.traceMap.get(id);
    if (!entry) {
      if (this.activeTraceId && this.activeTraceId !== id) this.completeActiveTrace();
      entry = {
        item: { id, label, status: opts?.status || 'running', ...(detail ? { detail } : {}) },
        startedAt: Date.now(),
        names: [],
        count: 0,
      };
      this.traceMap.set(id, entry);
      this.traceOrder.push(id);
    } else if (this.activeTraceId && this.activeTraceId !== id && entry.item.status !== 'done') {
      this.completeActiveTrace();
    }
    entry.count += 1;
    if (opts?.name && !entry.names.includes(opts.name) && entry.names.length < 4) {
      entry.names.push(opts.name);
    }
    if (detail !== undefined) {
      entry.item.detail = detail;
    } else if (entry.names.length) {
      entry.item.detail = entry.count > entry.names.length
        ? `${entry.names.join(' · ')} 等 ${entry.count} 项`
        : entry.names.join(' · ');
    }
    if (opts?.status) entry.item.status = opts.status;
    if (entry.item.status === 'running') this.activeTraceId = id;
    else {
      entry.item.ms = Math.max(1, Date.now() - entry.startedAt);
      if (this.activeTraceId === id) this.activeTraceId = null;
    }
    this.emit({ type: 'surface_trace', streamId: this.streamId, item: { ...entry.item } });
  }

  private emitOp(op: SurfaceStreamOp): void {
    this.seq += 1;
    this.emit({ type: 'surface_op', streamId: this.streamId, seq: this.seq, op });
  }

  /** 喂入一段原始文本流块（支持任意位置断行与外层 markdown 围栏） */
  feed(chunk: string): void {
    if (this.finished || !chunk) return;
    if (!this.started) this.start();
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      this.processLine(line);
    }
  }

  /** 直接喂入单条已解析的 Op（便于单元测试或结构化调用方） */
  applyOp(raw: unknown): boolean {
    if (this.finished) return false;
    if (!this.started) this.start();
    return this.handleOp(raw);
  }

  private processLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) return;
    // 跳过模型可能误包的外层 markdown 围栏或非 JSON 注释行
    if (line.startsWith('```') || line.startsWith('~~~') || line.startsWith('//')) return;
    if (!line.startsWith('{')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.badLines += 1;
      this.warnings.push(`跳过无法解析的指令行（第 ${this.badLines} 处）`);
      return;
    }
    this.handleOp(parsed);
  }

  private handleOp(raw: unknown): boolean {
    if (!isPlainObject(raw) || typeof raw.op !== 'string') {
      this.warnings.push('忽略缺少 op 字段的流式指令');
      return false;
    }
    if (raw.op === 'done') {
      this.completeActiveTrace();
      return true;
    }
    if (this.opCount >= MAX_OPS) {
      this.warnings.push(`流式指令超过上限（${MAX_OPS}），已忽略多余指令`);
      return false;
    }
    this.opCount += 1;

    switch (raw.op) {
      case 'meta': {
        const title = typeof raw.title === 'string' && raw.title.trim().length <= 80 ? raw.title.trim() : '';
        if (!title) {
          this.warnings.push('meta 指令缺少有效 title，已忽略');
          return false;
        }
        const ambiguities = Array.isArray(raw.ambiguities)
          ? raw.ambiguities.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8)
          : undefined;
        this.title = title;
        const op: SurfaceStreamOp = ambiguities?.length ? { op: 'meta', title, ambiguities } : { op: 'meta', title };
        this.emitOp(op);
        this.touchTrace(
          'meta',
          this.mode === 'patch' ? '定位局部更新范围' : '确定工作台主题',
          ambiguities?.length ? `${title}（${ambiguities.length} 项待决策维度）` : title,
          { status: 'done' },
        );
        return true;
      }

      case 'step': {
        const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 80) : '';
        if (!label) return false;
        const detail = typeof raw.detail === 'string' ? raw.detail.trim().slice(0, 120) : undefined;
        this.emitOp(detail ? { op: 'step', label, detail } : { op: 'step', label });
        this.touchTrace(`step-${this.opCount}`, label, detail, { status: 'running' });
        return true;
      }

      case 'data': {
        const path = raw.path;
        if (typeof path !== 'string' || !parsePath(path) || isReservedDerived(path)) {
          this.warnings.push(`data 指令路径非法：${String(path)}`);
          return false;
        }
        if (!validValue(raw.value)) {
          this.warnings.push(`data 指令值无效：${path}`);
          return false;
        }
        const nextData = clone(this.data);
        const ok = this.mode === 'patch'
          ? (getPath(nextData, path) !== undefined && setPath(nextData, path, clone(raw.value)))
          : setPathCreating(nextData, path, clone(raw.value));
        if (!ok || JSON.stringify(nextData).length > LIMITS.dataBytes) {
          this.warnings.push(`data 指令无法写入或超体积上限：${path}`);
          return false;
        }
        this.data = nextData;
        if (this.mode === 'patch') this.patchData[path] = clone(raw.value);
        this.emitOp({ op: 'data', path, value: clone(raw.value) });
        const detail = Array.isArray(raw.value) ? `${path}（${raw.value.length} 项）` : path;
        this.touchTrace('data', '注入结构化数据', undefined, { name: detail, status: 'running' });
        return true;
      }

      case 'data_append': {
        const path = raw.path;
        if (typeof path !== 'string' || !parsePath(path) || isReservedDerived(path) || !Array.isArray(raw.items) || !raw.items.length) {
          this.warnings.push(`data_append 指令无效：${String(path)}`);
          return false;
        }
        const nextData = clone(this.data);
        let cur = getPath(nextData, path);
        if (cur === undefined && this.mode === 'create') {
          setPathCreating(nextData, path, []);
          cur = getPath(nextData, path);
        }
        if (!Array.isArray(cur)) {
          this.warnings.push(`data_append 目标不是数组：${path}`);
          return false;
        }
        if (cur.length + raw.items.length > LIMITS.dataArray) {
          this.warnings.push(`data_append 超过数组长度上限：${path}`);
          return false;
        }
        for (const item of raw.items) {
          if (!validValue(item)) {
            this.warnings.push(`data_append 含无效条目：${path}`);
            return false;
          }
          cur.push(clone(item));
        }
        if (JSON.stringify(nextData).length > LIMITS.dataBytes) {
          this.warnings.push(`data_append 超过 data 体积上限：${path}`);
          return false;
        }
        this.data = nextData;
        if (this.mode === 'patch') this.patchData[path] = clone(cur);
        this.emitOp({ op: 'data_append', path, items: clone(raw.items) });
        this.touchTrace('data', '注入结构化数据', `${path}（累计 ${cur.length} 项）`, { status: 'running' });
        return true;
      }

      case 'component': {
        const comp = normalizeComponent(raw.value);
        if (!comp) {
          this.warnings.push('流式指令丢弃了一个无效组件');
          return false;
        }
        if (!this.componentsById.has(comp.id) && this.componentsById.size >= LIMITS.components) {
          this.warnings.push('组件总数达到上限，已忽略多余组件');
          return false;
        }
        this.componentsById.set(comp.id, comp);
        if (this.mode === 'patch') {
          this.patchCompIds.add(comp.id);
          this.patchRemoveIds.delete(comp.id);
        }
        this.emitOp({ op: 'component', value: comp });
        const phase = componentPhase(comp.type);
        this.touchTrace(`phase-${phase.key}`, phase.label, undefined, { name: componentDisplayLabel(comp), status: 'running' });
        return true;
      }

      case 'compute': {
        const path = raw.path;
        if (!isDerivedPath(path)) {
          this.warnings.push(`compute 路径必须位于 /derived/ 下：${String(path)}`);
          return false;
        }
        const candidate: Record<string, unknown> = { ...this.computed };
        if (raw.expr === null && this.mode === 'patch') {
          delete candidate[path];
        } else {
          candidate[path] = raw.expr;
        }
        const checked = normalizeComputed(candidate);
        if (!checked.ok) {
          this.warnings.push(`compute 指令被拒绝（${path}）：${checked.errors.join('；')}`);
          return false;
        }
        this.computed = checked.computed;
        if (this.mode === 'patch') {
          this.hasPatchComputed = true;
          this.patchComputed[path] = raw.expr === null ? null : checked.computed[path];
        }
        if (raw.expr !== null) {
          this.emitOp({ op: 'compute', path, expr: checked.computed[path] });
        }
        const count = Object.keys(this.computed).length;
        this.touchTrace('compute', '接入响应式计算图', `${count} 条本地实时计算规则`, { status: 'running' });
        return true;
      }

      case 'remove': {
        if (this.mode !== 'patch') return false;
        const id = raw.id;
        if (typeof id !== 'string' || !id || id === 'root' || !this.componentsById.has(id)) {
          this.warnings.push(`remove 指令无效或目标不存在：${String(id)}`);
          return false;
        }
        this.componentsById.delete(id);
        this.patchCompIds.delete(id);
        this.patchRemoveIds.add(id);
        this.emitOp({ op: 'remove', id });
        this.touchTrace('remove', '清理冗余组件', undefined, { name: id, status: 'running' });
        return true;
      }

      default:
        this.warnings.push(`忽略未知流式指令 op=${raw.op}`);
        return false;
    }
  }

  getTrace(): SurfaceTraceItem[] {
    return this.traceOrder
      .map((id) => this.traceMap.get(id)?.item)
      .filter((x): x is SurfaceTraceItem => !!x)
      .map((x) => ({ ...x }));
  }

  /** 终态固化：冲刷尾部缓冲、关掉进行中轨迹并执行全图契约验收 */
  finalize(): CompileCreateResult | CompilePatchResult {
    if (!this.finished) {
      if (this.buf.trim()) {
        const tail = this.buf;
        this.buf = '';
        this.processLine(tail);
      }
      this.finished = true;
      this.completeActiveTrace();
    }

    const durationMs = Math.max(1, Date.now() - this.startedAt);
    const trace = this.getTrace();

    if (this.mode === 'patch') {
      if (!this.baseSurface) {
        return {
          ok: false,
          mode: 'patch',
          streamId: this.streamId,
          changedComponentIds: [],
          changedPaths: [],
          trace,
          errors: ['缺少补丁基线工作台'],
          warnings: [...this.warnings],
          stats: { ops: this.opCount, components: 0, computed: Object.keys(this.computed).length, durationMs },
        };
      }
      const patchObj = {
        patch: {
          data: this.patchData,
          components: [...this.patchCompIds].map((id) => this.componentsById.get(id)).filter(Boolean),
          remove: [...this.patchRemoveIds],
          ...(this.hasPatchComputed ? { computed: this.patchComputed } : {}),
        },
      };
      const checked = normalizePatch(patchObj, this.baseSurface);
      const warnings = [...this.warnings, ...checked.warnings];
      if (!checked.ok) {
        return {
          ok: false,
          mode: 'patch',
          streamId: this.streamId,
          changedComponentIds: [],
          changedPaths: [],
          trace,
          errors: checked.errors,
          warnings,
          stats: { ops: this.opCount, components: patchObj.patch.components.length, computed: Object.keys(this.computed).length, durationMs },
        };
      }
      return {
        ok: true,
        mode: 'patch',
        streamId: this.streamId,
        patch: checked.patch as CompilePatchResult['patch'],
        changedComponentIds: [...this.patchCompIds],
        changedPaths: Object.keys(checked.patch.data || {}),
        trace,
        errors: [],
        warnings,
        stats: { ops: this.opCount, components: checked.patch.components.length, computed: Object.keys(this.computed).length, durationMs },
      };
    }

    // create 模式：流式期间允许前向 children 引用，终态清理未到达的孤悬引用后再过 normalizeSurface
    const components = [...this.componentsById.values()].map((c) => {
      if (!Array.isArray(c.children)) return clone(c);
      const copy = clone(c);
      const kept: string[] = [];
      for (const kid of copy.children) {
        if (this.componentsById.has(kid)) kept.push(kid);
        else this.warnings.push(`前向引用的子组件未到达，已跳过：${c.id} → ${kid}`);
      }
      copy.children = kept;
      return copy;
    });

    const candidate = {
      title: this.title || '工作台',
      components,
      data: this.data,
      ...(Object.keys(this.computed).length ? { computed: this.computed } : {}),
    };
    const checked = normalizeSurface(candidate);
    const warnings = [...this.warnings, ...checked.warnings];
    if (!checked.ok) {
      return {
        ok: false,
        mode: 'create',
        streamId: this.streamId,
        trace,
        errors: checked.errors,
        warnings,
        stats: { ops: this.opCount, components: components.length, computed: Object.keys(this.computed).length, durationMs },
      };
    }
    return {
      ok: true,
      mode: 'create',
      streamId: this.streamId,
      surface: checked.surface,
      trace,
      errors: [],
      warnings,
      stats: {
        ops: this.opCount,
        components: checked.surface.components.length,
        computed: Object.keys(checked.surface.computed || {}).length,
        durationMs,
      },
    };
  }
}

/**
 * 增量围栏剥离器：识别正文里的 ```surface-ops 与 ```ui-brief 围栏，
 * 在流式接收期间实时把正文推给聊天区、把 ```surface-ops 喂给 SurfaceStreamCompiler、
 * 并把 ```ui-brief 静默截获留给下游 GUI Synthesizer，不让原始 JSON 在聊天泡泡里闪烁。
 */
export class StreamingFenceSplitter {
  private buf = '';
  private fenceKind: null | 'surface-ops' | 'ui-brief' = null;
  private fenceClosed = false;
  private readonly onProse: (text: string) => void;
  private readonly onFenceStart: () => void;
  private readonly onFenceChunk: (text: string) => void;
  private readonly onFenceEnd: () => void;
  private readonly onBriefStart?: () => void;
  private readonly onBriefChunk?: (text: string) => void;
  private readonly onBriefEnd?: () => void;

  constructor(handlers: {
    onProse: (text: string) => void;
    onFenceStart: () => void;
    onFenceChunk: (text: string) => void;
    onFenceEnd: () => void;
    onBriefStart?: () => void;
    onBriefChunk?: (text: string) => void;
    onBriefEnd?: () => void;
  }) {
    this.onProse = handlers.onProse;
    this.onFenceStart = handlers.onFenceStart;
    this.onFenceChunk = handlers.onFenceChunk;
    this.onFenceEnd = handlers.onFenceEnd;
    this.onBriefStart = handlers.onBriefStart;
    this.onBriefChunk = handlers.onBriefChunk;
    this.onBriefEnd = handlers.onBriefEnd;
  }

  get foundFence(): boolean {
    return this.fenceKind === 'surface-ops' || this.fenceClosed;
  }

  feed(chunk: string): void {
    if (!chunk) return;
    this.buf += chunk;
    // 按完整行切分处理，避免围栏头被拆在两个 SSE chunk 边界上漏判
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const lineWithNl = this.buf.slice(0, nl + 1);
      this.buf = this.buf.slice(nl + 1);
      this.processLine(lineWithNl);
    }
    // 若当前未进入围栏且缓冲首部不可能形成受管围栏，可提前吐出正文以保持逐字流畅度
    if (!this.fenceKind && !this.fenceClosed && this.buf && !this.couldStartFence(this.buf)) {
      const safe = this.buf;
      this.buf = '';
      this.onProse(safe);
    }
  }

  flush(): void {
    if (this.buf) {
      const tail = this.buf;
      this.buf = '';
      this.processLine(tail);
    }
    if (this.fenceKind) {
      const kind = this.fenceKind;
      this.fenceKind = null;
      this.fenceClosed = true;
      if (kind === 'surface-ops') this.onFenceEnd();
      else this.onBriefEnd?.();
    }
  }

  private couldStartFence(s: string): boolean {
    const trimmed = s.replace(/^ {0,3}/, '');
    if (!trimmed) return true;
    const candidates = this.onBriefStart ? ['```surface-ops', '```ui-brief'] : ['```surface-ops'];
    return candidates.some((prefix) => (trimmed.length <= prefix.length ? prefix.startsWith(trimmed) : trimmed.startsWith(prefix)));
  }

  private processLine(lineWithNl: string): void {
    const line = lineWithNl.replace(/\r?\n$/, '');
    if (!this.fenceKind) {
      if (!this.fenceClosed && SURFACE_OPS_FENCE.test(line)) {
        this.fenceKind = 'surface-ops';
        this.onFenceStart();
        return;
      }
      if (!this.fenceClosed && this.onBriefStart && UI_BRIEF_FENCE.test(line)) {
        this.fenceKind = 'ui-brief';
        this.onBriefStart();
        return;
      }
      this.onProse(lineWithNl);
    } else {
      if (/^ {0,3}`{3,}[ \t]*$/.test(line)) {
        const kind = this.fenceKind;
        this.fenceKind = null;
        this.fenceClosed = true;
        if (kind === 'surface-ops') this.onFenceEnd();
        else this.onBriefEnd?.();
        return;
      }
      if (this.fenceKind === 'surface-ops') this.onFenceChunk(lineWithNl);
      else this.onBriefChunk?.(lineWithNl);
    }
  }
}
