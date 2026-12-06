/**
 * 工作台渲染器 —— 把服务端快照画成可信组件。
 *
 * 约束（v1）：
 *   - 只渲染 surface-contract.js 里列出的组件，全部用 createElement + textContent，
 *     模型给的内容永远不进 innerHTML；没有模型生成的脚本、样式或外链。
 *   - 输入框显示「快照 + 本地草稿」：服务端没碰过的草稿原样保留，
 *     服务端改过且值不同的字段挂冲突条，由用户选边，绝不静默覆盖。
 *   - 组件结构没变时只同步值，不重建 DOM——用户正在打字时焦点和光标不受影响。
 *   - 桌面浏览器与安卓 WebView 共用这一份（localStorage 已开启，草稿可用）。
 */
import {
  evalVisibleWhen,
  evaluateComputed,
  formatValue,
  getPath,
  INPUT_TYPES,
  isPathRef,
  parsePath,
  scriptReadPaths,
  setPath,
  sliceData,
  validValue,
  LIMITS,
  type VisibleWhenRule,
} from './surface-contract.js';
import { hooks, state } from './store.js';

/* 工作台文档是模型产出的动态 JSON：组件的字段随 type 变，这里只钉住渲染器真正读到的
   那几个，其余留给索引签名。刻意不复用 lib/types 的 Surface——那是落库结构
   （id 而非 surfaceId），硬套会把两套结构缠在一起。 */
interface Component {
  id: string;
  type?: string;
  bind?: string;
  label?: string;
  text?: unknown;
  title?: string;
  hint?: string;
  placeholder?: string;
  children?: string[];
  options?: unknown;
  columns?: { key: string; label: string }[];
  reads?: string[];
  edits?: string[];
  action?: string;
  script?: boolean;
  payload?: unknown;
  height?: number;
  [k: string]: any;
}
type Data = Record<string, unknown>;
/** 一个路径上的未提交草稿；conflict 是服务端改过且值不同的那一版 */
interface Draft { value?: unknown; conflict?: { rev: number; value: unknown } | null }
interface TraceItem {
  id: string;
  label: string;
  status: 'running' | 'done' | 'warn';
  detail?: string;
  ms?: number;
}
interface Snapshot {
  surfaceId: string;
  status: 'active' | 'archived';
  revision: number;
  title: string;
  components: Component[];
  data: Data;
  computed?: Record<string, any> | null;
  buildTrace?: TraceItem[] | null;
  fieldRev: Record<string, number>;
  archivedReason?: string | null;
  actions: { state: string; error?: string | null }[];
}

/** 组件渲染上下文，由 createSurfaceView 组装（见文件后半） */
interface RenderCtx {
  surfaceId: string;
  getData: () => Data;
  getDrafts: () => Record<string, Draft>;
  getSnapshot: () => Snapshot;
  onDraft: (path: string, value: unknown) => void;
  onResolve: (path: string, choice: 'server' | 'mine') => void;
  onAction: (button: Component) => void;
  isBusy: () => boolean;
  requestScriptAction: (req: { componentId: string; action: string; label?: string; payload?: unknown }) => void;
  registerIsland: (h: (e: MessageEvent) => void) => void;
  unregisterIsland: (h: (e: MessageEvent) => void) => void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
const textOf = (spec: string | number | { path?: string } | null | undefined, data: Data) => {
  if (typeof spec === 'string') return spec;
  if (typeof spec === 'number') return String(spec);
  return formatValue(getPath(data, String(spec?.path ?? '')));
};
const numOf = (spec: unknown, data: Data): number => {
  const raw = isPathRef(spec) ? getPath(data, spec.path) : spec;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
};

let controlSeq = 0;
const nextControlId = (surfaceId: string) => `sf-${surfaceId.slice(3)}-${++controlSeq}`;

/* 选项既可以是 "值" 字符串，也可以是 { value, label }；工具函数的入参用 unknown，
   免得每个调用点都为「这到底是哪一种」写一次断言 */
const optionValue = (o: unknown) => (typeof o === 'string' ? o : String((o as { value?: unknown })?.value ?? ''));
const optionLabel = (o: unknown) => {
  if (typeof o === 'string') return o;
  const item = o as { label?: unknown; value?: unknown } | null | undefined;
  return String(item?.label ?? item?.value ?? '');
};

/* 图标是常量 SVG（不含任何模型内容），所以可以用 innerHTML；模型给的字符串一律走 textContent */
const ICONS = {
  workbench: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M9.5 9.5V20"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  spinner: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.5v.01"/></svg>',
  conflict: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4 2.8 20h18.4L12 4Z"/><path d="M12 10v4M12 17v.01"/></svg>',
  expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>',
  collapse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h16M4 15h16"/></svg>',
};
const icon = (name: keyof typeof ICONS, cls = '') => {
  const node = el('span', `s-ico${cls ? ` ${cls}` : ''}`);
  node.innerHTML = ICONS[name] || '';
  node.setAttribute('aria-hidden', 'true');
  return node;
};

/* ------------------------------------------------------------------ */
/* 输入组件                                                             */
/* ------------------------------------------------------------------ */

function createInput(c: Component, ctx: RenderCtx) {
  // 容器只拿 s-kind-* ：控件自己用 s-select / s-textarea 这类类名，重名会让容器也套上控件的样式
  const wrap = el('div', `s-field s-kind-${c.type.toLowerCase()}`);
  const flag = el('span', 's-draft-flag', '未提交');
  flag.hidden = true;
  const hint = c.hint ? el('p', 's-hint', c.hint) : null;
  const conflict = el('div', 's-conflict');
  conflict.hidden = true;
  const conflictText = el('p', 's-conflict-text');
  const useServer = el('button', 's-btn v-secondary', '用 Hermes 的');
  const keepMine = el('button', 's-btn v-secondary', '保留我的');
  useServer.type = keepMine.type = 'button';
  useServer.addEventListener('click', () => ctx.onResolve(c.bind, 'server'));
  keepMine.addEventListener('click', () => ctx.onResolve(c.bind, 'mine'));
  const conflictActions = el('div', 's-conflict-actions');
  conflictActions.append(useServer, keepMine);
  conflict.append(icon('conflict'), conflictText, conflictActions);

  // 控件类型在四个分支里各不相同，统一成 HTMLElement；每个分支自己用带类型的别名操作
  let control: HTMLElement;
  let read: () => unknown = () => null;
  let write: (v: unknown) => void = () => {};
  let focused: () => boolean = () => false;
  let disable: (v: boolean) => void = () => {};
  let renderOptions: (data: Data) => void = () => {};
  let paintChoice: () => void = () => {};

  // 输入框里的文字和「服务端值的文本形式」一样时不算改动（服务端可能是数字/布尔）
  const emitText = (raw: string) => {
    const server = getPath(ctx.getSnapshot().data, c.bind);
    const same = typeof server === 'string' ? raw === server
      : (server === null || server === undefined ? raw === '' : formatValue(server) === raw);
    ctx.onDraft(c.bind, same ? server : raw);
  };

  if (c.type === 'Checkbox') {
    const label = el('label', 's-check');
    const box = el('input', 's-checkbox');
    control = box;
    box.type = 'checkbox';
    box.id = nextControlId(ctx.surfaceId);
    const text = el('span', 's-check-text', c.label);
    label.append(box, text, flag);
    wrap.append(label);
    read = () => box.checked;
    write = (v) => { box.checked = v === true; };
    focused = () => document.activeElement === box;
    disable = (v) => { box.disabled = v; };
    box.addEventListener('change', () => ctx.onDraft(c.bind, box.checked));
  } else {
    const head = el('div', 's-label-row');
    const label = el('label', 's-label', c.label);
    head.append(label, flag);
    wrap.append(head);

    if (c.type === 'Slider') {
      const readout = el('span', 's-slider-val');
      head.append(readout);
      const range = el('input', 's-slider');
      range.type = 'range';
      range.id = nextControlId(ctx.surfaceId);
      label.htmlFor = range.id;
      range.min = String(c.min);
      range.max = String(c.max);
      range.step = String(c.step ?? 1);
      const fmtVal = (n: number) => `${n}${c.unit ? ` ${c.unit}` : ''}`;
      const bounds = el('div', 's-slider-bounds');
      bounds.append(el('span', '', fmtVal(c.min)), el('span', '', fmtVal(c.max)));
      control = range;
      read = () => Number(range.value);
      write = (v) => {
        const n = typeof v === 'number' && Number.isFinite(v) ? v : Number(v);
        const clamped = Number.isFinite(n) ? Math.min(c.max, Math.max(c.min, n)) : c.min;
        range.value = String(clamped);
        readout.textContent = fmtVal(clamped);
      };
      focused = () => document.activeElement === range;
      disable = (v) => { range.disabled = v; };
      range.addEventListener('input', () => {
        const n = Number(range.value);
        if (!Number.isFinite(n)) return;
        readout.textContent = fmtVal(n);
        ctx.onDraft(c.bind, n);
      });
      wrap.append(range, bounds);
    } else if (c.type === 'TagFilter') {
      const group = el('div', 's-tags');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', c.label);
      const single = c.mode === 'single';
      let buttons: HTMLButtonElement[] = [];
      let optionSig: string | null = null;
      let selected: string[] = [];
      const paintTags = () => {
        for (const btn of buttons) {
          const on = selected.includes(btn.dataset.value || '');
          btn.classList.toggle('is-on', on);
          btn.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
      };
      renderOptions = (data) => {
        const source = isPathRef(c.options) ? getPath(data, c.options.path) : c.options;
        const list = Array.isArray(source) ? source.slice(0, 50) : [];
        const sig = JSON.stringify(list);
        if (sig === optionSig) return;
        optionSig = sig;
        const focusedVal = buttons.find((b) => b === document.activeElement)?.dataset.value ?? null;
        buttons = list.map((o) => {
          const val = optionValue(o);
          const btn = el('button', 's-tag', optionLabel(o));
          btn.type = 'button';
          btn.dataset.value = val;
          btn.addEventListener('click', () => {
            if (single) {
              const next = selected[0] === val ? null : val;
              selected = next ? [next] : [];
              paintTags();
              ctx.onDraft(c.bind, next);
            } else {
              const has = selected.includes(val);
              const nextSet = new Set(has ? selected.filter((x) => x !== val) : [...selected, val]);
              // 按选项顺序归一化数组，避免顺序差异触发无意义草稿
              selected = buttons.map((b) => b.dataset.value || '').filter((x) => nextSet.has(x));
              paintTags();
              ctx.onDraft(c.bind, [...selected]);
            }
          });
          return btn;
        });
        group.replaceChildren(...buttons);
        paintTags();
        if (focusedVal !== null) buttons.find((b) => b.dataset.value === focusedVal)?.focus({ preventScroll: true });
      };
      control = group;
      disable = (v) => { for (const b of buttons) b.disabled = v; };
      read = () => (single ? (selected[0] ?? null) : [...selected]);
      write = (v) => {
        if (single) selected = typeof v === 'string' && v ? [v] : [];
        else selected = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
        paintTags();
      };
      focused = () => group.contains(document.activeElement);
      wrap.append(group);
    } else if (c.type === 'Choice') {
      const group = el('div', 's-choice-opts');
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-label', c.label);
      const name = nextControlId(ctx.surfaceId);
      let radios: HTMLInputElement[] = [];
      let optionSig: string | null = null;
      // 选中态画在 label 上（.is-on），不依赖 :has()——旧版安卓 WebView 不认
      paintChoice = () => { for (const r of radios) r.parentElement?.classList.toggle('is-on', r.checked); };
      renderOptions = (data) => {
        const source = isPathRef(c.options) ? getPath(data, c.options.path) : c.options;
        const list = Array.isArray(source) ? source.slice(0, 50) : [];
        const sig = JSON.stringify(list);
        if (sig === optionSig) return;
        optionSig = sig;
        // 重建会销毁当前聚焦的那个 radio：记下「哪个 value 聚焦/选中」，重建后还原
        const focusedValue = radios.find((r) => r === document.activeElement || r.parentElement?.contains(document.activeElement))?.value ?? null;
        const checkedValue = radios.find((r) => r.checked)?.value ?? null;
        radios = list.map((o) => {
          const opt = el('label', 's-choice-opt');
          const radio = el('input');
          radio.type = 'radio';
          radio.name = name;
          radio.value = optionValue(o);
          radio.addEventListener('change', () => {
            paintChoice();
            if (radio.checked) emitText(radio.value);
          });
          opt.append(radio, el('span', '', optionLabel(o)));
          return radio;
        });
        group.replaceChildren(...radios.map((r) => r.parentElement));
        if (checkedValue !== null) for (const r of radios) r.checked = r.value === checkedValue;
        paintChoice();
        if (focusedValue !== null) radios.find((r) => r.value === focusedValue)?.focus({ preventScroll: true });
      };
      control = group;
      disable = (v) => { for (const r of radios) r.disabled = v; };
      read = () => radios.find((r) => r.checked)?.value ?? '';
      write = (v) => {
        for (const r of radios) r.checked = v !== null && v !== undefined && r.value === String(v);
        paintChoice();
      };
      focused = () => group.contains(document.activeElement);
      wrap.append(group);
    } else {
      const fieldEl: HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement = c.type === 'TextArea'
        ? el('textarea', 's-textarea')
        : c.type === 'Select' ? el('select', 's-select') : el('input', 's-input');
      if (fieldEl instanceof HTMLTextAreaElement) fieldEl.rows = 3;
      else if (fieldEl instanceof HTMLInputElement) fieldEl.type = 'text';
      fieldEl.id = nextControlId(ctx.surfaceId);
      label.htmlFor = fieldEl.id;
      if (c.placeholder && 'placeholder' in fieldEl) fieldEl.placeholder = c.placeholder;
      if (!(fieldEl instanceof HTMLSelectElement)) fieldEl.maxLength = 20000;
      control = fieldEl;
      if (fieldEl instanceof HTMLSelectElement) {
        // 闭包里不靠窄化：给个类型明确的别名，TS 的窄化进不了回调
        const sel = fieldEl;
        let optionSig: string | null = null;
        renderOptions = (data) => {
          const source = isPathRef(c.options) ? getPath(data, c.options.path) : c.options;
          const list = Array.isArray(source) ? source.slice(0, 50) : [];
          const sig = JSON.stringify(list);
          if (sig === optionSig) return;
          optionSig = sig;
          const blank = el('option', '', '（请选择）');
          blank.value = '';
          const keep = sel.value;   // 重建 option 会把选中态打回第一项
          sel.replaceChildren(blank, ...list.map((o) => {
            const opt = el('option', '', optionLabel(o));
            opt.value = optionValue(o);
            return opt;
          }));
          if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
        };
        read = () => sel.value;
        write = (v) => { sel.value = v === null || v === undefined ? '' : String(v); };
        sel.addEventListener('change', () => emitText(sel.value));
      } else {
        const box = fieldEl;   // TextArea 或单行 Input：两者的 value/disabled 同形
        const autosize = () => {
          if (!(box instanceof HTMLTextAreaElement)) return;
          box.style.height = 'auto';
          box.style.height = `${Math.min(box.scrollHeight, 420)}px`;
        };
        read = () => box.value;
        write = (v) => {
          box.value = typeof v === 'string' ? v : formatValue(v);
          autosize();
        };
        box.addEventListener('input', () => {
          autosize();
          emitText(box.value);
        });
      }
      focused = () => document.activeElement === fieldEl;
      disable = (v) => { fieldEl.disabled = v; };
      wrap.append(fieldEl);
    }
  }

  if (hint) wrap.append(hint);
  wrap.append(conflict);
  wrap.dataset.path = c.bind;   // 调试/测试用：字段路径就挂在字段容器上

  const sync = () => {
    const snapshot = ctx.getSnapshot();
    const draft = ctx.getDrafts()[c.bind];
    renderOptions(ctx.getData());
    // 归档（回退/切分支/会话没了）之后只读：不能再改，也就不可能再产生新的草稿。
    // 动作执行期间同样只读——脚本岛早就按这个口径（readonly: isBusy），
    // 输入组件却只认 archived，于是同一块工作台里一半只读一半可编辑。
    const archived = snapshot.status !== 'active';
    disable(archived || ctx.isBusy());
    useServer.disabled = keepMine.disabled = archived;
    // 用户正在打字（有草稿）时不要动输入框；没草稿就跟随服务端
    if (!draft || !focused()) write(draft ? draft.value : getPath(snapshot.data, c.bind));
    wrap.classList.toggle('has-draft', !!draft);
    flag.hidden = !draft;
    const clash = draft?.conflict;
    conflict.hidden = !clash;
    wrap.classList.toggle('has-conflict', !!clash);
    if (clash) {
      conflictText.textContent = `Hermes 已把这个字段改成了（v${clash.rev}）：${clip(formatValue(clash.value), 160) || '（空）'}。你的草稿还在上面。`;
    }
  };

  return { node: wrap, sync };
}

/* ------------------------------------------------------------------ */
/* 脚本岛：模型写的 JS 关在沙箱 iframe 里，经窄桥读写                     */
/* ------------------------------------------------------------------ */

/*
 * 壳是常量 HTML，不含任何模型内容——模型代码只以 postMessage 的方式送进去 eval，
 * 永远不做字符串拼接进 HTML，所以没有 </script> 逃逸这一类问题。
 * 几道锁：sandbox 不给 allow-same-origin（透明源，碰不到父页面和存储）；
 * meta CSP default-src/connect-src/form-action/navigate-to 'none'；
 * 执行时遮蔽 location/parent/eval/Function；桥消息白名单；自导航立刻处死。
 * 里面不能用反引号和 ${——这段壳本身住在外层模板字符串里。
 */
const SCRIPT_SHELL = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; navigate-to 'none'; object-src 'none'">
<style>
/* 与宿主同源的设计令牌——脚本岛不是白纸，生下来就长在聊天界面的视觉体系里 */
:root{
  --surface:#fffdf9; --surface-2:#f2efe8; --line:#dfd9cd; --line-soft:#eae5da;
  --text:#201e19; --text-dim:#6a6358; --accent:#9e5330; --accent-hover:#86431f;
  --accent-soft:rgba(158,83,48,.085); --ok:#4a7657; --err:#ac4033; --radius:9px;
}
html[data-theme="dark"]{
  --surface:#1e1c15; --surface-2:#24211a; --line:#322e25; --line-soft:#292519;
  --text:#ece7dc; --text-dim:#a29a8b; --accent:#cd8055; --accent-hover:#e0946a;
  --accent-soft:rgba(205,128,85,.11); --ok:#7aa88a; --err:#d4705f;
  color-scheme:dark;
}
:root{color-scheme:light}
html,body{margin:0;padding:0;background:transparent;font:inherit}
body{font-family:inherit;font-size:14px;line-height:1.55;color:var(--text)}
h1,h2,h3,h4{font-size:15px;margin:.6em 0 .35em;font-weight:600}
h1{font-size:17px} p{margin:.4em 0}
input[type=text],input[type=number],textarea,select{
  font:inherit;color:var(--text);background:var(--surface);border:1px solid var(--line);
  border-radius:6px;padding:6px 9px;outline:none}
input:focus,textarea:focus,select:focus{border-color:var(--accent)}
button{
  font:inherit;color:var(--text);background:var(--surface-2);border:1px solid var(--line);
  border-radius:7px;padding:6px 13px;cursor:pointer}
button:hover{border-color:var(--accent);color:var(--accent)}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.primary:hover{background:var(--accent-hover);color:#fff}
button:disabled{opacity:.45;cursor:default}
input[type=range]{-webkit-appearance:none;appearance:none;height:4px;border-radius:2px;background:var(--line);outline:none}
input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:16px;height:16px;border-radius:50%;background:var(--accent);cursor:pointer;border:none}
input[type=range]::-moz-range-thumb{width:16px;height:16px;border-radius:50%;background:var(--accent);cursor:pointer;border:none}
input[type=checkbox],input[type=radio]{accent-color:var(--accent)}
table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid var(--line-soft);padding:6px 9px;text-align:left}
th{color:var(--text-dim);font-weight:500;font-size:12.5px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:12px 14px}
.dim{color:var(--text-dim)}
</style>
</head><body><script>
(function () {
  var handlers = [];
  var last = null;
  function post(msg) {
    msg.source = 'wb-guest';
    parent.postMessage(msg, '*');
  }
  function fail(err) {
    post({ type: 'error', message: String((err && err.message) || err || '脚本错误') });
  }
  window.wb = {
    onState: function (fn) {
      handlers.push(fn);
      if (last) { try { fn(last); } catch (err) { fail(err); } }
    },
    setDraft: function (path, value) { post({ type: 'draft', path: path, value: value }); },
    fireAction: function (name, payload) { post({ type: 'action', name: name, payload: payload }); },
    resize: function (h) { post({ type: 'resize', height: h }); }
  };
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.source !== 'wb-host') return;
    if (d.type === 'exec') {
      try { runGuest(d.code); } catch (err) { fail(err); }
    } else if (d.type === 'state') {
      var view = d;
      if (d.meta && d.meta.readsLimited) view = guarded(d);
      last = view;
      if (d.theme) document.documentElement.setAttribute('data-theme', d.theme);
      for (var i = 0; i < handlers.length; i++) {
        try { handlers[i](view); } catch (err) { fail(err); }
      }
    }
  });
  /* 只下发了切片时，脚本读一个没声明的键会拿到 undefined——界面上就是「少了一块」，
     而且完全看不出原因。这里把这种读法报给宿主，宿主写在岛头部：
     「读了 /jobs：未在 Script.reads 里声明」。不拦、不抛，只让它自己说出来。 */
  function guarded(d) {
    var allowed = (d.meta && d.meta.reads) || [];
    var warned = {};
    var data = new Proxy(d.data || {}, {
      get: function (t, k) {
        if (typeof k === 'string' && !(k in t) && !warned[k]) {
          var covered = false;
          for (var i = 0; i < allowed.length; i++) {
            var p = allowed[i];
            if (p === '/' + k || p.indexOf('/' + k + '/') === 0) { covered = true; break; }
          }
          if (!covered) { warned[k] = 1; post({ type: 'reads', path: '/' + k }); }
        }
        return t[k];
      }
    });
    var out = {};
    for (var key in d) if (Object.prototype.hasOwnProperty.call(d, key)) out[key] = d[key];
    out.data = data;
    return out;
  }
  function trapNav() { post({ type: 'escape' }); }
  if (window.navigation && navigation.addEventListener) {
    navigation.addEventListener('navigate', function (e) {
      var url = (e.destination && e.destination.url) || '';
      if (url.indexOf('about:') === 0) return;
      try { e.preventDefault(); } catch (err) {}
      trapNav();
    });
  }
  window.addEventListener('beforeunload', trapNav);
  document.addEventListener('click', function (e) {
    var n = e.target;
    while (n && n.nodeType === 1) {
      if (n.tagName === 'A') { e.preventDefault(); trapNav(); return; }
      n = n.parentNode;
    }
  }, true);
  function blockedFn() { throw new Error('blocked'); }
  function blockedFetch() { return Promise.reject(new Error('blocked')); }
  function runGuest(code) {
    var loc = { href: 'about:srcdoc', assign: function () {}, replace: function () {}, reload: function () {} };
    var fake = {
      wb: window.wb,
      document: document,
      location: loc,
      addEventListener: function (t, f, o) { return window.addEventListener(t, f, o); },
      removeEventListener: function (t, f, o) { return window.removeEventListener(t, f, o); },
      setTimeout: function (f, n) { return window.setTimeout(f, n); },
      clearTimeout: function (id) { return window.clearTimeout(id); },
      setInterval: function (f, n) { return window.setInterval(f, n); },
      clearInterval: function (id) { return window.clearInterval(id); },
      JSON: JSON, Math: Math, Number: Number, String: String, Array: Array, Object: Object, Date: Date,
      console: console,
      open: function () { return null; },
      fetch: blockedFetch
    };
    fake.window = fake;
    fake.self = fake;
    fake.globalThis = fake;
    var boxed = new Function(
      'wb', 'document', 'location', 'window', 'self', 'globalThis', 'parent', 'top', 'frames', 'open', 'fetch', 'Fn',
      '"use strict"; var Function = Fn;\\n' + String(code || '')
    );
    boxed(window.wb, document, loc, fake, fake, fake, undefined, undefined, [], function () { return null; }, blockedFetch, blockedFn);
  }
  window.addEventListener('error', function (e) { fail(e.message || 'script error'); });
  post({ type: 'ready' });
})();
</script></body></html>`;

/* 主题切换时给所有活着的岛重推一次状态——壳在派发前会把 data-theme 应用到文档根，
   岛上的令牌变量随之换色。岛断开连接后自行从登记表里移除（见 sendState）。 */
let expandedSurfaceId: string | null = null;
/* 动作跑完要还给用户的焦点。动作轮的收尾会拉一次会话，工作台整个重新挂载
   （新节点、新视图），所以这条必须存在模块级、按 surfaceId 记账，
   跟 expandedSurfaceId 一个路子——挂在视图里的话重挂一次就没了。 */
const pendingFocus = new Map<string, { path?: string; action?: string; value?: string; at: number }>();
const liveIslandSyncs = new Set<() => void>();
new MutationObserver(() => {
  for (const sync of [...liveIslandSyncs]) sync();
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

/**
 * 脚本岛宿主。桥的纪律：
 *   - 只收本 iframe 发的、形状在白名单里的消息；draft 的路径必须在组件声明的 edits 里
 *   - 动作名必须在组件声明的 actions 里；eventId 由宿主生成，客人说了不算
 *   - iframe 一旦发生第二次 load（JS 自导航——沙箱挡不住 iframe 导航自己），
 *     说明内容已不可信：立刻处死换成错误提示，不再转发任何状态
 */
function createScriptIsland(c: Component, ctx: RenderCtx) {
  const wrap = el('div', 's-script');
  const head = el('div', 's-script-head');
  if (c.title) head.append(el('span', 's-script-title', c.title));
  const errLine = el('span', 's-script-error');
  errLine.hidden = true;
  head.append(errLine);
  const frame = document.createElement('iframe');
  frame.className = 's-script-frame';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('srcdoc', SCRIPT_SHELL);
  frame.style.height = `${c.height || 320}px`;
  wrap.append(head, frame);
  if (!c.title) head.hidden = true;

  let dead = false;
  let execSent = false;
  const fail = (text: string) => {
    dead = true;
    head.hidden = false;
    errLine.hidden = false;
    errLine.textContent = text;
    frame.style.opacity = '0.45';
    frame.style.pointerEvents = 'none';
  };
  const post = (msg: Record<string, unknown>) => {
    if (dead || !frame.contentWindow) return;
    frame.contentWindow.postMessage({ source: 'wb-host', ...msg }, '*');
  };
  /* 岛看到的数据：只发它在 reads ∪ edits 里声明过的那几条路径。
     整份 data 发给一只只会画滑块的脚本，等于把用户简历、别的岛的输入一起交出去——
     最小权限在这里不是洁癖，是「模型写的代码」这四个字本身决定的。 */
  const readsMode = () => (state.config?.scriptReads === 'legacy' ? 'legacy' : 'strict');
  const islandPaths = () => scriptReadPaths({ reads: c.reads, edits: c.edits || [] });
  // 只有未声明 reads 的老归档工作台走兼容窗口；新工作台（显式声明了 reads）归档后依然保持最小下发
  const isLegacyArchived = () => ctx.getSnapshot().status !== 'active' && c.reads === undefined;
  const isLimited = () => readsMode() !== 'legacy' && !isLegacyArchived();
  const islandData = () => {
    if (!isLimited()) return ctx.getData();
    return sliceData(ctx.getData(), islandPaths());
  };
  const islandMeta = () => ({
    readsLimited: isLimited(),
    reads: isLimited() ? islandPaths() : null,
  });
  const visibleDraftPaths = () => {
    const all = Object.keys(ctx.getDrafts());
    if (!isLimited()) return all;
    const allowed = islandPaths();
    return all.filter((p) => allowed.some((a) => p === a || p.startsWith(`${a}/`) || a.startsWith(`${p}/`)));
  };

  const sendState = () => {
    // 还没挂进文档时什么都别发，但绝不能顺手把自己从登记表删掉：
    // 视图构造期就会先 syncAll 一次（那时节点还没插入），删掉之后这一代岛
    // 再也收不到主题同步。摘表只由 dispose 负责。
    if (!frame.isConnected) return;
    liveIslandSyncs.add(sendState);
    post({
      type: 'state',
      data: islandData(),
      meta: islandMeta(),
      draftPaths: visibleDraftPaths(),
      revision: ctx.getSnapshot().revision,
      readonly: ctx.getSnapshot().status !== 'active' || ctx.isBusy(),
      theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
    });
  };
  liveIslandSyncs.add(sendState);

  /* 200ms 内最多 20 次写入：人拖滑块/打字远达不到；脚本死循环刷屏会白烧 localStorage。
     超限只丢这一次，不顺带把岛弄死——正常界面遇到瞬时高频也不该整个失效。 */
  let bursts: number[] = [];
  const allowBurst = () => {
    const now = Date.now();
    bursts = bursts.filter((t) => now - t < 200);
    if (bursts.length >= 20) return false;
    bursts.push(now);
    return true;
  };

  const handler = (e: MessageEvent) => {
    if (!frame.isConnected) { ctx.unregisterIsland(handler); return; }
    if (dead || e.source !== frame.contentWindow) return;
    const d = e.data;
    if (!d || d.source !== 'wb-guest') return;
    if (d.type === 'ready') {
      if (!execSent) {
        execSent = true;
        post({ type: 'exec', code: c.code });
      }
      sendState();
    } else if (d.type === 'draft') {
      // 写草稿和文本框打字同权：路径必须在声明的 edits 里，值形状过契约检查
      if (typeof d.path !== 'string' || !c.edits.includes(d.path)) return;
      if (!validValue(d.value) || JSON.stringify(d.value ?? null).length > LIMITS.text) return;
      // 限流：正常交互（拖滑块/敲键盘）远达不到 200ms/20 次；循环刷会白烧 localStorage 与重排
      if (!allowBurst()) {
        head.hidden = false;
        errLine.hidden = false;
        errLine.textContent = '脚本写入过于频繁，已忽略部分改动';
        return;
      }
      ctx.onDraft(d.path, d.value);
    } else if (d.type === 'action') {
      // hasOwnProperty 而非 in——'constructor' 借原型链就能冒充已声明动作
      if (typeof d.name !== 'string' || !c.actions || !Object.prototype.hasOwnProperty.call(c.actions, d.name)) return;
      if (ctx.getSnapshot().status !== 'active') return;
      // payload 必须是可序列化的 JSON 值——cyclic/BigInt 会在父页面 stringify 炸掉,
      // 还会被统一 catch 误报成「连接中断,动作可能已提交」（实际请求从未发出）
      if (d.payload !== undefined) {
        try {
          if (!validValue(d.payload) || JSON.stringify(d.payload ?? null).length > LIMITS.text) return;
        } catch {
          return;   // cyclic 结构——直接丢弃
        }
      }
      ctx.requestScriptAction({
        componentId: c.id,
        action: d.name,
        label: (c.actions[d.name] && c.actions[d.name].label) || d.name,
        payload: d.payload,
      });
    } else if (d.type === 'resize') {
      if (Number.isFinite(d.height)) frame.style.height = `${Math.min(900, Math.max(120, Math.round(d.height)))}px`;
    } else if (d.type === 'reads') {
      // 岛读了没声明的路径：不弄死它，只在头部说清楚，模型下一轮自己补声明
      head.hidden = false;
      errLine.hidden = false;
      errLine.textContent = `脚本读了 ${String(d.path || '').slice(0, 60)}：未在 Script.reads 里声明，已按空值处理`;
    } else if (d.type === 'error') {
      head.hidden = false;
      errLine.hidden = false;
      errLine.textContent = `脚本出错：${String(d.message || '').slice(0, 120)}`;
    } else if (d.type === 'escape') {
      fail('脚本试图离开沙箱，已停用');
      try { frame.removeAttribute('srcdoc'); frame.src = 'about:blank'; } catch { /* ignore */ }
    }
  };
  ctx.registerIsland(handler);

  // 第二次 load = 自导航。第一次是 srcdoc 自己的加载。
  // 第一次 load 同时兜底「ready 消息没送到」：srcdoc 的加载是异步的，但壳的
  // ready 有可能在宿主挂上 handler 之前就 post 出去（重建视图时尤其容易），
  // 只等 ready 的岛屿会永远空白、也不执行模型代码。load 之后补一次 exec。
  let loads = 0;
  frame.addEventListener('load', () => {
    loads += 1;
    if (loads > 1) {
      fail('脚本试图离开沙箱，已停用');
      try { frame.removeAttribute('srcdoc'); frame.src = 'about:blank'; } catch { /* ignore */ }
      return;
    }
    if (!execSent) {
      execSent = true;
      post({ type: 'exec', code: c.code });
    }
    sendState();
  });

  /* 卸载：视图重建/销毁时必须把登记表里的引用摘干净——sendState 闭包攥着
     frame 和整个 ctx（快照、草稿、回调），只靠「下次主题切换时自我清理」
     等于把每一代重建的岛都留在内存里。 */
  const dispose = () => {
    dead = true;
    liveIslandSyncs.delete(sendState);
    ctx.unregisterIsland(handler);
  };

  return { node: wrap, sync: sendState, dispose };
}

/* ------------------------------------------------------------------ */
/* 其余组件                                                             */
/* ------------------------------------------------------------------ */

function createComponent(c: Component, ctx: RenderCtx) {
  switch (c.type) {
    case 'Column':
      return { node: el('div', 's-col') };
    case 'Row':
      return { node: el('div', 's-row') };
    case 'Card': {
      const node = el('section', 's-card');
      if (c.title) node.append(el('h4', 's-card-title', c.title));
      const body = el('div', 's-card-body');
      node.append(body);
      return { node, container: body };
    }
    case 'Heading': {
      const node = el('h4', 's-heading');
      return { node, sync: () => { node.textContent = textOf(c.text, ctx.getData()); } };
    }
    case 'Text': {
      const node = el('p', 's-text');
      return { node, sync: () => { node.textContent = textOf(c.text, ctx.getData()); } };
    }
    case 'Badge': {
      const node = el('span', `s-badge${c.tone ? ` tone-${c.tone}` : ''}`);
      return { node, sync: () => { node.textContent = textOf(c.text, ctx.getData()); } };
    }
    case 'Metric': {
      const node = el('div', `s-metric${c.tone ? ` tone-${c.tone}` : ''}`);
      const lbl = el('span', 's-metric-label');
      const main = el('div', 's-metric-main');
      const val = el('span', 's-metric-val');
      main.append(val);
      const unit = c.unit ? el('span', 's-metric-unit', c.unit) : null;
      if (unit) main.append(unit);
      const delta = c.delta !== undefined ? el('span', 's-metric-delta') : null;
      node.append(lbl, main);
      if (delta) node.append(delta);
      return {
        node,
        sync: () => {
          const d = ctx.getData();
          lbl.textContent = textOf(c.label, d);
          const v = textOf(c.value, d);
          val.textContent = v === '' ? '—' : v;
          if (delta) {
            const dt = textOf(c.delta, d);
            delta.textContent = dt;
            delta.hidden = !dt;
          }
        },
      };
    }
    case 'Bar': {
      const node = el('div', `s-bar${c.tone ? ` tone-${c.tone}` : ''}`);
      const headRow = el('div', 's-bar-head');
      const lbl = el('span', 's-bar-label');
      const valText = el('span', 's-bar-val');
      headRow.append(lbl, valText);
      const track = el('div', 's-bar-track');
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-valuemin', '0');
      const fill = el('div', 's-bar-fill');
      track.append(fill);
      node.append(headRow, track);
      return {
        node,
        sync: () => {
          const d = ctx.getData();
          const v = numOf(c.value, d);
          const max = Math.max(0.0001, numOf(c.max ?? 100, d));
          const pct = Math.min(100, Math.max(0, (v / max) * 100));
          lbl.textContent = textOf(c.label, d);
          valText.textContent = c.display !== undefined ? textOf(c.display, d) : `${Math.round(pct)}%`;
          fill.style.width = `${pct.toFixed(1)}%`;
          track.setAttribute('aria-valuenow', String(v));
          track.setAttribute('aria-valuemax', String(max));
        },
      };
    }
    case 'Divider':
      return { node: el('hr', 's-divider') };
    case 'Table': {
      const wrap = el('div', 's-table-wrap');
      const table = el('table', 's-table');
      const head = el('tr');
      const thead = el('thead');
      thead.append(head);
      const tbody = el('tbody');
      table.append(thead, tbody);
      wrap.append(table);
      return {
        node: wrap,
        sync: () => {
          const rows = getPath(ctx.getData(), c.rows.path);
          const list = Array.isArray(rows) ? rows.slice(0, 200) : [];
          const cellOf = (row: unknown, col: { key: string }) => (row && typeof row === 'object' ? (row as Record<string, unknown>)[col.key] : undefined);
          // 整列都是数字就右对齐（金额、数量这类一眼能比大小）
          const numeric = c.columns.map((col) => list.length > 0 && list.every((row) => typeof cellOf(row, col) === 'number'));
          head.replaceChildren(...c.columns.map((col, i) => el('th', numeric[i] ? 'is-num' : '', col.label)));
          const trs = list.map((row) => {
            const tr = el('tr');
            c.columns.forEach((col, i) => tr.append(el('td', numeric[i] ? 'is-num' : '', formatValue(cellOf(row, col)))));
            return tr;
          });
          if (!trs.length) {
            const tr = el('tr');
            const td = el('td', 's-empty', '（空）');
            td.colSpan = c.columns.length;
            tr.append(td);
            trs.push(tr);
          }
          tbody.replaceChildren(...trs);
        },
      };
    }
    case 'Button': {
      const node = el('button', `s-btn${c.variant ? ` v-${c.variant}` : ''}`, c.label);
      node.type = 'button';
      node.dataset.action = c.action;
      node.addEventListener('click', () => ctx.onAction(c));
      return { node, sync: () => { node.disabled = ctx.isBusy() || ctx.getSnapshot().status !== 'active'; } };
    }
    case 'Script':
      return createScriptIsland(c, ctx);
    case 'TextField':
    case 'TextArea':
    case 'Select':
    case 'Checkbox':
    case 'Choice':
    case 'Slider':
    case 'TagFilter':
      return createInput(c, ctx);
    default:
      return { node: el('span') };
  }
}

/* ------------------------------------------------------------------ */
/* 视图                                                                 */
/* ------------------------------------------------------------------ */

const withDrafts = (snapshot: Snapshot, drafts: Record<string, Draft>) => {
  const data = JSON.parse(JSON.stringify(snapshot.data));
  for (const [path, draft] of Object.entries(drafts) as [string, { value: any }][]) setPath(data, path, draft.value);
  return data;
};

const busyIn = (snapshot: Snapshot) => snapshot.actions.some((a: { state: string }) => a.state === 'queued' || a.state === 'running');

/**
 * @param {object} o
 * @param {object} o.snapshot   服务端快照
 * @param {object} o.drafts     { path: { value, baseRev, conflict? } }
 * @param {(path, value) => void} o.onDraft
 * @param {(path, choice) => void} o.onResolve
 * @param {(button) => void} o.onAction
 * @param {() => boolean} [o.isBusy]  动作是否正在流式执行（快照之外的状态）
 * @returns {{ node, update, setDrafts, setExpanded, isExpanded, setProgress, setFlash, destroy }}
 */
interface ViewOptions {
  snapshot: Snapshot;
  drafts: Record<string, Draft>;
  onDraft: (path: string, value: unknown) => void;
  onResolve: (path: string, choice: 'server' | 'mine') => void;
  onAction: (button: Component) => void;
  onRetry?: (nodeId: string) => void;
  isBusy?: () => boolean;
  streaming?: boolean;
}

function setPathCreatingLocal(rootObj: Record<string, any>, path: string, value: unknown): void {
  const keys = parsePath(path);
  if (!keys || !keys.length) return;
  let cur: any = rootObj;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const k = keys[i];
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

export function createSurfaceView({ snapshot, drafts, onDraft, onResolve, onAction, onRetry, isBusy, streaming = false }: ViewOptions) {
  let currentId = snapshot.surfaceId;
  const root = el('section', 'surface');
  root.dataset.surfaceId = currentId;
  const head = el('header', 'surface-head');
  const headMain = el('div', 'surface-head-main');
  const title = el('span', 'surface-title');
  headMain.append(icon('workbench', 'is-mark'), title);
  const meta = el('span', 'surface-meta');
  const expandBtn = el('button', 'surface-expand');
  expandBtn.type = 'button';
  expandBtn.title = '展开为独立面板（Esc 收回）';
  /* 两个图标都在，靠 hidden 切换。
     不要用 replaceChildren 在点击过程中换图标：被换掉的那个节点在事件冒泡到
     头部/根节点时已经不在文档里，`e.target.closest('.surface-expand')` 返回 null，
     于是「点了收起按钮」被当成「点了别处」→ 立刻又展开，手机上表现就是点了没反应。 */
  const iconExpand = icon('expand');
  const iconCollapse = icon('collapse');
  iconCollapse.hidden = true;
  expandBtn.append(iconExpand, iconCollapse);
  head.append(headMain, meta, expandBtn);
  const banner = el('p', 'surface-banner');
  const bannerText = el('span');
  banner.append(icon('lock'), bannerText);
  banner.hidden = true;
  /* Live Build Trace：构建期间实时展示每一步编译动作，完工后收起为一行可展开胶囊 */
  const traceBox = el('div', 'surface-trace');
  const traceToggle = el('button', 'surface-trace-toggle');
  traceToggle.type = 'button';
  const traceToggleIcon = icon('spinner', 'is-trace-ico');
  const traceToggleText = el('span', 'surface-trace-summary');
  const traceToggleHint = el('span', 'surface-trace-hint');
  traceToggle.append(traceToggleIcon, traceToggleText, traceToggleHint);
  const traceList = el('ol', 'surface-trace-list');
  traceBox.append(traceToggle, traceList);
  traceBox.hidden = true;

  const body = el('div', 'surface-body');
  // 脚本岛/已被补丁删掉的字段没有输入组件来承载冲突选边——没有这块，
  // 冲突永远解不掉（服务端一直 409），整个工作台就死在那儿
  const clashBar = el('div', 's-clash-bar');
  clashBar.hidden = true;
  /* 脚本发起的动作不直接执行：先在这里列出来，等用户按「允许执行」。
     岛能在没有任何手势的情况下调 wb.fireAction（它在 onState 里就能自己触发），
     宿主若原样转发，用户只是「打开工作台」就等于授权 agent 去跑一轮真实动作
     ——花钱、在服务器上干事、还能顺着动作轮继续产出新工作台。 */
  const consentBar = el('div', 's-consent-bar');
  consentBar.hidden = true;
  const status = el('p', 'surface-status');
  const statusIcon = icon('spinner');
  const statusText = el('span', 'surface-status-text');
  status.append(statusIcon, statusText);
  status.setAttribute('role', 'status');
  status.hidden = true;
  /* GUI Synthesizer 独立失败兜底条：保留 Hermes 调研正文，一键重编译工作台 */
  const retryBar = el('div', 'surface-retry-bar');
  const retryBtn = el('button', 's-btn v-primary surface-retry-btn', '重新生成工作台');
  retryBtn.type = 'button';
  const retryHint = el('span', 'surface-retry-hint', '复用已拉取的调研数据，无需重跑深度搜索');
  retryBar.append(retryBtn, retryHint);
  retryBar.hidden = true;
  const foot = el('p', 'surface-foot');
  foot.append(icon('info'), el('span', '', '由 AI 实时装配 · 按钮只请求服务端执行，不会替你对外提交'));
  const compact = el('button', 'surface-compact');
  compact.type = 'button';
  const compactText = el('span', 'surface-compact-text');
  compact.append(compactText, icon('expand', 'is-end'));
  root.append(head, compact, banner, traceBox, body, clashBar, consentBar, status, retryBar, foot);

  let current = snapshot;
  let currentDrafts = drafts;
  let data = withDrafts(snapshot, drafts);
  let evalData = evaluateComputed(data, snapshot.computed);
  let signature: string | null = null;
  let building = !!streaming;
  let traceItems: TraceItem[] = Array.isArray(snapshot.buildTrace) ? snapshot.buildTrace.map((t) => ({ ...t })) : [];
  let traceOpen = building;
  let syncers: (() => void)[] = [];
  let disposers: (() => void)[] = [];   // 脚本岛的卸载钩子（重建/销毁时必须调）
  // 流式渐进挂载索引：按组件 id 就地替换骨架或增量更新节点，避免整树闪屏重建
  const mountedParts = new Map<string, {
    node: HTMLElement;
    container?: HTMLElement;
    sync?: () => void;
    visSync?: () => void;
    dispose?: () => void;
  }>();
  const slotSkeletons = new Map<string, HTMLElement>();
  const orphanNodes = new Map<string, HTMLElement>();

  let running = false;  // 动作是否正在执行（本视图的即时状态，不等快照回填）
  /* 脚本动作的待确认队列与黑名单（都是本视图内的 UI 状态，不进快照） */
  const pendingScriptActions: { componentId: string; action: string; label?: string; payload?: unknown; at: number }[] = [];
  const blockedScriptActions = new Set<string>();   // `${componentId}:${action}`，用户点过「忽略」的
  let consentNote = '';                             // 队列溢出等提示
  let progress: string | null = null;
  let flash: { text: string; err: boolean } | null = null;
  let retryNodeId: string | null = null;
  let countsSummary = '';

  retryBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!retryNodeId || building) return;
    const id = retryNodeId;
    retryBtn.disabled = true;
    onRetry?.(id);
  });

  // 脚本岛的消息都进 window：每个视图只挂一个共享监听器，按 iframe 分发给各岛。
  // 岛handler自己校验 e.source；frame 不连了自我注销（见 createScriptIsland）
  const islands = new Set<(e: MessageEvent) => void>();
  const onMessage = (e: MessageEvent) => {
    for (const h of [...islands]) h(e);
  };
  window.addEventListener('message', onMessage);

  const ctx = {
    get surfaceId() { return currentId; },
    getData: () => evalData,
    getDrafts: () => currentDrafts,
    getSnapshot: () => current,
    onDraft,
    onResolve,
    onAction,
    isBusy: () => building || running || busyIn(current) || !!isBusy?.(),
    /* 脚本想执行动作：默认排队等用户确认；WORKBENCH_SCRIPT_ACTIONS=auto 时退回旧行为 */
    requestScriptAction: (req: { componentId: string; action: string; label?: string; payload?: unknown }) => queueScriptAction(req),
    registerIsland: (h: (e: MessageEvent) => void) => islands.add(h),
    unregisterIsland: (h: (e: MessageEvent) => void) => islands.delete(h),
  };

  traceToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    if (building) return;
    traceOpen = !traceOpen;
    renderTrace();
  });

  function renderTrace() {
    const show = building || traceItems.length > 0;
    traceBox.hidden = !show;
    root.classList.toggle('is-building', building);
    if (!show) return;

    const compCount = current.components.length;
    const computedCount = current.computed ? Object.keys(current.computed).length : 0;
    const totalMs = traceItems.reduce((sum, t) => sum + (t.ms || 0), 0);

    if (building) {
      const active = [...traceItems].reverse().find((t) => t.status === 'running') || traceItems[traceItems.length - 1];
      traceToggleIcon.innerHTML = ICONS.spinner;
      traceToggleIcon.className = 's-ico is-trace-ico is-spin';
      traceToggleText.textContent = active ? `正在构建 · ${active.label}` : '正在装配工作台…';
      traceToggleHint.textContent = compCount ? `已落位 ${compCount} 个组件` : '';
      traceList.hidden = false;
    } else {
      const hasWarn = traceItems.some((t) => t.status === 'warn');
      traceToggleIcon.innerHTML = ICONS[hasWarn ? 'alert' : 'check'];
      traceToggleIcon.className = `s-ico is-trace-ico ${hasWarn ? 'is-warn' : 'is-ok'}`;
      const bits = [`已装配 ${compCount} 个组件`];
      if (computedCount) bits.push(`${computedCount} 条响应式规则`);
      if (totalMs > 0) bits.push(`${(totalMs / 1000).toFixed(1)}s`);
      traceToggleText.textContent = bits.join(' · ');
      traceToggleHint.textContent = traceOpen ? '收起过程' : '查看构建过程';
      traceList.hidden = !traceOpen;
    }

    traceList.replaceChildren(...traceItems.map((item) => {
      const li = el('li', `s-trace-row is-${item.status}`);
      const dot = el('span', 's-trace-dot');
      dot.innerHTML = ICONS[item.status === 'running' ? 'spinner' : item.status === 'warn' ? 'alert' : 'check'];
      const labelEl = el('span', 's-trace-label', item.label);
      li.append(dot, labelEl);
      if (item.detail) li.append(el('span', 's-trace-detail', item.detail));
      if (item.status !== 'running' && typeof item.ms === 'number') {
        li.append(el('span', 's-trace-ms', item.ms >= 1000 ? `${(item.ms / 1000).toFixed(1)}s` : `${item.ms}ms`));
      }
      return li;
    }));
  }

  function refreshCountsSummary() {
    let inputs = 0;
    let buttons = 0;
    const parts: string[] = [];
    for (const c of current.components) {
      if (c.type === 'Table') parts.push('表格');
      else if (c.type === 'Script') parts.push('交互面板');
      else if (INPUT_TYPES.has(c.type || '')) inputs += 1;
      else if (c.type === 'Button') buttons += 1;
    }
    if (inputs) parts.push(`控件 ×${inputs}`);
    if (buttons) parts.push(`按钮 ×${buttons}`);
    countsSummary = parts.length ? parts.join(' · ') : '查看内容';
  }

  function flashClass(node: HTMLElement, cls: string, ms: number) {
    node.classList.remove(cls);
    // 强制一次 reflow，让连续更新也能重新触发过渡动画
    void node.offsetWidth;
    node.classList.add(cls);
    window.setTimeout(() => node.classList.remove(cls), ms);
  }

  function mountComponentPart(c: Component, animateClass?: string) {
    const part = createComponent(c, ctx) as {
      node: HTMLElement;
      container?: HTMLElement;
      sync?: () => void;
      visSync?: () => void;
      dispose?: () => void;
    };
    part.node.dataset.componentId = c.id;
    if (c.visibleWhen) {
      const rule = c.visibleWhen as VisibleWhenRule;
      part.visSync = () => { part.node.hidden = !evalVisibleWhen(rule, ctx.getData()); };
    }
    if (animateClass) flashClass(part.node, animateClass, animateClass === 's-updated' ? 1400 : 480);
    return part;
  }

  function rebuildSyncersFromMounted() {
    syncers = [];
    disposers = [];
    for (const p of mountedParts.values()) {
      if (p.sync) syncers.push(p.sync);
      if (p.visSync) syncers.push(p.visSync);
      if (p.dispose) disposers.push(p.dispose);
    }
  }

  function rebuild() {
    const byId = new Map(current.components.map((c) => [c.id, c]));
    for (const dispose of disposers) { try { dispose(); } catch { /* ignore */ } }
    disposers = [];
    syncers = [];
    mountedParts.clear();
    slotSkeletons.clear();
    orphanNodes.clear();
    const build = (c: Component) => {
      const part = mountComponentPart(c);
      mountedParts.set(c.id, part);
      if (part.sync) syncers.push(part.sync);
      if (part.visSync) syncers.push(part.visSync);
      if (part.dispose) disposers.push(part.dispose);
      if (c.children) {
        const kids = c.children.map((id) => byId.get(id)).filter(Boolean).map(build);
        (part.container || part.node).append(...kids);
      }
      return part.node;
    };
    const rootDef = byId.get('root');
    if (rootDef) {
      body.replaceChildren(build(rootDef));
    } else if (building) {
      const skel = el('div', 's-slot-skeleton is-root');
      skel.setAttribute('aria-hidden', 'true');
      body.replaceChildren(skel);
    } else {
      body.replaceChildren(el('p', 's-text', '（工作台结构无效）'));
    }
    signature = JSON.stringify(current.components);
    refreshCountsSummary();
  }

  /** 流式渐进挂载单个组件：优先原地替换前向骨架，避免整页闪屏重绘 */
  function mountStreamingComponent(comp: Component) {
    const existing = mountedParts.get(comp.id);
    const part = mountComponentPart(comp, existing ? 's-updated' : 's-entering');

    if (comp.children) {
      const host = part.container || part.node;
      for (const kidId of comp.children) {
        const orphan = orphanNodes.get(kidId);
        if (orphan) {
          orphanNodes.delete(kidId);
          host.append(orphan);
        } else if (mountedParts.has(kidId)) {
          host.append(mountedParts.get(kidId).node);
        } else {
          const skel = el('div', 's-slot-skeleton');
          skel.dataset.slotId = kidId;
          skel.setAttribute('aria-hidden', 'true');
          slotSkeletons.set(kidId, skel);
          host.append(skel);
        }
      }
    }

    if (existing) {
      existing.node.replaceWith(part.node);
      try { existing.dispose?.(); } catch { /* ignore */ }
    } else if (slotSkeletons.has(comp.id)) {
      const skel = slotSkeletons.get(comp.id);
      slotSkeletons.delete(comp.id);
      skel.replaceWith(part.node);
    } else if (comp.id === 'root') {
      body.replaceChildren(part.node);
    } else {
      orphanNodes.set(comp.id, part.node);
    }

    mountedParts.set(comp.id, part);
    rebuildSyncersFromMounted();
    signature = JSON.stringify(current.components);
    refreshCountsSummary();
  }

  function applyStreamOp(op: any) {
    if (!op || typeof op.op !== 'string') return;
    building = true;
    switch (op.op) {
      case 'meta':
        if (typeof op.title === 'string') current = { ...current, title: op.title };
        renderChrome();
        break;
      case 'data':
        if (typeof op.path === 'string') {
          setPathCreatingLocal(current.data as Record<string, any>, op.path, op.value);
          setPathCreatingLocal(data, op.path, op.value);
          evalData = evaluateComputed(data, current.computed);
          syncAll();
        }
        break;
      case 'data_append':
        if (typeof op.path === 'string' && Array.isArray(op.items)) {
          let target = getPath(data, op.path);
          if (!Array.isArray(target)) {
            target = [];
            setPathCreatingLocal(data, op.path, target);
          }
          target.push(...op.items);
          setPathCreatingLocal(current.data as Record<string, any>, op.path, JSON.parse(JSON.stringify(target)));
          evalData = evaluateComputed(data, current.computed);
          syncAll();
        }
        break;
      case 'compute':
        if (typeof op.path === 'string' && op.expr) {
          current = { ...current, computed: { ...(current.computed || {}), [op.path]: op.expr } };
          evalData = evaluateComputed(data, current.computed);
          syncAll();
        }
        break;
      case 'component':
        if (op.value && typeof op.value.id === 'string') {
          const idx = current.components.findIndex((c) => c.id === op.value.id);
          const nextComps = [...current.components];
          if (idx >= 0) nextComps[idx] = op.value;
          else nextComps.push(op.value);
          current = { ...current, components: nextComps };
          mountStreamingComponent(op.value);
          syncAll();
        }
        break;
      case 'remove':
        if (typeof op.id === 'string' && op.id !== 'root') {
          current = { ...current, components: current.components.filter((c) => c.id !== op.id) };
          const old = mountedParts.get(op.id);
          if (old) {
            old.node.remove();
            try { old.dispose?.(); } catch { /* ignore */ }
            mountedParts.delete(op.id);
            rebuildSyncersFromMounted();
          }
          signature = JSON.stringify(current.components);
          refreshCountsSummary();
          syncAll();
        }
        break;
      default:
        break;
    }
  }

  function pushTrace(item: TraceItem) {
    const idx = traceItems.findIndex((t) => t.id === item.id);
    if (idx >= 0) traceItems[idx] = { ...item };
    else traceItems.push({ ...item });
    renderTrace();
    renderChrome();
  }

  function highlightUpdated(componentIds?: string[], paths?: string[]) {
    for (const id of componentIds || []) {
      const node = root.querySelector<HTMLElement>(`[data-component-id="${CSS.escape(id)}"]`);
      if (node) flashClass(node, 's-updated', 1400);
    }
    for (const p of paths || []) {
      const field = root.querySelector<HTMLElement>(`.s-field[data-path="${CSS.escape(p)}"]`);
      if (field) flashClass(field, 's-updated', 1400);
    }
  }

  function resetForStream(nextId: string, nextTitle?: string) {
    for (const dispose of disposers) { try { dispose(); } catch { /* ignore */ } }
    disposers = [];
    syncers = [];
    mountedParts.clear();
    slotSkeletons.clear();
    orphanNodes.clear();
    if (expandedSurfaceId === currentId) expandedSurfaceId = nextId;
    currentId = nextId;
    root.dataset.surfaceId = nextId;
    current = {
      ...current,
      surfaceId: nextId,
      title: nextTitle || current.title || '正在构建工作台…',
      components: [],
      data: {},
      computed: null,
    };
    data = {};
    evalData = {};
    signature = null;
    building = true;
    traceItems = [];
    traceOpen = true;
    flash = null;
    retryNodeId = null;
    retryBar.hidden = true;
    retryBtn.disabled = false;
    root.classList.remove('is-retry-pending');
    rebuild();
    renderTrace();
    renderChrome();
  }

  function finalizeStream(
    finalSnapshot: Snapshot | null,
    opts: { ok: boolean; error?: string; trace?: TraceItem[]; drafts?: Record<string, Draft>; changedComponentIds?: string[]; changedPaths?: string[]; retryNodeId?: string },
  ) {
    for (const skel of slotSkeletons.values()) skel.remove();
    slotSkeletons.clear();
    orphanNodes.clear();
    building = false;
    traceOpen = false;
    if (Array.isArray(opts.trace)) traceItems = opts.trace.map((t) => ({ ...t }));

    if (opts.ok && finalSnapshot) {
      retryNodeId = null;
      retryBar.hidden = true;
      retryBtn.disabled = false;
      root.classList.remove('is-retry-pending');
      if (finalSnapshot.surfaceId && finalSnapshot.surfaceId !== currentId) {
        if (expandedSurfaceId === currentId) expandedSurfaceId = finalSnapshot.surfaceId;
        currentId = finalSnapshot.surfaceId;
        root.dataset.surfaceId = currentId;
      }
      update(finalSnapshot, opts.drafts ?? currentDrafts);
      highlightUpdated(opts.changedComponentIds, opts.changedPaths);
    } else {
      flash = { text: opts.error || '工作台构建未完成', err: true };
      retryNodeId = opts.retryNodeId || null;
      retryBar.hidden = !retryNodeId;
      retryBtn.disabled = false;
      root.classList.toggle('is-retry-pending', !!retryNodeId);
      renderTrace();
      renderChrome();
    }
  }

  /* ---------- 脚本动作的确认条 ---------- */

  /** 脚本请求执行动作：默认排队等用户点「允许执行」；auto 模式（开关）退回旧行为 */
  function queueScriptAction(req: { componentId: string; action: string; label?: string; payload?: unknown }) {
    const key = `${req.componentId}:${req.action}`;
    if (blockedScriptActions.has(key)) return;                 // 用户已经对这条说过「忽略」
    if (current.status !== 'active') return;                   // 归档态一律不执行
    const mode = scriptActionsMode();
    if (mode === 'auto') {
      onAction({ action: req.action, id: req.componentId, script: true, payload: req.payload });
      return;
    }
    // 同一个动作在队列里只留最新一条：脚本常常在 onState 里反复请求
    const dup = pendingScriptActions.findIndex((p) => p.componentId === req.componentId && p.action === req.action);
    if (dup >= 0) pendingScriptActions.splice(dup, 1);
    if (pendingScriptActions.length >= 3) {
      consentNote = '脚本请求的动作太多，已忽略多出来的几条';
      renderChrome();
      return;
    }
    pendingScriptActions.push({ ...req, at: Date.now() });
    consentNote = '';
    renderChrome();
  }

  function scriptActionsMode() {
    return state.config?.scriptActions === 'auto' ? 'auto' : 'confirm';
  }

  function renderConsentBar() {
    const alive = new Set(current.components.map((c) => c.id));
    for (let i = pendingScriptActions.length - 1; i >= 0; i -= 1) {
      if (!alive.has(pendingScriptActions[i].componentId)) pendingScriptActions.splice(i, 1);
    }
    consentBar.replaceChildren();
    consentBar.hidden = !pendingScriptActions.length && !consentNote;
    if (consentBar.hidden) return;
    if (consentNote) consentBar.append(el('p', 's-consent-note', consentNote));
    const locked = current.status !== 'active';
    for (const item of [...pendingScriptActions]) {
      const row = el('div', 's-consent');
      const title = el('p', 's-consent-title');
      title.append(el('strong', '', '脚本想执行'), el('span', '', `「${clip(item.label, 80)}」`));
      row.append(title);
      if (item.payload !== undefined) {
        row.append(el('p', 's-consent-payload', clip(formatValue(item.payload), 200)));
      }
      row.append(el('p', 's-consent-hint', '脚本自己发起的动作不会直接执行；确认后才会交给 Hermes。'));
      const acts = el('div', 's-consent-actions');
      const allow = el('button', 's-btn v-primary', '允许执行');
      const deny = el('button', 's-btn v-secondary', '忽略');
      allow.type = deny.type = 'button';
      allow.disabled = deny.disabled = locked;
      allow.addEventListener('click', () => {
        const idx = pendingScriptActions.indexOf(item);
        if (idx >= 0) pendingScriptActions.splice(idx, 1);
        renderChrome();
        onAction({ action: item.action, id: item.componentId, script: true, payload: item.payload });
      });
      deny.addEventListener('click', () => {
        const idx = pendingScriptActions.indexOf(item);
        if (idx >= 0) pendingScriptActions.splice(idx, 1);
        blockedScriptActions.add(`${item.componentId}:${item.action}`);
        renderChrome();
      });
      acts.append(allow, deny);
      row.append(acts);
      consentBar.append(row);
    }
  }

  /* 只有脚本岛/无主字段的冲突需要这块兜底：输入组件自己画冲突条 */
  function renderClashBar() {
    const owned = new Set(current.components
      .filter((c) => INPUT_TYPES.has(c.type || ''))
      .map((c) => c.bind));
    const orphans = (Object.entries(currentDrafts) as [string, { conflict?: { value: any; rev: number } }][])
      .filter(([path, d]) => !!d?.conflict && !owned.has(path)) as [string, { conflict: { value: any; rev: number } }][];
    clashBar.replaceChildren();
    clashBar.hidden = !orphans.length;
    if (!orphans.length) return;
    for (const [path, d] of orphans) {
      const row = el('div', 's-conflict');
      const text = el('p', 's-conflict-text',
        `「${path}」被 Hermes 改过（v${d.conflict.rev}）：${clip(formatValue(d.conflict.value), 120) || '（空）'}。你本地还有一版没提交的改动。`);
      const acts = el('div', 's-conflict-actions');
      const useServer = el('button', 's-btn v-secondary', '用 Hermes 的');
      const keepMine = el('button', 's-btn v-secondary', '保留我的');
      useServer.type = keepMine.type = 'button';
      useServer.addEventListener('click', () => ctx.onResolve(path, 'server'));
      keepMine.addEventListener('click', () => ctx.onResolve(path, 'mine'));
      if (current.status !== 'active') { useServer.disabled = true; keepMine.disabled = true; }
      acts.append(useServer, keepMine);
      row.append(icon('conflict'), text, acts);
      clashBar.append(row);
    }
  }

  function renderChrome() {
    renderClashBar();
    renderConsentBar();
    renderTrace();
    // 内联只是入口卡：正文、交互、冲突选边全部只在展开面板里发生。
    // 构建中优先在内联卡片显示当前正在执行的构建步骤（手机端不抢屏也能看到实时装配进度）。
    const clashCount = (Object.values(currentDrafts) as { conflict?: any }[]).filter((d) => d?.conflict).length;
    compact.classList.toggle('has-clash', clashCount > 0);
    if (building) {
      const active = [...traceItems].reverse().find((t) => t.status === 'running') || traceItems[traceItems.length - 1];
      compactText.textContent = active
        ? `正在构建 · ${active.label}${active.detail ? `（${active.detail}）` : ''}…`
        : '正在实时构建工作台…';
    } else {
      compactText.textContent = clashCount
        ? `${clashCount} 处冲突待选择 · ${countsSummary}`
        : countsSummary;
    }
    const archived = current.status !== 'active';
    root.classList.toggle('is-archived', archived);
    title.textContent = current.title || (building ? '正在构建工作台…' : '工作台');
    const draftCount = Object.keys(currentDrafts).length;
    meta.textContent = building
      ? `构建中 · ${current.components.length} 组件`
      : retryNodeId
        ? '待重试'
        : `v${current.revision}${draftCount ? ` · ${draftCount} 处未提交` : ''}`;
    banner.hidden = !archived;
    if (archived) {
      bannerText.textContent = current.archivedReason === 'session-missing'
        ? '这个工作台所属的会话已不存在，仅供查看。'
        : '这个工作台已随回退或分支切换归档，仅供查看，不能再执行动作。';
    }

    const last = current.actions[current.actions.length - 1];
    let kind = '';
    let text = '';
    if (!archived && progress) {
      kind = 'run';
      text = `Hermes 正在处理 · ${progress}`;
    } else if (!archived && last?.state === 'running') {
      kind = 'run';
      text = 'Hermes 正在处理…';
    } else if (!archived && last?.state === 'queued') {
      kind = 'run';
      text = '已排队，等当前任务结束后自动执行…';
    } else if (last?.state === 'failed') {
      kind = 'err';
      text = `上次动作失败：${last.error || '未知错误'}`;
    } else if (last?.state === 'unverified') {
      kind = 'warn';
      text = last.error || '待核实';
    } else if (flash) {
      kind = flash.err ? 'err' : 'ok';
      text = flash.text;
    }
    status.hidden = !text;
    status.className = `surface-status${kind ? ` is-${kind}` : ''}`;
    statusIcon.innerHTML = ICONS[kind === 'run' ? 'spinner' : kind === 'ok' ? 'check' : 'alert'] || '';
    statusText.textContent = text;
  }

  const syncAll = () => {
    for (const sync of syncers) sync();
    renderChrome();
  };

  /** 新快照（动作结果、轮询对账、刷新） */
  function update(next: Snapshot, nextDrafts: Record<string, Draft>) {
    current = next;
    currentDrafts = nextDrafts;
    if (!building && Array.isArray(next.buildTrace) && next.buildTrace.length && !traceItems.length) {
      traceItems = next.buildTrace.map((t) => ({ ...t }));
    }
    data = withDrafts(next, nextDrafts);
    evalData = evaluateComputed(data, next.computed);
    if (JSON.stringify(next.components) !== signature) rebuild();
    syncAll();
  }

  /** 只有草稿变了（用户打字/拖滑块/点筛选）：更新该路径并即时重算 Reactive DAG */
  function setDrafts(nextDrafts: Record<string, Draft>, path?: string) {
    currentDrafts = nextDrafts;
    if (path) {
      const value = nextDrafts[path] ? nextDrafts[path].value : getPath(current.data, path);
      if (value !== undefined) setPath(data, path, value);
    } else {
      // 无 path 的调用（冲突解决）会增删草稿条目——单路径补丁表达不了,
      // 必须全量重算合并视图,否则 Text/Table/脚本岛继续读到已丢弃的草稿值
      data = withDrafts(current, nextDrafts);
    }
    evalData = evaluateComputed(data, current.computed);
    syncAll();
  }

  update(snapshot, drafts);

  /* 展开为独立工作面板：不搬移 DOM（搬移会让脚本岛 iframe 重载、丢岛内存活状态），
     纯 CSS fixed 定位放大——聊天在左作控制通道，面板在右作工作台。
     两个坑都占过：
       - 消息容器的 content-visibility 会建堆叠上下文，把 fixed/z-index 困在消息里
         ——展开时临时摘掉、收回时恢复；
       - 展开状态记在模块级：轮询对账/补丁落地会重建视图，重建后自动恢复展开，
         否则用户拖滑块拖到一半动作回来面板塌了。 */
  let expanded = false;
  let backdrop: HTMLElement | null = null;
  let cvVictim: HTMLElement | null = null;
  const setExpanded = (on: boolean, teardown = false) => {
    if (expanded === on) return;
    // restore 判定要抢在赋值前：重画恢复时模块级 id 已是这个工作台；
    // 用户点入口卡时它要么为空要么是别的工作台——面板据此决定抢不抢标签
    const restored = on && expandedSurfaceId === currentId;
    expanded = on;
    if (on) expandedSurfaceId = currentId;
    else if (!teardown && expandedSurfaceId === currentId) expandedSurfaceId = null;
    root.classList.toggle('is-expanded', on);
    expandBtn.classList.toggle('is-on', on);
    expandBtn.title = on ? '收起，回到聊天（Esc）' : '展开为独立面板（Esc 收回）';
    // 读屏与手机上都靠这个说清「按了会回到聊天」，图标本身没有文字
    expandBtn.setAttribute('aria-label', on ? '收起工作台，回到聊天' : '展开工作台');
    expandBtn.setAttribute('aria-expanded', on ? 'true' : 'false');
    // 图标跟着状态换：展开时还挂着「四角箭头」，按钮就在骗自己
    iconExpand.hidden = on;
    iconCollapse.hidden = !on;
    // 聊天列压缩由面板外壳统一负责（has-panel-open）——工作台只是面板的一个页型
    if (!teardown) hooks.surfaceExpanded?.(on ? currentId : null, { restored });
    if (on) {
      root.closest('.msg')?.classList.add('has-expanded-surface');
      let n = root.parentElement;
      while (n && n !== document.body) {
        if (getComputedStyle(n).contentVisibility !== 'visible') {
          cvVictim = n;
          n.style.contentVisibility = 'visible';
          break;
        }
        n = n.parentElement;
      }
      backdrop = el('div', 'surface-backdrop');
      backdrop.addEventListener('click', () => setExpanded(false));
      document.body.append(backdrop);
    } else {
      root.closest('.msg')?.classList.remove('has-expanded-surface');
      backdrop?.remove();
      backdrop = null;
      if (cvVictim) { cvVictim.style.contentVisibility = ''; cvVictim = null; }
    }
  };
  expandBtn.addEventListener('click', () => setExpanded(!expanded));
  compact.addEventListener('click', () => setExpanded(true));
  head.addEventListener('click', (e) => {
    if (!(e.target as Element).closest('.surface-expand')) setExpanded(true);
  });
  // 收起态整个面板都是入口（预览区 pointer-events 已关，点击落到这里）
  root.addEventListener('click', (e) => {
    if (!expanded && !(e.target as Element).closest('.surface-expand')) setExpanded(true);
  });
  /* 手机上键盘是「盖」上来的（WebView 布局不收缩），壳把键盘高度写进 --safe-bottom。
     面板若还是 bottom:0，用户点进字段就等于把字段交给键盘盖住——所以：
     ① CSS 上让 .surface.is-expanded 的 bottom 跟着 --safe-bottom；
     ② 焦点进来 / 键盘高度变化时，把那个字段滚到可见区中间。 */
  const keepFocusVisible = (el?: HTMLElement | null) => {
    if (!el) return;
    if (!/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
    // 等键盘动画（~250ms）走完再量，否则算出来的是键盘弹起前的位置
    window.setTimeout(() => {
      if (!expanded || !el.isConnected) return;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 260);
  };
  /* 动作执行期间所有控件都 disabled（连同脚本岛），而浏览器会把正在聚焦的元素
     踢给 body——键盘用户每跑一次动作就得从头 Tab 一遍。记下「谁最后拿着焦点」，
     锁一解除就还回去。 */
  let lastFocus: { path?: string; action?: string; value?: string } | null = null;
  body.addEventListener('focusin', (e) => {
    const el = e.target as HTMLElement;
    const fieldNode = el.closest<HTMLElement>('.s-field');
    lastFocus = fieldNode
      ? { path: fieldNode.dataset.path, value: (el as HTMLInputElement).value }
      : (el.dataset?.action ? { action: el.dataset.action } : null);
    if (expanded) keepFocusVisible(el);
  });

  /**
   * 把记账的焦点还回去。只在「焦点确实被禁用顺走」（此刻落在 body）时动手：
   * 用户自己挪到别处、或者点空白收起键盘，都不该被抢回来。
   * 选项组、甚至整块工作台都可能已经被补丁重建过，所以按 value 认人，不按节点。
   */
  const applyPendingFocus = () => {
    const pending = pendingFocus.get(currentId);
    if (!pending) return false;
    const active = document.activeElement;
    // 5 秒还没等到重挂结束就别还了：那不是「被动作打断」，是用户早就走开了
    if (Date.now() - pending.at > 5000 || (active && active !== document.body) || current.status !== 'active') {
      pendingFocus.delete(currentId);
      return false;
    }
    const scope = pending.path
      ? root.querySelector<HTMLElement>(`.s-field[data-path="${CSS.escape(pending.path)}"]`)
      : root;
    if (!scope) return false;
    const usable = [...scope.querySelectorAll<HTMLElement>('input, textarea, select, button[data-action]')]
      .filter((el) => !(el as HTMLButtonElement).disabled);
    const target = pending.action
      ? usable.find((el) => el.dataset.action === pending.action)
      : usable.find((el) => (el as HTMLInputElement).value === pending.value) || usable[0];
    if (!target) return false;
    // 成功后不销账：紧接着的会话刷新会把这块工作台整个换掉，新视图得靠这条记账
    // 再还一次。用户一动手（pointerdown/keydown）就销账，不会一直粘着。
    target.focus({ preventScroll: true });
    return true;
  };

  // 用户自己一动手，这条记账就不再算数——别跟他抢焦点
  const dropPending = () => pendingFocus.delete(currentId);
  root.addEventListener('pointerdown', dropPending, true);
  root.addEventListener('keydown', dropPending, true);

  /** 锁一解除就记账并尝试归还；节点稍后被换掉也没关系，新视图挂载时会再还一次 */
  const restoreFocusAfterRun = () => {
    if (!lastFocus || current.status !== 'active') return;
    pendingFocus.set(currentId, { ...lastFocus, at: Date.now() });
    applyPendingFocus();
  };
  const onSafeArea = () => {
    if (!expanded) return;
    const active = document.activeElement as HTMLElement | null;
    if (active && body.contains(active)) keepFocusVisible(active);
  };
  window.addEventListener('safearea', onSafeArea);

  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && expanded) setExpanded(false); };
  document.addEventListener('keydown', onKey);
  // 视图重建后恢复展开（在同一个 microtask 之后，等节点先挂进文档）
  if (expandedSurfaceId === currentId) queueMicrotask(() => { if (root.isConnected) setExpanded(true); });
  // 动作收尾的会话刷新会把这个视图整个换掉——换完再把焦点还回去
  if (pendingFocus.has(currentId)) queueMicrotask(() => { if (root.isConnected) applyPendingFocus(); });

  return {
    node: root,
    update,
    setDrafts,
    setExpanded,
    isExpanded: () => expanded,
    applyStreamOp,
    pushTrace,
    resetForStream,
    finalizeStream,
    highlightUpdated,
    setProgress(text: string | null) {
      progress = text || null;
      if (progress) flash = null;
      renderChrome();
    },
    /** 动作开始/结束：立刻把 busy 推到岛和输入组件，不等服务端快照回填 */
    setBusy(on: boolean) {
      const next = !!on;
      if (running === next) return;
      running = next;
      syncAll();
      if (!next) restoreFocusAfterRun();
    },
    isBusy: () => building || running || busyIn(current) || !!isBusy?.(),
    setFlash(text: string | null, err = false) {
      flash = text ? { text, err } : null;
      renderChrome();
    },
    destroy() {
      setExpanded(false, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('safearea', onSafeArea);
      for (const dispose of disposers) { try { dispose(); } catch { /* ignore */ } }
      disposers = [];
      syncers = [];
      mountedParts.clear();
      slotSkeletons.clear();
      orphanNodes.clear();
      islands.clear();
      window.removeEventListener('message', onMessage);
      root.remove();
    },
  };
}
