/* =========================================================
   DeepSeek 聊天助手 — 前端逻辑
   零依赖：Markdown 渲染、SSE 解析、会话管理都手写
   ========================================================= */

import { ARTIFACT_FENCE, formatArtifactResponse } from './artifact-contract.js';
import { createArtifactFrame } from './artifact-form.js';
import { SURFACE_FENCE, resolveContext } from './surface-contract.js';
import {
  draftList,
  draftStorageFull,
  effectiveData,
  getDrafts,
  mergeSnapshot,
  resolveConflict,
  setDraft,
  sweepDrafts,
} from './surface-drafts.js';
import { createSurfaceView } from './surface-renderer.js';

/* ============ 1. Markdown 渲染 ============ */

const ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ESCAPE_MAP[c]);

/* --- 代码高亮（轻量 tokenizer，支持 js/ts/py/json/html/css/bash 等常见语言） --- */
const KEYWORDS = new Set(
  `const let var function return if else for while do break continue class extends new this super
   import from export default async await try catch finally throw typeof instanceof in of delete void
   yield static get set switch case default null undefined true false NaN Infinity
   def elif except lambda pass raise with as assert del global nonlocal and or not is None True False
   self print range len int str float list dict set tuple bool
   public private protected interface implements enum package namespace struct func go defer chan select map
   fn mut impl trait pub use mod match Some None Ok Err Some where loop unsafe ref
   echo cd ls cat grep sed awk curl wget sudo apt npm yarn node python pip git docker exit export source`
    .split(/\s+/)
    .filter(Boolean)
);

const HIGHLIGHT_RE =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|--[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\$]|\\.)*`)|(\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b)|([A-Za-z_$][\w$]*)/g;

function highlight(code, lang = '') {
  const l = String(lang || '').toLowerCase();
  const isMarkup = /html|xml|svg/.test(l);
  const isCss = /css|scss|less/.test(l);
  const out = [];
  let last = 0;

  if (isMarkup) {
    // 标记语言：标签名 + 属性名简单着色
    return escapeHtml(code)
      .replace(/(&lt;\/?)([\w-]+)/g, '$1<span class="tok-f">$2</span>')
      .replace(/([\w-]+)=(&quot;|&#39;|")/g, '<span class="tok-n">$1</span>=$2');
  }
  if (isCss) {
    return escapeHtml(code)
      .replace(/\/\*[\s\S]*?\*\//g, (m) => `<span class="tok-c">${m}</span>`)
      .replace(/([{;]\s*)([\w-]+)(\s*:)/g, '$1<span class="tok-f">$2</span>$3')
      .replace(/(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|fr|deg)?\b)/g, '<span class="tok-n">$1</span>');
  }

  HIGHLIGHT_RE.lastIndex = 0;
  let m;
  while ((m = HIGHLIGHT_RE.exec(code))) {
    if (m.index > last) out.push(escapeHtml(code.slice(last, m.index)));
    const [full, comment, str, num, word] = m;
    if (comment) out.push(`<span class="tok-c">${escapeHtml(comment)}</span>`);
    else if (str) out.push(`<span class="tok-s">${escapeHtml(str)}</span>`);
    else if (num) out.push(`<span class="tok-n">${escapeHtml(num)}</span>`);
    else if (word) {
      const cls = KEYWORDS.has(word) ? 'tok-k' : /^[A-Z]/.test(word) ? 'tok-f' : '';
      out.push(cls ? `<span class="${cls}">${escapeHtml(word)}</span>` : escapeHtml(word));
    }
    last = m.index + full.length;
  }
  if (last < code.length) out.push(escapeHtml(code.slice(last)));
  return out.join('');
}

const SOH = String.fromCharCode(1);
const hasTemml = typeof temml !== 'undefined' && temml && typeof temml.renderToString === 'function';
function mml(tex, display) {
  if (!hasTemml) return null;
  try { return temml.renderToString(tex, { displayMode: !!display }); }
  catch (e) { return null; }
}

/* --- 行内元素 --- */
function renderInline(text) {
  const codes = [];
  // 先把行内代码挖出来，避免里面的 * 被当成强调
  let s = String(text).replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(`<code>${escapeHtml(c)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });

  // 数学公式也先挖出来占位，避免 * ^ _ 被当成强调
  const maths = [];
  const grabMath = (re, d) => {
    s = s.replace(re, (m, tex) => {
      maths.push({ raw: m, tex, d: !!d });
      return `${SOH}${maths.length - 1}${SOH}`;
    });
  };
  grabMath(/\\\(((?:[^\\]|\\(?!\)))+?)\\\)/g);
  grabMath(/\\\[((?:[^\]]|\](?!\\))+?)\\\]/g, 1);
  grabMath(/\$\$([^$\n]+?)\$\$/g, 1);
  grabMath(/\$([^\s$](?:[^$\n]*[^\s$])?)\$(?!\d)/g);

  s = escapeHtml(s);

  // 图片 ![alt](url)
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, alt, url) => {
    const safe = sanitizeUrl(url);
    return safe ? `<img src="${safe}" alt="${alt}" loading="lazy" style="max-width:100%;border-radius:8px">` : alt;
  });
  // 链接 [text](url)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, label, url) => {
    const safe = sanitizeUrl(url);
    return safe
      ? `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
  });
  // 裸链接
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)）]+)/g, (_, pre, url) => {
    const trimmed = url.replace(/[.,;:!?]+$/, '');
    const tail = url.slice(trimmed.length);
    return `${pre}<a href="${sanitizeUrl(trimmed)}" target="_blank" rel="noopener noreferrer">${trimmed}</a>${tail}`;
  });

  s = s
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__([^_]+)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/&lt;br\s*\/?&gt;/gi, '<br>');

  // 还原行内代码
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)] || '');
  s = s.replace(new RegExp(SOH + '([0-9]+)' + SOH, 'g'), (_, i) => {
    const it = maths[Number(i)];
    if (!it) return '';
    const m = mml(it.tex, it.d);
    return m
      ? `<span class="math${it.d ? ' math-block' : ''}">${m}</span>`
      : `<code class="math-raw">${escapeHtml(it.raw)}</code>`;
  });
  return s;
}

/** 只放行 http(s)，用于 <a>/<img>/window.open；返回未转义的 URL 或 '' */
function safeUrl(url = '') {
  const u = String(url).trim();
  return /^https?:\/\//i.test(u) ? u : '';
}

function sanitizeUrl(url = '') {
  const u = String(url).trim().replace(/&amp;/g, '&');
  if (/^(https?:|mailto:|data:image\/)/i.test(u)) return escapeHtml(u).replace(/"/g, '%22');
  if (/^[./#]/.test(u)) return escapeHtml(u);
  return '';
}

/* --- 块级解析 --- */
export function renderMarkdown(src = '') {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;

  const isFence = (l) => /^\s*(```|~~~)(.*)$/.exec(l);
  const isBlank = (l) => !l.trim();

  while (i < lines.length) {
    const line = lines[i];

    /* 代码块 */
    const fence = isFence(line);
    if (fence) {
      const marker = fence[1];
      const lang = fence[2].trim().split(/\s+/)[0] || '';
      const buf = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^\\s*${marker}\\s*$`).test(lines[i])) {
        buf.push(lines[i]);
        i += 1;
      }
      i += 1; // 跳过结束围栏（流式未闭合时 i 已越界，安全）
      const code = buf.join('\n');
      html.push(
        `<pre><div class="code-head"><span>${escapeHtml(lang || 'text')}</span>` +
          `<button class="copy-code" type="button">复制</button></div>` +
          `<code class="lang-${escapeHtml(lang || 'text')}">${highlight(code, lang)}</code></pre>`
      );
      continue;
    }

    if (isBlank(line)) {
      i += 1;
      continue;
    }

    /* 分割线 */
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      html.push('<hr>');
      i += 1;
      continue;
    }

    /* 标题 */
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1].length;
      html.push(`<h${level}>${renderInline(h[2].trim())}</h${level}>`);
      i += 1;
      continue;
    }

    /* 引用 */
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      html.push(`<blockquote>${renderMarkdown(buf.join('\n'))}</blockquote>`);
      continue;
    }

    /* 块级数学公式 $$...$$ 或 \[...\] */
    const mb = /^\s*(\$\$|\\\[)([\s\S]*)$/.exec(line);
    if (mb) {
      const close = mb[1] === '$$' ? '$$' : '\\]';
      let body = mb[2];
      const ci = body.lastIndexOf(close);
      if (body.trim() && ci > 0 && body.slice(ci) === close) {
        body = body.slice(0, ci);
        i += 1;
      } else {
        const mbuf = [body];
        i += 1;
        while (i < lines.length) {
          const mc = lines[i].indexOf(close);
          if (mc >= 0) { mbuf.push(lines[i].slice(0, mc)); i += 1; break; }
          mbuf.push(lines[i]);
          i += 1;
        }
        body = mbuf.join('\n');
      }
      const tex = body.trim();
      const m = mml(tex, true);
      html.push(m ? `<div class="math math-block">${m}</div>` : `<pre class="math-raw">${escapeHtml(tex)}</pre>`);
      continue;
    }

    /* 表格 */
    if (/\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:-]*-[\s|:-]*$/.test(lines[i + 1]) && /-/.test(lines[i + 1])) {
      const parseRow = (l) =>
        l
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const head = parseRow(line);
      const align = parseRow(lines[i + 1]).map((c) =>
        /^:-+:$/.test(c) ? 'center' : /^-+:$/.test(c) ? 'right' : ''
      );
      i += 2;
      const rows = [];
      while (i < lines.length && /\|/.test(lines[i]) && !isBlank(lines[i])) {
        rows.push(parseRow(lines[i]));
        i += 1;
      }
      const th = head.map((c, k) => `<th${align[k] ? ` style="text-align:${align[k]}"` : ''}>${renderInline(c)}</th>`).join('');
      const tb = rows
        .map(
          (r) =>
            `<tr>${r
              .map((c, k) => `<td${align[k] ? ` style="text-align:${align[k]}"` : ''}>${renderInline(c)}</td>`)
              .join('')}</tr>`
        )
        .join('');
      html.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
      continue;
    }

    /* 列表 */
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        const indent = m[1].replace(/\t/g, '    ').length;
        items.push({ indent, ordered: /\d/.test(m[2]), text: m[3] });
        i += 1;
        // 列表项的续行（缩进更深且不是新列表项）
        while (i < lines.length && !isBlank(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) && /^\s{2,}/.test(lines[i])) {
          items[items.length - 1].text += ' ' + lines[i].trim();
          i += 1;
        }
      }
      html.push(buildList(items));
      continue;
    }

    /* 段落 */
    const buf = [];
    while (
      i < lines.length &&
      !isBlank(lines[i]) &&
      !isFence(lines[i]) &&
      !/^(#{1,6})\s/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) &&
      !/^\s*(\$\$|\\\[)/.test(lines[i]) &&
      !/^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i])
    ) {
      buf.push(lines[i]);
      i += 1;
    }
    if (buf.length) html.push(`<p>${renderInline(buf.join('\n')).replace(/\n/g, '<br>')}</p>`);
    else i += 1;
  }

  return html.join('');
}

function buildList(items) {
  // 按缩进构建嵌套列表
  let out = '';
  const stack = [];
  for (const it of items) {
    const tag = it.ordered ? 'ol' : 'ul';
    if (!stack.length) {
      stack.push({ indent: it.indent, tag });
      out += `<${tag}>`;
    } else if (it.indent > stack[stack.length - 1].indent + 1) {
      stack.push({ indent: it.indent, tag });
      out += `<${tag}>`;
    } else {
      while (stack.length > 1 && it.indent < stack[stack.length - 1].indent) {
        out += `</li></${stack.pop().tag}>`;
      }
      if (stack[stack.length - 1].tag !== tag) {
        out += `</li></${stack.pop().tag}><${tag}>`;
        stack.push({ indent: it.indent, tag });
      } else {
        out += '</li>';
      }
    }
    out += `<li>${renderInline(it.text)}`;
  }
  while (stack.length) out += `</li></${stack.pop().tag}>`;
  return out;
}

/* ============ 2. 工具函数 ============ */

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const uid = () => Math.random().toString(36).slice(2, 10);
const fmtTime = (ts) => {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    : `${d.getMonth() + 1}/${d.getDate()}`;
};
const fmtNum = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/* ============ 3. 状态 ============ */

const state = {
  config: null,
  sessions: [],
  sessionId: null,
  messages: [],
  model: 'deepseek-flash',
  streaming: false,
  streamToken: 0,      // 每发起/放弃一条流就 +1，用来判定「这条流是否还属于当前视图」
  abortCtrl: null,
  useSearch: true,
  thinking: false,
  branches: {},        // nodeId → { index, count, ids }
  editing: null,       // { nodeId, parentId } 正在编辑的旧提问
  attachments: [],     // 待发送的附件（已上传到官方 Files API）
  deepMode: false,     // 下一条消息是否走深度（hermes agent 后端）
  scriptsMode: localStorage.getItem('ds.scripts') !== '0',  // 深度任务是否允许生成交互应用（脚本岛）
  deepLocked: false,   // 当前会话已绑定 hermes——永久线性深度,不可切回
  deepPoll: null,      // 断连恢复轮询的 timer
  browserPreview: null,
  surfaces: new Map(),      // surfaceId → 服务端快照（权威状态）
  surfaceViews: new Map(),  // surfaceId → 当前挂载的视图
  surfacePolls: new Map(),  // surfaceId → 动作轮询 timer
  surfaceRuns: new Set(),   // 正在流式执行动作的 surfaceId
  surfaceFlashes: new Map(), // surfaceId → { text, err }：动作结果提示，要活过重画
};

const LS = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`ds.${k}`);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`ds.${k}`, JSON.stringify(v));
    } catch {
      /* 忽略 */
    }
  },
};

/* ============ 4. 初始化 ============ */

const els = {
  app: $('#app'),
  sidebar: $('#sidebar'),
  scrim: $('#scrim'),
  sessionList: $('#sessionList'),
  messages: $('#messages'),
  scroll: $('#scroll'),
  input: $('#input'),
  btnSend: $('#btnSend'),
  modelSelect: $('#modelSelect'),
  btnSearch: $('#btnSearch'),
  chatTitle: $('#chatTitle'),
  composer: $('#composer'),
  usageText: $('#usageText'),
  hintText: $('#hintText'),
  settingsModal: $('#settingsModal'),
  apiKeyInput: $('#apiKeyInput'),
  baseUrlInput: $('#baseUrlInput'),
  sysPromptInput: $('#sysPromptInput'),
  searchCheck: $('#searchCheck'),
  searchStatus: $('#searchStatus'),
  readUrlCheck: $('#readUrlCheck'),
  thinkingCheck: $('#thinkingCheck'),
  safetyCheck: $('#safetyCheck'),
  titleCheck: $('#titleCheck'),
  attachStrip: $('#attachStrip'),
  filePicker: $('#filePicker'),
  btnAttach: $('#btnAttach'),
  keyDot: $('#keyDot'),
  toast: $('#toast'),
  btnThink: $('#btnThink'),
  btnDeep: $('#btnDeep'),
  btnScripts: $('#btnScripts'),
  btnBrowserPreview: $('#btnBrowserPreview'),
  btnJumpLatest: $('#btnJumpLatest'),
  sourcesScrim: $('#sourcesScrim'),
  sourcesDrawer: $('#sourcesDrawer'),
  sourcesCount: $('#sourcesCount'),
  sourcesBody: $('#sourcesBody'),
  btnCloseSources: $('#btnCloseSources'),
};

function authToken() {
  return localStorage.getItem('ds.token') || '';
}

function authHeaders(extra = {}) {
  const t = authToken();
  return t ? { ...extra, Authorization: 'Bearer ' + t } : extra;
}

function showAuthGate() {
  const gate = document.getElementById('authGate');
  if (gate) gate.hidden = false;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: authHeaders({ 'Content-Type': 'application/json', ...(opts.headers || {}) }),
  });
  if (res.status === 401) {
    showAuthGate();
    throw new Error('需要访问令牌');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;   // 调用方要按状态码分流（404 = 东西没了）
    throw err;
  }
  return data;
}

function toast(msg, isErr = false) {
  els.toast.textContent = msg;
  els.toast.className = `toast show${isErr ? ' err' : ''}`;
  els.toast.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    els.toast.classList.remove('show');
    setTimeout(() => (els.toast.hidden = true), 260);
  }, 2600);
}

/* ---------- 主题 ---------- */
function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  LS.set('theme', t);
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', t === 'dark' ? '#17150f' : '#f7f5f0');
}

async function init() {
  // 一次性迁移：旧版本收起后没有任何入口能展开，这里强制恢复为展开并清掉旧状态，
  // 用户之后可以正常用汉堡按钮收起。
  if (LS.get('collapsedMigrated', false) !== true) {
    LS.set('collapsed', false);
    LS.set('collapsedMigrated', true);
  }
  els.app.classList.toggle('collapsed', LS.get('collapsed', false));
  sweepDrafts();   // 清掉太久没碰过的工作台草稿
  state.model = LS.get('model', 'deepseek-flash');
  // 老版本存下来的已停用模型名，直接兜底到新模型
  if (!['deepseek-flash', 'deepseek-v4-pro'].includes(state.model)) state.model = 'deepseek-flash';
  els.modelSelect.value = state.model;

  await loadConfig();
  await loadSessions();

  const last = LS.get('sessionId', null);
  if (last && state.sessions.some((s) => s.id === last)) {
    await openSession(last);
  } else {
    renderWelcome();
  }

  bindEvents();
  autosize();
  // 手机端不抢焦点：键盘弹起吃掉半屏，用户多半是想先读/先翻，不是自己打字
  if (!matchMedia('(pointer: coarse)').matches) els.input.focus();
}

async function loadConfig() {
  try {
    state.config = await api('/api/config');
    state.useSearch = state.config.webSearch;
    state.thinking = state.config.thinking;
    syncSearchBtn();
    syncThinkBtn();
    els.keyDot.classList.toggle('ok', state.config.hasKey);
    els.keyDot.title = state.config.hasKey ? `已配置 ${state.config.keyHint}` : 'API Key 未配置';
    fillSettingsForm();
  } catch (err) {
    toast(`读取配置失败：${err.message}`, true);
  }
}

async function loadSessions() {
  try {
    const { sessions } = await api('/api/sessions');
    state.sessions = sessions;
    renderSessionList();
  } catch (err) {
    console.warn(err);
  }
}

/* ============ 5. 会话列表 ============ */

function renderSessionList() {
  els.sessionList.innerHTML = '';
  if (!state.sessions.length) {
    els.sessionList.append(el('div', 'session-empty', '还没有对话记录\n点上面「开启新对话」开始'));
    return;
  }
  const groups = { 今天: [], 更早: [] };
  const today = new Date().toDateString();
  for (const s of state.sessions) {
    (new Date(s.updatedAt).toDateString() === today ? groups['今天'] : groups['更早']).push(s);
  }
  for (const [label, list] of Object.entries(groups)) {
    if (!list.length) continue;
    els.sessionList.append(el('div', 'session-group-label', label));
    for (const s of list) {
      const item = el('div', `session-item${s.id === state.sessionId ? ' active' : ''}`);
      item.dataset.id = s.id;
      item.append(el('span', 's-title', s.title || '新对话'));
      if (s.model === 'deepseek-v4-pro') item.append(el('span', 's-badge', 'Pro'));
      if (s.hermesId) item.append(el('span', 's-badge deep', '深度'));
      const del = el('button', 's-del');
      del.title = '删除对话';
      del.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>`;
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`删除「${s.title}」？`)) return;
        await api(`/api/sessions/${s.id}`, { method: 'DELETE' });
        state.sessions = state.sessions.filter((x) => x.id !== s.id);
        if (state.sessionId === s.id) {
          state.streamToken += 1;
          state.sessionId = null;
          state.messages = [];
          state.surfaces = new Map();
          state.surfaceFlashes.clear();
          stopAllSurfacePolls();
          state.browserPreview = null;
          LS.set('sessionId', null);
          renderWelcome();
        }
        renderSessionList();
        toast('已删除');
      });
      item.append(del);
      item.addEventListener('click', () => {
        openSession(s.id);
        els.app.classList.remove('mobile-open');
      });
      els.sessionList.append(item);
    }
  }
}

async function openSession(id) {
  clearStreamAnchor();
  if (state.streaming) stopStreaming();
  state.streamToken += 1;   // 让旧会话里在途的流作废
  try {
    const { session, surfaces } = await api(`/api/sessions/${id}`);
    untrackDeepRun();
    stopAllSurfacePolls();
    state.sessionId = session.id;
    state.messages = session.messages || [];
    state.branches = session.branches || {};
    syncSessionSurfaces(surfaces);
    state.model = session.model || state.model;
    state.deepLocked = !!session.hermesId;
    state.browserPreview = null;
    els.btnBrowserPreview.setAttribute('aria-pressed', 'false');
    syncDeepUI();
    els.modelSelect.value = state.model;
    LS.set('sessionId', id);
    LS.set('model', state.model);
    els.chatTitle.textContent = session.title || '';
    renderMessages();
    renderSessionList();
    scrollToBottom(true);
    // 断连恢复: 这个会话的深度任务还在跑——开始追踪,跑完自动更新
    if (session.deepRunning) {
      const secs = Math.floor((Date.now() - session.deepRunning.startedAt) / 1000);
      els.hintText.textContent = `深度任务执行中（已运行 ${Math.floor(secs / 60)} 分 ${secs % 60} 秒）…`;
      trackDeepRun(session.id);
    }
    // 工作台动作同理: 还有排队/执行中的动作就接着轮询
    for (const snapshot of state.surfaces.values()) {
      if (surfaceBusy(snapshot)) startSurfacePoll(snapshot.surfaceId);
    }
  } catch (err) {
    toast(`打开会话失败：${err.message}`, true);
  }
}

/* ============ 6. 消息渲染 ============ */

function renderWelcome() {
  // 注意：这里不能顺手清 state.sessionId——编辑/重生成第一条提问时发送管道会
  // 把消息截空再重画，空列表会走到这里，一旦清掉 sessionId 编辑就会退化成新建会话
  //（正经的「新对话/删会话」路径自己会先清掉再调这里）。
  els.chatTitle.textContent = '';
  els.usageText.textContent = '';
  els.messages.innerHTML = '';

  const wrap = el('div', 'welcome');
  wrap.innerHTML = `
    <div class="welcome-mark">
      <svg viewBox="0 0 28 28" width="40" height="40" fill="none">
        <path d="M4.5 17.5c0-5.2 4.2-9.4 9.4-9.4 3.9 0 7.3 2.4 8.7 5.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
        <path d="M4.5 17.5c2.6 0 3.7 1.7 5 3.1 1.4 1.4 3 2.6 5.7 2.6 3.1 0 5.1-1.6 6.3-3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
        <circle cx="19.6" cy="11.4" r="1.05" fill="currentColor"/>
      </svg>
    </div>
    <h1>今天想聊点什么？</h1>
    <p class="welcome-sub">问问题、查资料、读文档，或让它帮你写代码。${state.config?.webSearch ? '需要最新消息时会自动联网。' : ''}</p>
    <div class="suggests"></div>`;

  const suggests = [
    ['news', '查一下最新消息', '今天科技圈有什么值得关注的新闻？帮我汇总一下', '汇总今日要闻并附来源'],
    ['book', '解释一个概念', '用打比方的方式解释什么是「向量数据库」', '用打比方的方式讲清抽象概念'],
    ['code', '写点代码', '用 Node.js 写一个带重试和超时的 fetch 封装', '写出可以直接用的实现'],
    ['link', '读一篇网页', '帮我总结 https://nodejs.org/en/blog 最近一篇文章的要点', '丢个链接，提炼重点'],
  ];
  const icons = {
    news: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.3 3.8 5.2 3.8 8.5s-1.3 6.2-3.8 8.5c-2.5-2.3-3.8-5.2-3.8-8.5S9.5 5.8 12 3.5Z"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5Z"/><path d="M4 5.5v15M8 7h8M8 11h6"/>',
    code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5M13 4l-2 16"/>',
    link: '<path d="M10 13.5a3.6 3.6 0 0 0 5.1 0l2.2-2.2a3.6 3.6 0 0 0-5.1-5.1L11 7.4"/><path d="M14 10.5a3.6 3.6 0 0 0-5.1 0L6.7 12.7a3.6 3.6 0 0 0 5.1 5.1l1.2-1.2"/>',
  };
  const box = wrap.querySelector('.suggests');
  for (const [icon, title, text, desc] of suggests) {
    const b = el('button', 'suggest');
    b.innerHTML = `<span class="s-ico"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${icons[icon]}</svg></span><span class="s-main"><b>${escapeHtml(title)}</b><span>${escapeHtml(desc)}</span></span><span class="s-go" aria-hidden="true">↗</span>`;
    b.addEventListener('click', () => {
      els.input.value = text;
      autosize();
      updateSendState();
      send();
    });
    box.append(b);
  }

  els.messages.append(wrap);
}

function renderMessages() {
  editSession = null;   // 任何重画都会销毁编辑 UI，状态同步置空（切会话/新会话天然取消编辑）
  // 工作台视图跟着 DOM 一起销毁；草稿在草稿库里，重画后原样灌回
  for (const view of state.surfaceViews.values()) view.destroy();
  state.surfaceViews.clear();
  els.messages.innerHTML = '';
  if (!state.messages.length) {
    renderWelcome();
    return;
  }
  for (const m of state.messages) {
    if (m.role === 'user') addUserMessage(m.content, m.id, m.files);
    else if (m.role === 'assistant') {
      // finish() 触发同步冲刷：setContent 走的是为流式输出设计的 60ms 节流渲染，
      // 历史消息若不冲刷，openSession 的 scrollToBottom 会在空壳状态下量出错误高度
      const a = addAssistantMessage(m.content, m.reasoning, m.tools, m.model, m.id, m.annotations || null);
      a.finish();
      const preview = state.browserPreview;
      if (preview && m.id === preview.assistantId) showBrowserPreview(a.node, preview.image);
      if (m.artifactHtml && m === state.messages.at(-1)) showArtifactForm(a.node, m.id, m.artifactHtml);
      // 工作台挂在「生成它的那条回答」下面
      const snapshot = surfaceFor(m.id);
      if (snapshot) mountSurface(a.node, snapshot);
    }
  }
  paintBranches();
  applyAccurateCV();
}

function showArtifactForm(msg, assistantId, html) {
  const sessionId = state.sessionId;
  const owner = state.streamToken;
  const card = el('section', 'artifact-form');
  const status = el('p', 'artifact-note');
  status.setAttribute('role', 'status');
  const review = el('div', 'artifact-review');
  review.hidden = true;
  const current = () => card.isConnected && !state.streaming && state.streamToken === owner && state.sessionId === sessionId &&
    state.messages.at(-1)?.id === assistantId;
  const frame = createArtifactFrame(html, (fields) => {
    if (!current()) return;
    if (!fields) {
      review.hidden = true;
      status.textContent = '表单回复为空或太长，请检查后重试。';
      return;
    }
    status.textContent = '';
    const values = el('dl', 'artifact-values');
    for (const [name, value] of fields) {
      values.append(el('dt', '', name), el('dd', '', value || '（空）'));
    }
    const confirm = el('button', 'btn-primary', '确认发送给 Hermes');
    const back = el('button', 'tool-pill', '返回修改');
    confirm.type = back.type = 'button';
    back.onclick = () => {
      review.hidden = true;
      frame.inert = false;
      frame.focus();
    };
    confirm.onclick = (event) => {
      if (!event.isTrusted || !current()) return;
      confirm.disabled = true;
      send(null, { assistantId, fields });
    };
    const actions = el('div', 'artifact-actions');
    actions.append(back, confirm);
    review.replaceChildren(el('strong', '', '请核对将发往当前对话的内容'), values, actions);
    frame.inert = true;
    review.hidden = false;
    review.scrollIntoView({ block: 'nearest' });
    confirm.focus({ preventScroll: true });
  });
  card.append(el('strong', '', '交互表单'),
    el('p', 'artifact-note', '由 Hermes 生成。不要在这里填写密码、验证码或令牌；确认后，回复会进入聊天历史。'));
  if (frame) card.append(frame, status, review);
  else card.append(el('p', 'artifact-note', '表单没有可用字段，请在聊天中回复。'));
  msg.querySelector('.prose').after(card);
}

function showBrowserPreview(msg, image) {
  const card = el('figure', 'browser-preview');
  if (image) {
    const img = el('img');
    img.alt = 'Hermes 浏览器的页面截图';
    img.src = image;
    card.append(img);
  }
  card.append(el('figcaption', '', image
    ? '浏览器截图 · 只读，不是直播'
    : '未收到浏览器截图。请确认任务打开了网页。'));
  msg.querySelector('.prose').after(card);
}

/* ============ 6.5 工作台（Hermes 双向 Generative UI） ============
   服务端持有权威快照（版本号 + 字段版本），这里只做三件事：
   渲染快照、保管本地草稿、把用户点按钮的动作发出去。
   草稿与快照的合并规则在 surface-drafts.js / surface-contract.js。 */

const surfaceFor = (nodeId) => [...state.surfaces.values()].find((s) => s.anchorNodeId === nodeId);
const surfaceBusy = (snapshot) => snapshot.actions.some((a) => a.state === 'queued' || a.state === 'running');

/** 会话详情里的工作台快照 → 本地状态；草稿按三方规则合进去（冲突不覆盖，只标记） */
function syncSessionSurfaces(list) {
  const next = new Map();
  for (const snapshot of list || []) {
    const prev = state.surfaces.get(snapshot.surfaceId);
    if (prev && prev.revision > snapshot.revision) {
      next.set(snapshot.surfaceId, prev);
      continue;
    }
    next.set(snapshot.surfaceId, snapshot);
    mergeSnapshot(snapshot.surfaceId, snapshot);
  }
  state.surfaces = next;
}

/** 任何途径拿到的新快照（动作结果、轮询对账、流式结束）都走这里：版本不回退 */
function applySnapshot(snapshot) {
  if (!snapshot?.surfaceId) return;
  if (snapshot.sessionId && state.sessionId && snapshot.sessionId !== state.sessionId) return;
  const prev = state.surfaces.get(snapshot.surfaceId);
  if (prev && prev.revision > snapshot.revision) return;
  state.surfaces.set(snapshot.surfaceId, snapshot);
  const { conflicts } = mergeSnapshot(snapshot.surfaceId, snapshot);
  const view = state.surfaceViews.get(snapshot.surfaceId);
  if (view) view.update(snapshot, getDrafts(snapshot.surfaceId));
  if (conflicts.length) toast(`有 ${conflicts.length} 个字段被 Hermes 更新过，请确认冲突`, true);
  scheduleHeightRefresh();
}

function mountSurface(msgNode, snapshot) {
  const surfaceId = snapshot.surfaceId;
  const current = () => state.surfaces.get(surfaceId) || snapshot;
  const view = createSurfaceView({
    snapshot,
    drafts: getDrafts(surfaceId),
    isBusy: () => state.surfaceRuns.has(surfaceId),
    onDraft: (path, value) => {
      view.setDrafts(setDraft(surfaceId, current(), path, value), path);
      if (draftStorageFull()) toastOnce('draft-full', '本地存储已满，工作台草稿在刷新后会丢失', true);
      scheduleHeightRefresh();
    },
    onResolve: (path, choice) => {
      view.setDrafts(resolveConflict(surfaceId, current(), path, choice));
      scheduleHeightRefresh();
    },
    onAction: (button) => runSurfaceAction(surfaceId, button),
  });
  msgNode.querySelector('.prose').after(view.node);
  state.surfaceViews.set(surfaceId, view);
  // 上一条动作的结果提示：重画后接着显示，直到下一次动作
  const flash = state.surfaceFlashes.get(surfaceId);
  if (flash) view.setFlash(flash.text, flash.err);
  return view;
}

/** 动作结果提示写进模块状态：renderMessages() 会销毁视图，提示不能跟着 DOM 一起没 */
function setSurfaceFlash(surfaceId, text, err = false) {
  state.surfaceFlashes.set(surfaceId, { text, err });
  state.surfaceViews.get(surfaceId)?.setFlash(text, err);
}

/** 工作台高度会变（多行文本、冲突条、状态行）：通知 content-visibility 的高度缓存重测 */
let heightTimer = 0;
function scheduleHeightRefresh() {
  clearTimeout(heightTimer);
  heightTimer = setTimeout(() => {
    if (state.messages.length) applyAccurateCV();
  }, 250);
}

const toasted = new Set();
function toastOnce(key, msg, isErr = false) {
  if (toasted.has(key)) return;
  toasted.add(key);
  toast(msg, isErr);
}

// 服务端每 15s 发一次 `: ping` 心跳（server.js openSse）。超过这个时间一个字节都没来，
// 就当连接已经悄悄断了（切网络/进电梯），别让界面一直转圈——转成轮询对账。
// 测试里用 globalThis.__SURFACE_STALL_MS 调短。
const SURFACE_STALL_MS = Number(globalThis.__SURFACE_STALL_MS) || 45_000;

/** eventId：一次点击一个，服务端按它去重（同一 eventId 只受理一次） */
function newEventId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `evt-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function refreshSessionKeepingScroll() {
  if (!state.sessionId || state.streaming) return;
  const y = els.scroll.scrollTop;
  await refreshSession();
  els.scroll.scrollTop = y;
}

/**
 * 用户点了工作台按钮。动作只是「请求 Hermes 做一件事」：
 *   - 锁空闲：服务端流式返回进度与结果；
 *   - 锁被占（聊天轮/别的动作在跑）：202 排队，轮询等结果；
 *   - 过期/归档：409，带回最新快照和冲突字段，用户确认后再点。
 * 断网不重发——eventId 幂等由服务端兜底，客户端只轮询对账。
 */
async function runSurfaceAction(surfaceId, button) {
  const snapshot = state.surfaces.get(surfaceId);
  // 视图每次现取：动作执行期间消息区可能重画（聊天轮结束、轮询对账），旧视图已经 detached
  const live = () => state.surfaceViews.get(surfaceId);
  if (!snapshot || snapshot.status !== 'active') return;
  if (state.surfaceRuns.has(surfaceId) || surfaceBusy(snapshot)) return;

  const drafts = getDrafts(surfaceId);
  const body = {
    eventId: newEventId(),
    baseRevision: snapshot.revision,
    action: button.action,
    sourceComponentId: button.id,
    // 脚本动作没有声明参数：用户输入走 payload（服务端限体积），不做路径重解析
    ...(button.script
      ? (button.payload !== undefined ? { payload: button.payload } : {})
      : { context: resolveContext(button.context, effectiveData(snapshot, drafts)) }),
    drafts: draftList(drafts),
  };

  state.surfaceFlashes.delete(surfaceId);
  state.surfaceRuns.add(surfaceId);
  live()?.setProgress('等待 Hermes 响应…');
  const ctrl = new AbortController();
  let completed = false;
  try {
    const res = await fetch(`/api/surfaces/${surfaceId}/actions`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      signal: ctrl.signal,
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      showAuthGate();
      return;
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (err.snapshot) applySnapshot(err.snapshot);
      toast(err.error || `HTTP ${res.status}`, true);
      return;
    }
    if (res.status === 202) {
      const queued = await res.json();
      applySnapshot(queued.surface);
      startSurfacePoll(surfaceId);
      return;
    }
    await readSurfaceStream(res, surfaceId, ctrl);
    completed = true;
  } catch {
    // 断网/掉线/静默超时：动作可能已经被受理并执行了。绝不重发，只轮询对账。
    toast('连接中断，动作可能已提交；正在核实结果…', true);
    startSurfacePoll(surfaceId);
  } finally {
    state.surfaceRuns.delete(surfaceId);
    live()?.setProgress(null);
    // 动作轮在消息树里留下了自己的节点：拉一次会话把「动作 + 回答」接上
    if (completed) await refreshSessionKeepingScroll();
  }
}

async function readSurfaceStream(res, surfaceId, ctrl) {
  if (!res.body) throw new Error('浏览器不支持流式读取');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let lastAt = Date.now();
  const watchdog = setInterval(() => {
    if (Date.now() - lastAt > SURFACE_STALL_MS) ctrl.abort();
  }, Math.min(5000, SURFACE_STALL_MS));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      lastAt = Date.now();   // 心跳注释行也算：只要有字节在流动，连接就是活的
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const raw = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        for (const line of raw.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let evt;
          try {
            evt = JSON.parse(payload);
          } catch {
            continue;
          }
          handleSurfaceEvent(evt, surfaceId);
        }
      }
    }
  } finally {
    clearInterval(watchdog);
  }
}

function handleSurfaceEvent(evt, surfaceId) {
  const view = state.surfaceViews.get(surfaceId);
  switch (evt.type) {
    case 'action':
      view?.setProgress('已受理，执行中…');
      break;
    case 'reasoning':
      view?.setProgress('正在思考…');
      break;
    case 'content':
      view?.setProgress('正在生成结果…');
      break;
    case 'tool_start':
      view?.setProgress(evt.label || '正在调用工具…');
      break;
    case 'tool_result':
      view?.setProgress(evt.ok ? '工具完成，继续…' : '工具失败，继续…');
      break;
    case 'error':
      view?.setProgress(`出错：${evt.message || '未知错误'}`);
      break;
    case 'notice':
      toast(evt.text);
      break;
    case 'action_end': {
      applySnapshot(evt.surface);
      if (evt.state === 'failed') {
        const why = evt.error || '未知错误';
        setSurfaceFlash(surfaceId, `动作失败：${why}`, true);
        toast(`动作失败：${why}`, true);
      } else {
        setSurfaceFlash(surfaceId, evt.changedPaths?.length
          ? `已更新到 v${evt.surface.revision}（${evt.changedPaths.length} 个字段）`
          : '已完成，工作台没有变化');
      }
      break;
    }
    default:
      break;
  }
}

/* 断线/排队恢复：动作的权威状态在服务端，客户端只轮询对账 */
function startSurfacePoll(surfaceId) {
  if (state.surfacePolls.has(surfaceId)) return;
  state.surfacePolls.set(surfaceId, setInterval(() => pollSurface(surfaceId), 4000));
}

function stopSurfacePoll(surfaceId) {
  const timer = state.surfacePolls.get(surfaceId);
  if (timer) clearInterval(timer);
  state.surfacePolls.delete(surfaceId);
}

function stopAllSurfacePolls() {
  for (const surfaceId of [...state.surfacePolls.keys()]) stopSurfacePoll(surfaceId);
}

async function pollSurface(surfaceId) {
  if (state.surfaceRuns.has(surfaceId)) return;   // 流还活着，轮询只是兜底
  try {
    const { surface, running } = await api(`/api/surfaces/${surfaceId}`);
    const local = state.surfaces.get(surfaceId);
    const wasBusy = local ? surfaceBusy(local) : false;
    // 断线期间服务端可能已经受理并跑完了动作：本地不知道的动作/版本也算「有变化」
    const unseen = !local || local.actions.length !== surface.actions.length || local.revision !== surface.revision;
    applySnapshot(surface);
    const view = state.surfaceViews.get(surfaceId);
    if (surfaceBusy(surface)) {
      view?.setProgress(running?.tools?.length ? `已用工具 ×${running.tools.length}` : 'Hermes 正在处理…');
      if (!state.surfacePolls.has(surfaceId)) startSurfacePoll(surfaceId);
      return;
    }
    stopSurfacePoll(surfaceId);
    view?.setProgress(null);
    if (!wasBusy && !unseen) return;
    const last = surface.actions.at(-1);
    if (last?.state === 'failed' || last?.state === 'unverified') {
      setSurfaceFlash(surfaceId, last.error || '待核实', true);
    } else {
      setSurfaceFlash(surfaceId, last?.resultingRevision
        ? `已更新到 v${surface.revision}`
        : '已完成，工作台没有变化');
    }
    await refreshSessionKeepingScroll();
  } catch (err) {
    if (err?.status === 404) {
      // 工作台没了（会话被删）：别再轮询一个不存在的东西
      stopSurfacePoll(surfaceId);
      state.surfaces.delete(surfaceId);
      state.surfaceFlashes.delete(surfaceId);
      state.surfaceViews.get(surfaceId)?.destroy();
      state.surfaceViews.delete(surfaceId);
      return;
    }
    /* 网络抖动时下一轮再试 */
  }
}

/* 精确高度版 content-visibility：估计值取实测高度，
   锚定依赖准确几何不失真，滚动省掉屏外渲染（移植自旧安卓端） */
const cvHeights = {};
// 宽度变化（旋转/分屏）会让缓存高度全部失真：整表作废重测
let cvWidth = 0;
function applyAccurateCV() {
  const w = els.messages.clientWidth;
  if (w !== cvWidth) {
    cvWidth = w;
    for (const k in cvHeights) delete cvHeights[k];
    els.messages.querySelectorAll('.msg.cv').forEach((n) => {
      n.classList.remove('cv');
      n.style.containIntrinsicSize = '';
    });
  }
  const nodes = els.messages.querySelectorAll('.msg[data-id]');
  for (const n of nodes) {
    const h = Math.round(n.getBoundingClientRect().height);
    if (h > 0) cvHeights[n.getAttribute('data-id')] = h;
  }
  for (const n of nodes) {
    const h = cvHeights[n.getAttribute('data-id')];
    if (h > 0) {
      n.classList.add('cv');
      n.style.containIntrinsicSize = 'auto ' + h + 'px';
    }
  }
}

/** 给每条消息挂上「同一位置有几个版本」的切换器 */
/** node id 只含 [\w-]，但仍做一次转义：CSS.escape 在旧 WebView 上不存在 */
function cssEscape(v) {
  return String(v).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
}

function paintBranches() {
  els.messages.querySelectorAll('.branch-switch').forEach((n) => n.remove());
  for (const m of state.messages) {
    const info = state.branches?.[m.id];
    if (!info || info.count < 2) continue;
    const msg = els.messages.querySelector(`.msg[data-id="${cssEscape(m.id)}"]`);
    if (!msg) continue;
    const sw = el('div', 'branch-switch');
    sw.innerHTML = `
      <button class="b-prev" type="button" aria-label="上一个版本">‹</button>
      <span class="b-count"></span>
      <button class="b-next" type="button" aria-label="下一个版本">›</button>`;
    sw.querySelector('.b-count').textContent = `${info.index} / ${info.count}`;
    sw.querySelector('.b-prev').disabled = info.index <= 1;
    sw.querySelector('.b-next').disabled = info.index >= info.count;
    sw.addEventListener('click', (e) => {
      const dir = e.target.closest('.b-prev') ? 'prev' : e.target.closest('.b-next') ? 'next' : null;
      if (dir) switchBranch(m.id, dir);
    });
    // 提问没有 .msg-role（那是回答的标题行），挂到自己的 actions 区，否则编辑分支永远画不出切换器
    (msg.querySelector('.msg-role') || msg.querySelector('.user-actions'))?.append(sw);
  }
}

/**
 * 同一个提问位置存了多个版本，左右翻页。
 * 只挪「当前看的分支末端」，不动消息内容本身，所以旧回答一直都在。
 */
async function switchBranch(nodeId, dir) {
  if (state.streaming) {
    toast('正在生成，先停止再切换版本');
    return;
  }
  if (!state.sessionId) return;
  try {
    await api(`/api/sessions/${state.sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify({ leafId: dir, leafIdFrom: nodeId }),
    });
    await openSession(state.sessionId);
  } catch (err) {
    toast(`切换版本失败：${err.message}`, true);
  }
}

function addUserMessage(text, nodeId, files) {
  els.messages.querySelector('.welcome')?.remove();
  const msg = el('div', 'msg user');
  if (state.deepLocked) msg.classList.add('deep-linear');   // 线性线程: 隐藏编辑入口
  if (nodeId) msg.dataset.id = nodeId;
  // 工作台动作的痕迹不是「用户说的话」：渲染成紧凑的操作条。
  // 兼容旧格式（带动作名括号和参数 JSON）：只取第一行的按钮文字
  const actionLabel = text.match(/^\[工作台动作\] (.+?)(?:（[a-z0-9_]+）)?(?:\n[\s\S]*)?$/)?.[1];
  if (actionLabel) msg.classList.add('surface-action');
  msg.innerHTML = `
    <div class="msg-body">
      <div class="bubble"></div>
      <div class="msg-files"></div>
      <div class="msg-actions user-actions">
        <button class="act-edit" type="button" title="编辑这条提问（发送后保留旧版本）" aria-label="编辑提问">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17Z"/><path d="m14.5 7 3 3"/></svg>
        </button>
        <button class="act-rewind" type="button" title="从这里回退：删掉这条及之后的所有内容，重新发问" aria-label="回退到这里">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>
          <span class="act-label">回退</span>
        </button>
      </div>
    </div>`;
  msg.querySelector('.bubble').textContent = actionLabel ? `点击了「${actionLabel}」` : text;
  if (files && files.length) {
    const box = msg.querySelector('.msg-files');
    for (const f of files) {
      const chip = el('div', 'chip');
      chip.append(el('span', 'c-name', f.name || '文件'));
      if (f.fileId) chip.append(el('span', 'c-size', f.image ? '图片' : '已解析'));
      else if (f.imageDropped) chip.append(el('span', 'c-size', '已省略'));
      box.append(chip);
    }
  } else {
    msg.querySelector('.msg-files')?.remove();
  }
  // 深度会话专属: 回退按钮(线性线程的"后悔药")
  const rewindBtn = msg.querySelector('.act-rewind');
  if (state.deepLocked && nodeId) {
    rewindBtn.hidden = false;
    rewindBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm('回退到这里？这条提问及之后的所有内容都会被删掉（原深度线程封存，新线程会带上之前的完整上下文）。')) return;
      try {
        await api(`/api/sessions/${state.sessionId}/rewind`, {
          method: 'POST',
          body: JSON.stringify({ nodeId }),
        });
        // 提问原文回填输入框——回退就是为了换个问法/换个方向
        els.input.value = text;
        autosize();
        updateSendState();
        // 重载会话视图
        const { session, surfaces } = await api(`/api/sessions/${state.sessionId}`);
        state.messages = session.messages || [];
        state.branches = session.branches || {};
        syncSessionSurfaces(surfaces);
        stopAllSurfacePolls();
        renderMessages();
        scrollToBottom(true);
        toast('已回退，重新编辑或直接发送');
      } catch (err) {
        toast(`回退失败：${err.message}`, true);
      }
    });
  } else {
    rewindBtn.hidden = true;
  }
  els.messages.append(msg);
  return msg;
}

/** 原地编辑：气泡本体变成编辑框，下游消息变暗提示「发送后将被新版本取代」。
    编辑态是纯 UI 状态（editSession），只在点发送的那一瞬才把 editing 注入发送管道——
    管道（分支、锚定、落库）与正常发送完全同一条路径，且编辑期间输入框仍可发新消息。 */
let editSession = null;   // { nodeId, parentId, files, text, msgEl }

function startEdit(nodeId) {
  const m = state.messages.find((x) => x.id === nodeId);
  if (!m) return;
  if (editSession) cancelEdit();   // 同时只编辑一条，先恢复上一条
  const msgEl = els.messages.querySelector(`.msg.user[data-id="${cssEscape(nodeId)}"]`);
  const bubble = msgEl?.querySelector('.bubble');
  if (!bubble) return;

  editSession = { nodeId, parentId: m.parentId || null, files: m.files || [], text: m.content, msgEl };
  msgEl.classList.add('editing');
  for (let n = msgEl.nextElementSibling; n; n = n.nextElementSibling) n.classList.add('dim-edit');

  bubble.innerHTML = `
    <textarea class="edit-input" rows="1"></textarea>
    <div class="edit-actions">
      <button class="edit-cancel" type="button">取消</button>
      <button class="edit-send" type="button">发送</button>
    </div>`;
  const ta = bubble.querySelector('.edit-input');
  ta.value = m.content;
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 300) + 'px'; };
  ta.addEventListener('input', grow);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !coarse) { e.preventDefault(); confirmEdit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
  });
  bubble.querySelector('.edit-cancel').addEventListener('click', cancelEdit);
  bubble.querySelector('.edit-send').addEventListener('click', confirmEdit);
  grow();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  msgEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function cancelEdit() {
  if (!editSession) return;
  const { msgEl, text } = editSession;
  editSession = null;
  const bubble = msgEl.querySelector('.bubble');
  if (bubble) bubble.textContent = text;   // 气泡内容本来就是纯文本，直接恢复
  msgEl.classList.remove('editing');
  els.messages.querySelectorAll('.dim-edit').forEach((x) => x.classList.remove('dim-edit'));
}

function confirmEdit() {
  if (!editSession || state.streaming) return;
  const ta = editSession.msgEl.querySelector('.edit-input');
  const text = (ta?.value || '').trim();
  if (!text) { toast('内容不能为空', true); return; }
  const { nodeId, parentId, files, text: orig } = editSession;
  if (text === orig) { cancelEdit(); return; }   // 没改动 = 取消，不制造重复分支
  // 确认的这一瞬才把编辑上下文注入发送管道；DOM 由管道里的 renderMessages 重画
  state.editing = { nodeId, parentId };
  // 旧实现编辑会丢附件：chips 就在气泡下方，确认时原样带上
  state.attachments = (files || []).filter((f) => f.fileId).map((f) => ({ ...f }));
  els.input.value = text;
  editSession = null;
  send();
}

/**
 * 创建助手消息容器，返回操作句柄
 */
function addAssistantMessage(text = '', reasoning = '', tools = [], model = '', nodeId = '', annotationList = null) {
  els.messages.querySelector('.welcome')?.remove();
  const msg = el('div', 'msg assistant');
  if (state.deepLocked) msg.classList.add('deep-linear');   // 线性线程: 隐藏重生成入口
  if (nodeId) msg.dataset.id = nodeId;
  msg.innerHTML = `
    <div class="msg-avatar" aria-hidden="true"><svg viewBox="0 0 28 28" width="19" height="19" fill="none">
      <path d="M4.5 17.5c0-5.2 4.2-9.4 9.4-9.4 3.9 0 7.3 2.4 8.7 5.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
      <path d="M4.5 17.5c2.6 0 3.7 1.7 5 3.1 1.4 1.4 3 2.6 5.7 2.6 3.1 0 5.1-1.6 6.3-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
      <circle cx="19.6" cy="11.4" r="1.3" fill="currentColor"/>
    </svg></div>
    <div class="msg-body">
      <div class="msg-role"><span>DeepSeek</span>${model === 'deepseek-v4-pro' ? '<span class="model-tag">V4 Pro</span>' : '<span class="model-tag">Flash</span>'}</div>
      <div class="process-box open" hidden>
        <button class="process-head" type="button">
          <span class="spinner"></span>
          <span class="p-title">思考中…</span>
          <span class="p-meta"></span>
          <svg class="caret" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg>
          <span class="p-more">收起</span>
        </button>
        <div class="process-body">
          <div class="reasoning" hidden>
            <button class="reasoning-head" type="button">
              <span class="r-title">思考过程</span>
              <svg class="caret" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg>
              <span class="r-more">收起</span>
            </button>
            <div class="reasoning-body"></div>
          </div>
          <div class="tool-stack"></div>
        </div>
      </div>
      <div class="prose"><p class="caret-blink"></p></div>
      <div class="sources-slot"></div>
      <div class="msg-actions">
        <button class="act-copy" type="button" title="复制回答" aria-label="复制回答">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>
          <span class="act-label">复制</span>
        </button>
        <button class="act-regen" type="button" title="重新生成（保留旧版本）" aria-label="重新生成">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-1.5 6.5"/><path d="M20 5v6h-6"/></svg>
          <span class="act-label">重新生成</span>
        </button>
      </div>
    </div>`;
  els.messages.append(msg);

  const prose = msg.querySelector('.prose');
  const processBox = msg.querySelector('.process-box');
  const processHead = processBox.querySelector('.process-head');
  const processTitle = processBox.querySelector('.p-title');
  const processMeta = processBox.querySelector('.p-meta');
  const processMore = processBox.querySelector('.p-more');
  const toolStack = processBox.querySelector('.tool-stack');
  const reasoningEl = processBox.querySelector('.reasoning');
  const reasoningHead = reasoningEl.querySelector('.reasoning-head');
  const reasoningBody = reasoningEl.querySelector('.reasoning-body');
  const reasoningMore = reasoningEl.querySelector('.r-more');
  const sourcesSlot = msg.querySelector('.sources-slot');
  const actions = msg.querySelector('.msg-actions');

  let raw = text;
  let think = reasoning;
  let anns = null;
  let renderTimer = null;
  let dirty = false;
  let toolCount = 0;

  processHead.addEventListener('click', () => {
    processBox.classList.toggle('open');
    processMore.textContent = processBox.classList.contains('open') ? '收起' : '展开';
  });
  reasoningHead.addEventListener('click', () => {
    reasoningEl.classList.toggle('open');
    reasoningMore.textContent = reasoningEl.classList.contains('open') ? '收起' : '展开';
  });

  const api = {
    node: msg,
    setContent(t) {
      raw = t;
      schedule();
    },
    setReasoning(t) {
      think = t;
      ensureReasoning();
      reasoningBody.textContent = think;
      reasoningBody.scrollTop = reasoningBody.scrollHeight;
    },
    addTool(tool) {
      toolCount += 1;
      processBox.hidden = false;
      updateProcessHeader(false);
      return addToolCard(toolStack, tool);
    },
    finish() {
      flush();
      prose.querySelector('.caret-blink')?.remove();
      finalizeProcess();
    },
    fail(msg2) {
      prose.querySelector('.caret-blink')?.remove();
      const box = el('div', 'err-box', msg2);
      // 手动重试：重新生成语义复用已有提问节点（幂等），普通发送则回填重发
      const retryBtn = el('button', 'err-retry', '重试');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => {
        box.remove();
        retrySend();
      });
      box.appendChild(retryBtn);
      msg.querySelector('.msg-body').insertBefore(box, actions);
    },
    /** 中止：保留已生成的内容，只在末尾标一句「已停止」 */
    notice(text2) {
      prose.querySelector('.caret-blink')?.remove();
      if (!msg.querySelector('.stop-note')) {
        msg.querySelector('.msg-body').insertBefore(el('div', 'stop-note', text2), actions);
      }
    },
    getContent: () => raw,
    setAnnotations(list) {
      anns = list;
      if (list && list.length) {
        dirty = true;
        if (!renderTimer) flush();
      }
    },
    tools: toolStack,
    actions,
  };

  function ensureReasoning() {
    processBox.hidden = false;
    if (reasoningEl.hidden) {
      reasoningEl.hidden = false;
      reasoningEl.classList.add('open');
      reasoningMore.textContent = '收起';
    }
    updateProcessHeader(false);
  }

  function updateProcessHeader(finished) {
    const hasThink = !!think;
    if (!finished) {
      if (toolCount > 0 && hasThink) processTitle.textContent = '正在思考与检索…';
      else if (toolCount > 0) processTitle.textContent = '正在执行操作…';
      else processTitle.textContent = '思考中…';
      processMeta.textContent = toolCount > 0 ? `${toolCount} 步` : '';
      return;
    }
    if (hasThink && toolCount > 0) {
      processTitle.textContent = '思考与执行过程';
      processMeta.textContent = `${toolCount} 步操作`;
    } else if (toolCount > 0) {
      processTitle.textContent = '执行过程';
      processMeta.textContent = `${toolCount} 步操作`;
    } else if (hasThink) {
      processTitle.textContent = '思考过程';
      processMeta.textContent = '';
    }
  }

  /** 流结束或历史消息落库后统一收尾：折叠总面板与内嵌思考、去 spinner、更新摘要。 */
  function finalizeProcess() {
    if (processBox.hidden || processBox.dataset.finished) return;
    processBox.dataset.finished = '1';
    processBox.querySelector('.process-head .spinner')?.remove();
    processBox.classList.remove('open');
    processMore.textContent = '展开';
    if (!reasoningEl.hidden) {
      reasoningEl.classList.remove('open');
      reasoningMore.textContent = '展开';
    }
    updateProcessHeader(true);
  }

  function schedule() {
    dirty = true;
    if (renderTimer) return;
    renderTimer = setTimeout(flush, 60);
  }

  function flush() {
    if (!dirty) return;
    dirty = false;
    clearTimeout(renderTimer);
    renderTimer = null;
    prose.innerHTML = renderMarkdown(raw) || '<p class="caret-blink"></p>';
    if (anns && anns.length) {
      const sources = applyAnnotations(prose, anns, raw, (idx) => openSourcesDrawer(sources, idx));
      renderSourcesTrigger(sourcesSlot, sources);
    }
    if (!state.streaming || api._done) prose.querySelector('.caret-blink')?.remove();
  }

  if (reasoning) {
    ensureReasoning();
    reasoningBody.textContent = reasoning;
  }
  if (tools?.length) {
    tools.forEach((t) => api.addTool(t));
  }
  if (reasoning || tools?.length) {
    finalizeProcess();
  }
  if (text) api.setContent(text);
  if (annotationList && annotationList.length) api.setAnnotations(annotationList);

  return api;
}

/* --- 工具卡片 --- */
const TOOL_ICONS = {
  search_web: `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6"/><path d="m19.5 19.5-4.2-4.2"/></svg>`,
  fetch_url: `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M10 13.5a3.6 3.6 0 0 0 5.1 0l2.2-2.2a3.6 3.6 0 0 0-5.1-5.1L11 7.4"/><path d="M14 10.5a3.6 3.6 0 0 0-5.1 0L6.7 12.7a3.6 3.6 0 0 0 5.1 5.1l1.2-1.2"/></svg>`,
};

/**
 * 引用角标：把官方 annotations 映射成正文里的上标数字 + 末尾来源列表。
 * 官方结构：{type:"url_citation", url_citation:{url,title,start_index,end_index}}
 * start_index / end_index 是「Unicode 码点」偏移。
 */
function normCite(a) {
  if (!a) return null;
  const c = a.url_citation || a;
  if (!c || !c.url) return null;
  return {
    url: String(c.url),
    title: c.title || '',
    start_index: typeof c.start_index === 'number' ? c.start_index : null,
    end_index: typeof c.end_index === 'number' ? c.end_index : null,
  };
}

function applyAnnotations(container, anns, raw, onOpenSource) {
  container.querySelectorAll('.cite, .cite-sources').forEach((n) => n.remove());

  const seen = new Map();
  const sources = [];
  for (const rawCite of anns || []) {
    const c = normCite(rawCite);
    if (!c) continue;
    if (!seen.has(c.url)) {
      seen.set(c.url, sources.length + 1);
      sources.push(c);
    }
  }
  if (!sources.length) return;

  // 偏移必须建立在「渲染后的全部文本」上，否则前面有代码块时会整体错位。
  // 但只有当渲染文本与原文一致时才敢插角标：Markdown 会吞掉标记符号
  //（`**`、`#`、`|` 等），长度对不上就只显示末尾来源列表。
  // 官方给的是「模型原始输出」的码点偏移，含换行、`**`、表格竖线这些
  // 渲染时被吃掉的字符，所以不能要求 DOM 文本与原文等长。
  // 做法：把 DOM 文本与原文做一次双指针对齐——沿途跳过原文里那些
  // 在 DOM 中不存在的字符（空白 / Markdown 标记），得到「DOM 位置 → 原文码点」的映射。
  const SKIP = new Set(['\n', '\r', ' ', '\t', '*', '`', '#', '>', '|', '_', '~', '-', '…']);
  const domChars = []; // [{node, offset}] 每个码点一项，装饰性节点除外
  {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = walker.nextNode())) {
      if (n.parentNode.closest?.('.code-head, button, .cite, .cite-sources, .caret-blink')) continue;
      const cps = Array.from(n.nodeValue);
      // 注意：offset 必须按「码点」记，取字符也要用同一个码点数组取，
      // 不能拿它当 UTF-16 下标——一个 emoji 占两个 UTF-16 单元，
      // 混用会让整段对齐失败，角标全部消失。
      for (let i = 0; i < cps.length; i += 1) domChars.push({ node: n, offset: i, ch: cps[i] });
    }
  }
  const srcCps = Array.from(String(raw || ''));

  // map[i] = 第 i 个 DOM 码点对应的原文码点下标（找不到则为 -1）
  const map = new Array(domChars.length).fill(-1);
  let ri = 0;
  let skipped = 0;
  for (let di = 0; di < domChars.length; di += 1) {
    const ch = domChars[di].ch;
    let guard = 0;
    while (ri < srcCps.length && srcCps[ri] !== ch && guard < 400) {
      if (SKIP.has(srcCps[ri])) skipped += 1;
      ri += 1;
      guard += 1;
    }
    if (ri >= srcCps.length) break;
    map[di] = ri;
    ri += 1;
  }
  // 对齐失败（没对上几个字）就放弃正文角标，只留来源列表。
  // 注意别拿「跳过了多少字符」当门槛：表格和代码块的标记本来就占大半原文，
  // 只要剩下的 DOM 字符能一路对齐，就是可信的。
  const matched = map.filter((v) => v >= 0).length;
  const canInline = matched > 0 && matched >= domChars.length * 0.85;

  if (canInline) {
    const valid = (anns || [])
      .map(normCite)
      .filter((c) => c && c.url && c.start_index !== null && c.end_index !== null)
      // 从后往前插，避免前面的插入影响后面的 DOM 结构
      .sort((a, b) => b.end_index - a.end_index);

    for (const c of valid) {
      // 角标要贴在「被引用片段的最后一个字符」后面，
      // 而不是下一个字符前面——否则跨段落时会被塞进下一段开头。
      let di = -1;
      for (let i = 0; i < map.length; i += 1) {
        if (map[i] >= 0 && map[i] < c.end_index) di = i;
        else if (map[i] >= c.end_index) break;
      }
      if (di < 0) continue;
      const at = domChars[di];
      if (at.node.parentNode.closest?.('pre, code, sup')) continue;

      const num = seen.get(c.url);
      const sup = el('sup', 'cite');
      sup.textContent = String(num);
      sup.title = c.title || c.url;
      sup.addEventListener('click', (e) => {
        e.stopPropagation();
        if (onOpenSource) onOpenSource(num);
      });
      const val = at.node.nodeValue;
      const cps = Array.from(val);
      const before = cps.slice(0, at.offset + 1).join(''); // 含被引用的最后一个字
      const after = cps.slice(at.offset + 1).join('');
      const parent = at.node.parentNode;
      at.node.nodeValue = before;
      parent.insertBefore(sup, at.node.nextSibling);
      if (after) parent.insertBefore(document.createTextNode(after), sup.nextSibling);
    }
  }

  return sources;
}

function renderSourcesTrigger(slot, sources) {
  slot.innerHTML = '';
  if (!sources || !sources.length) return;
  const btn = el('button', 'sources-trigger');
  btn.type = 'button';
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M10 13.5a3.6 3.6 0 0 0 5.1 0l2.2-2.2a3.6 3.6 0 0 0-5.1-5.1L11 7.4"/><path d="M14 10.5a3.6 3.6 0 0 0-5.1 0L6.7 12.7a3.6 3.6 0 0 0 5.1 5.1l1.2-1.2"/></svg><span>参考来源 · ${sources.length}</span><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg>`;
  btn.addEventListener('click', () => openSourcesDrawer(sources, null));
  slot.append(btn);
}

function openSourcesDrawer(sources, highlightNum) {
  if (!sources || !sources.length) return;
  els.sourcesCount.textContent = String(sources.length);
  els.sourcesBody.innerHTML = '';
  let hitCard = null;
  sources.forEach((c, idx) => {
    const num = idx + 1;
    const safe = safeUrl(c.url);
    const card = safe ? el('a', 'source-card') : el('div', 'source-card');
    if (safe) {
      card.href = safe;
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
    }
    if (highlightNum === num) {
      card.classList.add('hit');
      hitCard = card;
    }
    card.append(el('span', 'source-idx', String(num)));
    const main = el('div', 'source-main');
    main.append(el('span', 'source-title', c.title || c.url));
    main.append(el('span', 'source-url', c.url));
    card.append(main);
    els.sourcesBody.append(card);
  });
  els.sourcesScrim.classList.add('open');
  els.sourcesDrawer.classList.add('open');
  els.sourcesDrawer.setAttribute('aria-hidden', 'false');
  if (hitCard) {
    requestAnimationFrame(() => hitCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }
}

function closeSourcesDrawer() {
  els.sourcesScrim.classList.remove('open');
  els.sourcesDrawer.classList.remove('open');
  els.sourcesDrawer.setAttribute('aria-hidden', 'true');
}

function addToolCard(stack, tool = {}) {
  const card = el('div', 'tool-card');
  const head = el('button', 'tool-head');
  head.type = 'button';
  head.innerHTML = `
    <span class="tool-ico">${TOOL_ICONS[tool.tool] || ''}</span>
    <span class="tool-label"></span>
    <span class="tool-meta"><span class="spinner"></span></span>`;
  const body = el('div', 'tool-body');
  head.querySelector('.tool-label').textContent = tool.label || (tool.tool === 'fetch_url' ? '打开网页' : '搜索');
  head.addEventListener('click', () => card.classList.toggle('open'));
  card.append(head, body);
  stack.append(card);

  const handle = { card, head, body };
  // 历史重画时把已保存的结果直接补上，否则卡片会一直停在「转圈」
  if (tool.status && tool.status !== 'running') {
    fillToolResult(handle, {
      ok: tool.status === 'ok',
      ms: tool.ms || 0,
      items: tool.items,
      page: tool.page,
      error: tool.error,
    });
  }
  return handle;
}

function fillToolResult(handle, evt) {
  const { card, body, head } = handle;
  const meta = head.querySelector('.tool-meta');
  const spinner = meta.querySelector('.spinner');
  spinner?.remove();
  card.classList.add(evt.ok ? 'ok' : 'fail');
  meta.textContent = evt.ok ? (evt.ms > 0 ? `${(evt.ms / 1000).toFixed(1)}s` : '完成') : '失败';

  body.innerHTML = '';
  if (!evt.ok) {
    body.append(el('div', 'tool-err', evt.error || '调用失败'));
    return;
  }
  if (evt.items?.length) {
    for (const it of evt.items) {
      const a = el('a', 'tool-result');
      const safeIt = sanitizeUrl(it.url);
      if (safeIt) { a.href = safeIt; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      a.innerHTML = `<span class="r-title"></span><span class="r-url"></span><span class="r-snip"></span>`;
      a.querySelector('.r-title').textContent = it.title || it.url;
      a.querySelector('.r-url').textContent = it.url;
      a.querySelector('.r-snip').textContent = it.snippet || '';
      body.append(a);
    }
  }
  if (evt.page) {
    const pageHref = sanitizeUrl(evt.page.url) || '#';
    body.innerHTML = `<a class="tool-result" href="${escapeHtml(pageHref)}" target="_blank" rel="noopener noreferrer">
      <span class="r-title">${escapeHtml(evt.page.title || '网页正文')}</span>
      <span class="r-url">${escapeHtml(evt.page.url)}</span>
      <span class="r-snip">${evt.page.chars ? `已读取 ${evt.page.chars} 字符` : '已读取网页'}${evt.page.truncated ? '（已截断）' : ''}</span>
    </a>`;
  }
}

/* ============ 6.5 附件（官方 Files API） ============ */

const PURPOSE_MAP = [
  // 纯文本/表格/电子书：不计费，传 user_data
  { re: /\.(txt|md|markdown|csv|json|js|ts|py|java|c|cpp|go|rs|html|css|xml|yml|yaml|log)$/i, purpose: 'user_data' },
  { re: /\.(xlsx|xls|epub|mobi)$/i, purpose: 'user_data' },
  // 需要解析的文档
  { re: /\.(pdf|doc|docx|ppt|pptx)$/i, purpose: 'rich_layout_recognition' },
  // 图片
  { re: /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i, purpose: 'text_recognition' },
];

function purposeFor(name, type) {
  for (const { re, purpose } of PURPOSE_MAP) if (re.test(name)) return purpose;
  if (/^image\//.test(type || '')) return 'text_recognition';
  return 'text_recognition';
}

function fmtSize(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/** 上传一个文件：把原始字节发给后端，后端转发到官方 /files */
async function uploadFile(file) {
  const purpose = purposeFor(file.name, file.type);
  const res = await fetch('/api/files', {
    method: 'POST',
    headers: authHeaders({
      'X-Filename': encodeURIComponent(file.name),
      'X-Purpose': purpose,
      'Content-Type': 'application/octet-stream',
    }),
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function renderAttachments() {
  if (!els.attachStrip) return;
  els.attachStrip.innerHTML = '';
  if (!state.attachments.length) {
    els.attachStrip.hidden = true;
    return;
  }
  els.attachStrip.hidden = false;
  state.attachments.forEach((f, idx) => {
    const chip = el('div', `chip${f.uploading ? ' uploading' : ''}${f.error ? ' is-error' : ''}`);
    chip.append(el('span', 'c-name', f.name));
    chip.append(el('span', 'c-size', f.error ? '失败' : f.uploading ? '解析中…' : fmtSize(f.size)));
    const x = el('button', 'c-x');
    x.type = 'button';
    x.setAttribute('aria-label', '移除附件');
    x.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    x.addEventListener('click', () => {
      state.attachments.splice(idx, 1);
      renderAttachments();
      updateSendState();
    });
    chip.append(x);
    els.attachStrip.append(chip);
  });
}

const MAX_UPLOAD = 100 * 1024 * 1024;

async function addFiles(fileList) {
  for (const file of Array.from(fileList)) {
    if (!file) continue;
    if (file.size > MAX_UPLOAD) {
      toast(`「${file.name}」超过 100MB，官方接口收不了`, true);
      continue;
    }
    const item = { name: file.name, size: file.size, purpose: purposeFor(file.name, file.type), uploading: true };
    state.attachments.push(item);
    renderAttachments();
    try {
      const r = await uploadFile(file);
      item.fileId = r.fileId;
      item.purpose = r.purpose;
      item.uploading = false;
      // 图片额外存一份 data URL 用于 image_url 引用。
      // 必须先压缩：手机照片动辄 3~8MB，base64 后能到 10MB，
      // 而 /api/chat 的请求体上限是 2MB，不压就会「上传成功但一发送就 413」。
      if (/^image\//.test(file.type || '')) {
        let url = await shrinkImage(file);
        if (!url) url = await fileToDataUrl(file);
        if (url) {
          // 仍然过大就放弃内联，只靠已上传的 fileId（服务端会按文档解析）
          const bytes = Math.round((url.length * 3) / 4);
          if (bytes > 1.2 * 1024 * 1024) {
            item.imageTooBig = true;
            item.image = undefined;
          } else {
            item.image = url;
          }
        }
      }
    } catch (err) {
      item.uploading = false;
      item.error = err.message;
      toast(`「${file.name}」上传失败：${err.message}`, true);
    }
    renderAttachments();
    updateSendState();
  }
}

/** 图片等比压到 1600px 内并转 JPEG，避免 base64 撑爆请求体（服务端上限 2MB） */
function shrinkImage(file, maxSpan = 1600, quality = 0.86) {
  return new Promise((resolve) => {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type || '')) return resolve(null);
    if (typeof createImageBitmap !== 'function') return resolve(null);
    const timer = setTimeout(() => resolve(null), 4000);
    createImageBitmap(file)
      .then((bmp) => {
        const scale = Math.min(1, maxSpan / Math.max(bmp.width, bmp.height));
        const w = Math.max(1, Math.round(bmp.width * scale));
        const h = Math.max(1, Math.round(bmp.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
        bmp.close?.();
        const url = canvas.toDataURL('image/jpeg', quality);
        clearTimeout(timer);
        resolve(url);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(null);
      });
  });
}

function fileToDataUrl(file) {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => resolve(null);
    r.readAsDataURL(file);
  });
}

/* ============ 7. 发送 / 流式接收 ============ */

function updateSendState() {
  const has = els.input.value.trim().length > 0 || state.attachments.some((f) => f.fileId && !f.error);
  els.btnSend.disabled = state.streaming ? false : !has;
  els.btnSend.classList.toggle('stop', state.streaming);
  els.btnSend.title = state.streaming ? '停止生成' : '发送';
}

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 200)}px`;
}

function scrollToBottom(force = false) {
  const near = els.scroll.scrollHeight - els.scroll.scrollTop - els.scroll.clientHeight < 180;
  if (force || near) els.scroll.scrollTop = els.scroll.scrollHeight;
  syncJumpLatest();
}

/* ---- 提问锚定：发送后把提问固定在视口顶部，流式期间不追滚 ----
   追滚会跟着 SSE 输出不停改 scrollTop，整个页面持续重排，观感就是抖。
   改为：发送时一次性把提问滚到顶部，回答在下方生长，滚动位置完全不动。
   尾部补位（spacer）保证提问「够得着」顶部：随着回答变长补位缩小，
   总高度恒等于「提问置顶所需的最小高度」，不产生多余空白。 */
let streamAnchor = null;   // { top } 本次流式输出锚定的内容坐标

function anchorQuestion(msgEl) {
  if (!msgEl) return;
  // 先清掉上轮残留补位再测量——它还夹在消息中间，会污染 target
  els.messages.querySelector('.stream-spacer')?.remove();
  const sc = els.scroll;
  const target = Math.max(0,
    msgEl.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 12);
  streamAnchor = { top: target };
  updateAnchorSpacer();
  sc.scrollTop = target;
  syncJumpLatest();
}

function updateAnchorSpacer() {
  if (!streamAnchor) return;
  const sc = els.scroll;
  let sp = els.messages.querySelector('.stream-spacer');
  if (!sp) {
    sp = document.createElement('div');
    sp.className = 'stream-spacer';
    sp.style.pointerEvents = 'none';
  }
  // 必须在末尾：上一轮的残留补位可能夹在消息中间，appendChild 兼具移动语义
  els.messages.appendChild(sp);
  sp.style.height = '0px';
  const deficit = streamAnchor.top + sc.clientHeight - sc.scrollHeight;
  sp.style.height = `${Math.max(0, deficit)}px`;
  syncJumpLatest();
}

function clearStreamAnchor() {
  streamAnchor = null;
  els.messages.querySelector('.stream-spacer')?.remove();
}

/**
 * regenNodeId：只给「重新生成」用。传入一个提问节点 id 时，
 * 不新增提问，直接让模型对同一句提问再答一次，结果作为该提问的另一个回答版本。
 */
/* 重试上下文：每次发送启动时刷新。重试语义按路径分——
   重新生成：直接重放 regenNodeId（服务端复用提问节点，幂等）；
   普通发送：回填文本重发（边缘情况：服务端已收到但流断在路上，会产生重复提问节点，可手删） */
let lastSendCtx = null;
let autoRetryCount = 0;   // 每条发送链只允许一次自动重试；手动重试不限
function retrySend() {
  if (!lastSendCtx || state.streaming) return;
  const ctx = lastSendCtx;
  if (ctx.regenNodeId) { send(ctx.regenNodeId); autoRetryCount = 1; return; }
  els.input.value = ctx.text;
  autosize();
  send();
  autoRetryCount = 1;
}

async function send(regenNodeId = null, artifactResponse = null) {
  if (state.streaming) {
    stopStreaming();
    return;
  }
  const text = artifactResponse ? formatArtifactResponse(artifactResponse.fields) : regenNodeId
    ? (state.messages.find((m) => m.id === regenNodeId)?.content || '')
    : els.input.value.trim();
  const files = regenNodeId ? [] : state.attachments.filter((f) => f.fileId && !f.error);
  if (state.attachments.some((f) => f.uploading)) {
    toast('还有文件在上传，稍等一下', true);
    return;
  }
  if (!text && !files.length) return;

  const useDeep = state.deepLocked || state.deepMode;
  const wantsBrowserPreview = !artifactResponse && useDeep && state.config?.browserPreview
    && els.btnBrowserPreview.getAttribute('aria-pressed') === 'true';
  // 深度会话是线性的：编辑/重生成入口在 UI 层已隐藏,这里再拦一道
  if (useDeep && (state.editing || regenNodeId)) {
    toast('深度任务线程不支持编辑/重新生成——直接追问补充即可', true);
    return;
  }
  // 编辑旧提问：这条提问会被「新版本」取代显示，旧问答作为另一条分支留在树里
  const editing = regenNodeId ? null : state.editing;
  // 编辑第一句时 parentId 本来就是 null（挂在根上），
  // 所以「有没有 parentId 字段」必须单独判断，不能看值真假。
  const parentId = editing ? editing.parentId ?? null : null;
  const keepCount = editing ? state.messages.findIndex((m) => m.id === editing.nodeId) : state.messages.length;
  if (editing) {
    state.editing = null;
    els.hintText.textContent = '正在生成…';
    // 只保留到被编辑提问之前的消息，后面的先不显示
    state.messages = state.messages.slice(0, keepCount < 0 ? state.messages.length : keepCount);
    renderMessages();
  }

  if (!artifactResponse) els.input.value = '';
  els.btnBrowserPreview.setAttribute('aria-pressed', 'false');
  state.attachments = [];
  renderAttachments();
  autosize();
  updateSendState();

  let userMsg = null;
  let localUser = { id: null, role: 'user', content: text, files: files.length ? files : undefined };
  lastSendCtx = artifactResponse ? null : { text, regenNodeId: regenNodeId || null };
  autoRetryCount = 0;
  if (regenNodeId) {
    // 复用原来那条提问，只把它后面的回答收起来（视图层）
    const idx = state.messages.findIndex((m) => m.id === regenNodeId);
    if (idx >= 0) {
      localUser = state.messages[idx];
      state.messages = state.messages.slice(0, idx + 1);
      renderMessages();
    }
  } else {
    userMsg = addUserMessage(text, null, files);
    state.messages.push(localUser);
  }

  // 锚定目标：普通发送/编辑是刚追加的提问元素；重新生成是树上那条旧提问
  const anchorEl = regenNodeId
    ? els.messages.querySelector(`.msg.user[data-id="${cssEscape(regenNodeId)}"]`)
    : userMsg;

  const handle = addAssistantMessage('', '', [], state.model);
  const toolsSeen = [];

  let currentTool = null;
  let citeList = null;
  let wasAborted = false;
  let roundBreak = false;   // 本轮流式块已经遇到过工具调用，下一段正文要另起段落
  let content = '';
  let reasoning = '';
  let usage = null;

  if (useDeep && !state.deepLocked) {
    state.deepLocked = true;   // 服务端首轮即绑定 hermesId,乐观先锁;失败会被 openSession 纠正
    syncDeepUI();
  }
  state.streaming = true;
  updateSendState();
  els.hintText.textContent = wantsBrowserPreview ? '等待任务结束并返回浏览器截图…'
    : useDeep ? '深度任务执行中（可锁屏等待）…' : '正在生成…';
  anchorQuestion(anchorEl);

  const ctrl = new AbortController();
  state.abortCtrl = ctrl;
  // 这次请求属于哪条流、回答落库后是哪条节点，都记下来用于收尾校验。
  // 不能用 sessionId 判断：新会话第一句时它还是 null，服务端随后才回填。
  const ownerToken = ++state.streamToken;
  let endAssistantId = null;
  let browserPreviewImage; // undefined: no result; null: no screenshot was available
  let artifactHtml;
  let surfaceSnapshot = null;

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      signal: ctrl.signal,
      body: JSON.stringify({
        sessionId: state.sessionId,
        ...(artifactResponse ? { artifactResponse } : { message: text }),
        model: state.model,
        useSearch: state.useSearch,
        thinking: state.thinking,
        ...(useDeep ? { deep: true, scripts: state.scriptsMode } : {}),
        ...(wantsBrowserPreview ? { browserPreview: true } : {}),
        ...(editing ? { parentId } : {}),
        ...(regenNodeId ? { regenFrom: regenNodeId } : {}),
        ...(files.length
          ? { files: files.map((f) => ({ name: f.name, fileId: f.fileId, image: f.image || undefined })) }
          : {}),
      }),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    if (!res.body) throw new Error('浏览器不支持流式读取');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const rawEvent = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        for (const line of rawEvent.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let evt;
          try {
            evt = JSON.parse(payload);
          } catch {
            continue;
          }
          handleEvent(evt);
        }
      }
      updateAnchorSpacer();
    }

    function handleEvent(evt) {
      switch (evt.type) {
        case 'session':
          if (!state.sessionId) {
            state.sessionId = evt.sessionId;
            LS.set('sessionId', evt.sessionId);
          }
          break;
        case 'user':
          // 服务端已经把这句提问写进消息树，前端补上 id 当作分支锚点
          if (evt.id) {
            localUser.id = evt.id;
            localUser.parentId = evt.parentId || null;
            if (userMsg) userMsg.dataset.id = evt.id;
          }
          break;
        case 'reasoning':
          reasoning += evt.text;
          handle.setReasoning(reasoning);
          break;
        case 'content':
          // 工具调用之后模型会开启新一轮输出，补两个换行让 Markdown 分段
          if (roundBreak && !/\n\s*\n$/.test(content)) {
            content = content.replace(/\s+$/, '') + '\n\n';
            roundBreak = false;
          }
          content += evt.text;
          els.hintText.textContent = '正在生成…';
          // 深度轮的围栏（表单/工作台）先不显示：流结束后由 end 事件带回去掉围栏的正文
          const fence = useDeep ? ARTIFACT_FENCE.exec(content) || SURFACE_FENCE.exec(content) : null;
          handle.setContent(fence ? content.slice(0, fence.index) : content);
          break;
        case 'tool_start': {
          roundBreak = true;
          const label = evt.label || '联网';
          currentTool = handle.addTool({ tool: evt.tool, label });
          toolsSeen.push({ tool: evt.tool, label, status: 'running' });
          updateAnchorSpacer();
          break;
        }
        case 'tool_result': {
          if (currentTool) {
            fillToolResult(currentTool, evt);
            const last = toolsSeen[toolsSeen.length - 1];
            if (last) {
              last.status = evt.ok ? 'ok' : 'fail';
              if (evt.items && evt.items.length) last.items = evt.items.slice(0, 6);
              if (evt.page) last.page = evt.page;
              if (evt.error) last.error = evt.error;
              last.ms = evt.ms;
            }
            currentTool = null;
          }
          els.hintText.textContent = evt.ok ? '已获取资料，正在整理…' : '资料获取失败，继续回答…';
          break;
        }
        case 'annotations':
          if (evt.list?.length) {
            handle.setAnnotations(evt.list);
            citeList = evt.list;
          }
          break;
        case 'step_done':
          break;
        case 'notice':
          toast(evt.text);
          break;
        case 'browser_preview':
          browserPreviewImage = evt.image;
          break;
        case 'error':
          handle.fail(evt.message);
          els.hintText.textContent = '生成中断';
          break;
        case 'done':
          usage = evt.usage;
          break;
        case 'title':
          els.chatTitle.textContent = evt.title;
          loadSessions();
          break;
        case 'end':
          if (evt.assistantId) endAssistantId = evt.assistantId;
          if (typeof evt.content === 'string') content = evt.content;
          if (evt.artifactHtml) artifactHtml = evt.artifactHtml;
          if (evt.surface) surfaceSnapshot = evt.surface;
          handle.setContent(content);
          break;
        default:
          break;
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      wasAborted = true;
      if (useDeep) {
        // 深度任务的停止=观众离席: 服务端继续执行,转轮询追踪
        handle.notice('已停止观看——任务继续在服务器执行，完成后自动更新');
        if (state.sessionId) trackDeepRun(state.sessionId);
      } else {
        handle.notice('已停止生成');
      }
    } else {
      // 网络类错误且一个字都没收到：自动重试一次（移动网络/隧道抖动是常态）
      const retryable = err.name === 'TypeError' || /network|failed to fetch|load failed/i.test(err.message || '');
      if (retryable && !artifactResponse && !wantsBrowserPreview && !content.trim() && autoRetryCount < 1) {
        autoRetryCount += 1;
        handle.notice('网络中断，正在自动重试…');
        // 必须走定时器：finally 先收尾旧流，再启动重试——直接 await 调用会被 finally 踩掉新流状态
        setTimeout(() => retrySend(), 1500);
      }
      if (artifactResponse && !localUser.id) toast(`表单回复未确认送达：${err.message}`, true);
      handle.fail(err.message);
    }
  } finally {
    state.streaming = false;
    state.abortCtrl = null;
    handle.finish();
    updateSendState();
    applyAccurateCV();

    // 只有「这条流已经不是当前流」时才丢弃（切了会话/开了新会话会 +1 token）
    const staleSession = ownerToken !== state.streamToken;

    if (!staleSession && content.trim()) {
      const id = endAssistantId || null;
      state.messages.push({
        id,
        parentId: localUser.id || null,
        role: 'assistant',
        content,
        reasoning: reasoning || undefined,
        tools: toolsSeen.length ? toolsSeen : undefined,
        model: state.model,
        annotations: citeList || undefined,
        artifactHtml,
      });
      if (id) handle.node.dataset.id = id;
      if (artifactHtml && id) showArtifactForm(handle.node, id, artifactHtml);
      if (surfaceSnapshot && id) {
        // 这一轮开出了工作台：挂到刚流完的这条回答下面
        applySnapshot(surfaceSnapshot);
        const snapshot = state.surfaces.get(surfaceSnapshot.surfaceId);
        if (snapshot) mountSurface(handle.node, snapshot);
      }
    }
    if (usage) {
      const bits = [`输入 ${fmtNum(usage.prompt_tokens)}`, `输出 ${fmtNum(usage.completion_tokens)}`];
      if (usage.reasoning_tokens) bits.push(`思考 ${fmtNum(usage.reasoning_tokens)}`);
      els.usageText.textContent = `${bits.join(' · ')} tokens`;
    }
    els.hintText.textContent = '内容由 AI 生成，请注意核实';

    // 本地同步一条，避免刷新后丢失标题
    if (state.sessionId && content.trim()) {
      state.sessions = state.sessions.map((s) =>
        s.id === state.sessionId
          ? { ...s, updatedAt: Date.now(), title: s.title === '新对话' ? text.slice(0, 24) : s.title }
          : s
      );
      if (!state.sessions.some((s) => s.id === state.sessionId)) {
        state.sessions.unshift({
          id: state.sessionId,
          title: text.slice(0, 24),
          model: state.model,
          updatedAt: Date.now(),
        });
      }
      renderSessionList();
      els.chatTitle.textContent = state.sessions.find((s) => s.id === state.sessionId)?.title || '';
    }
    // 分支角标只有服务端知道完整信息：拉一次真实状态重画（长会话会有点开销，
    // 但只在回答结束后发生，且不打断阅读位置）。
    // ① 中止时服务端还在收尾（写节点、setLeaf），要等一会儿再拉，
    //    否则会拉到「有提问、没 leafId」的中间态，把界面刷成空对话；
    // ② 拉回来的消息数比本地少也不重画，宁可留着本地的完整内容。
    if (!staleSession && content.trim() && state.sessionId) {
      if (wantsBrowserPreview && browserPreviewImage !== undefined && endAssistantId) {
        // Keep one preview in this tab, not in chat history.
        state.browserPreview = { assistantId: endAssistantId, image: browserPreviewImage };
        showBrowserPreview(handle.node, browserPreviewImage);
      }
      if (wasAborted) await new Promise((r) => setTimeout(r, 700));
      const y = els.scroll.scrollTop;
      const before = state.messages.length;
      await refreshSession({ minCount: before });
      updateAnchorSpacer();
      els.scroll.scrollTop = y;
    } else if (!staleSession && artifactResponse && !localUser.id) {
      await refreshSession();
    }
    if (!matchMedia('(pointer: coarse)').matches) els.input.focus();
  }
}

/** 重新拉当前会话，保持滚动位置 */
async function refreshSession({ minCount = 0 } = {}) {
  const sessionId = state.sessionId;
  const owner = state.streamToken;
  if (!sessionId) return;
  try {
    const { session, surfaces } = await api(`/api/sessions/${sessionId}`);
    if (state.sessionId !== sessionId || state.streamToken !== owner) return;
    const msgs = session.messages || [];
    // 服务端还没写完时拉到的可能比本地少，这种情况直接放弃这次重画
    if (msgs.length < minCount) return;
    state.messages = msgs;
    state.branches = session.branches || {};
    syncSessionSurfaces(surfaces);
    renderMessages();
  } catch {
    /* 静默：拉不到就维持现状 */
  }
}

function stopStreaming() {
  state.abortCtrl?.abort();
}

/* ============ 8. 设置 ============ */

function fillSettingsForm() {
  if (!state.config) return;
  els.apiKeyInput.value = '';
  els.apiKeyInput.placeholder = state.config.hasKey
    ? `已保存 ${state.config.keyHint}（留空则不修改）`
    : 'sk-…';
  els.baseUrlInput.value = state.config.baseUrl || '';
  els.sysPromptInput.value = state.config.systemPrompt || '';
  els.searchCheck.checked = !!state.config.webSearch;
  els.readUrlCheck.checked = !!state.config.readUrl;
  els.thinkingCheck.checked = !!state.config.thinking;
  els.safetyCheck.checked = !!state.config.safety;
  els.titleCheck.checked = !!state.config.title;
  els.searchStatus.innerHTML =
    '联网搜索 / 阅读链接 / 文件解析都由 <code>api.deepseek.com</code> 服务端完成，' +
    '只支持 <code>deepseek-flash</code>；切到 <code>deepseek-v4-pro</code> 时自动停用。';
}

function openSettings() {
  fillSettingsForm();
  // 提示词框按内容自适应，避免内容被裁掉
  requestAnimationFrame(() => {
    const ta = els.sysPromptInput;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 340)}px`;
  });
  els.settingsModal.hidden = false;
  setTimeout(() => els.apiKeyInput.focus(), 60);
}

function closeSettings() {
  els.settingsModal.hidden = true;
}

async function saveSettings() {
  const patch = {
    baseUrl: els.baseUrlInput.value.trim() || undefined,
    webSearch: els.searchCheck.checked,
    readUrl: els.readUrlCheck.checked,
    thinking: els.thinkingCheck.checked,
    safety: els.safetyCheck.checked,
    title: els.titleCheck.checked,
    // 传空字符串表示清空系统提示词（不再用 || undefined 把空值吞掉）
    systemPrompt: els.sysPromptInput.value.trim(),
  };
  const key = els.apiKeyInput.value.trim();
  if (key) patch.apiKey = key;

  try {
    state.config = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
    state.useSearch = state.config.webSearch;
    state.thinking = state.config.thinking;
    syncSearchBtn();
    syncThinkBtn();
    els.keyDot.classList.toggle('ok', state.config.hasKey);
    els.keyDot.title = state.config.hasKey ? `已配置 ${state.config.keyHint}` : 'API Key 未配置';
    closeSettings();
    toast('设置已保存');
    if (!state.messages.length) renderWelcome();
  } catch (err) {
    toast(`保存失败：${err.message}`, true);
  }
}

function syncSearchBtn() {
  els.btnSearch.setAttribute('aria-pressed', String(!!state.useSearch));
  els.btnSearch.title = `联网搜索：${state.useSearch ? '开启' : '关闭'}`;
}

function syncThinkBtn() {
  els.btnThink.setAttribute('aria-pressed', String(!!state.thinking));
  els.btnThink.title = `深度思考：${state.thinking ? '开启' : '关闭'}`;
}

/* 深度模式 UI: 开关态 + 互斥控件的显隐。
   深度=agent 自主执行,思考/联网/附件这些快速模式的旋钮都不适用。 */
function syncDeepUI() {
  const on = state.deepLocked || state.deepMode;
  els.btnDeep?.setAttribute('aria-pressed', String(on));
  if (els.btnDeep) {
    els.btnDeep.classList.toggle('locked', state.deepLocked);
    els.btnDeep.title = state.deepLocked
      ? '这个会话已经是深度任务线程（线性执行，不可切回快速模式）'
      : '深度任务：交给 agent 在服务器端自主执行（写代码/跑命令/攒经验），分钟级，可锁屏等待';
  }
  for (const elx of [els.btnThink, els.btnSearch, els.btnAttach]) {
    if (elx) elx.hidden = on;
  }
  els.btnBrowserPreview.hidden = !on || !state.config?.browserPreview;
  if (els.btnScripts) {
    els.btnScripts.hidden = !on;
    els.btnScripts.setAttribute('aria-pressed', String(state.scriptsMode));
  }
  if (els.btnBrowserPreview.hidden) els.btnBrowserPreview.setAttribute('aria-pressed', 'false');
  if (els.input) {
    els.input.placeholder = on ? '描述一个复杂任务，agent 会自主执行到底…' : '给 DeepSeek 发消息…';
  }
}

/* 断连恢复: 轮询 deepRunning,跑完后重载会话拿到落库的完整结果。
   触发时机: ① 打开一个仍在执行的会话 ② 深度模式下手动停止(=停止观看而非停止任务) */
function trackDeepRun(sessionId) {
  untrackDeepRun();
  const t0 = Date.now();
  state.deepPoll = setInterval(async () => {
    // 切走/删了会话就停止追踪
    if (state.sessionId !== sessionId) {
      untrackDeepRun();
      return;
    }
    try {
      const { session, surfaces } = await api(`/api/sessions/${sessionId}`);
      if (!session.deepRunning) {
        untrackDeepRun();
        els.hintText.textContent = '内容由 AI 生成，请注意核实';
        // 执行完毕: 重载会话,落库的完整消息（含工具卡）替换本地残影
        if (state.sessionId === sessionId && !state.streaming) {
          state.messages = session.messages || [];
          state.branches = session.branches || {};
          syncSessionSurfaces(surfaces);
          renderMessages();
          scrollToBottom(true);
          loadSessions();
        }
        return;
      }
      // 进行中: hint 区报告进度
      const secs = Math.floor((Date.now() - (session.deepRunning.startedAt || t0)) / 1000);
      const tools = session.deepRunning.tools?.length || 0;
      const mm = String(Math.floor(secs / 60));
      const ss = String(secs % 60).padStart(2, '0');
      els.hintText.textContent = `深度任务执行中 ${mm}:${ss}${tools ? ` · 已用工具×${tools}` : ''}（可锁屏等待）`;
    } catch {
      /* 网络抖动时下一轮再试 */
    }
  }, 4000);
}

function untrackDeepRun() {
  if (state.deepPoll) {
    clearInterval(state.deepPoll);
    state.deepPoll = null;
  }
}

/* 移动端前台回归对账: Android 锁屏/doze 会挂起 WebView 网络,SSE 常死得无声无息
   (不触发 error 事件,streaming 卡死在 true)。深度流本来就只是"观察窗"——服务器才是
   真相、随时可弃——所以回到前台时直接对账: 还在跑就把僵尸流掐了换成轮询追踪
   (abort 路径自启动 trackDeepRun),已完工就以服务器落库内容重渲染。 */
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.sessionId) return;
  // 工作台动作：回到前台立刻对账一次（排队/执行中的动作不靠后台 timer）
  for (const surfaceId of [...state.surfacePolls.keys()]) pollSurface(surfaceId);
  if (!state.deepLocked) return;
  try {
    const { session, surfaces } = await api(`/api/sessions/${state.sessionId}`);
    if (session.deepRunning) {
      if (!state.deepPoll) {
        if (state.streaming) stopStreaming(); // 僵尸流→abort 路径自动转追踪;活流也可弃,无损失
        else trackDeepRun(state.sessionId);
      }
      return;
    }
    // 服务器已完工: streaming 卡死说明完工事件在锁屏期间错过了,以服务器真相重渲染
    untrackDeepRun();
    if (state.streaming) stopStreaming();
    state.messages = session.messages || [];
    state.branches = session.branches || {};
    syncSessionSurfaces(surfaces);
    renderMessages();
    scrollToBottom(true);
    els.hintText.textContent = '内容由 AI 生成，请注意核实';
    loadSessions();
  } catch { /* 网络还没恢复,下次进前台再对账 */ }
});

function syncJumpLatest() {
  const far = els.scroll.scrollHeight - els.scroll.scrollTop - els.scroll.clientHeight > 240;
  els.btnJumpLatest.hidden = !far || !!editSession;
}

/* ============ 9. 事件绑定 ============ */

function bindEvents() {
  /* 输入框 */
  syncDeepUI();
  els.input.addEventListener('input', () => {
    autosize();
    updateSendState();
  });
  const coarse = matchMedia('(pointer: coarse)').matches;
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarse) {
      e.preventDefault();
      if (!state.streaming) send();
    }
  });
  els.btnSend.addEventListener('click', () => {
    if (state.streaming) stopStreaming();
    else send();
  });

  /* 附件：按钮 / 选择文件 / 粘贴 */
  els.btnAttach?.addEventListener('click', () => els.filePicker?.click());
  els.filePicker?.addEventListener('change', async () => {
    if (els.filePicker.files?.length) await addFiles(els.filePicker.files);
    els.filePicker.value = '';
    updateSendState();
  });
  els.input.addEventListener('paste', async (e) => {
    const picked = [...(e.clipboardData?.items || [])]
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (!picked.length) return;
    e.preventDefault();
    await addFiles(picked);
    updateSendState();
  });
  els.composer?.addEventListener('dragover', (e) => {
    e.preventDefault();
    els.composer.classList.add('dragging');
  });
  els.composer?.addEventListener('dragleave', () => els.composer.classList.remove('dragging'));
  els.composer?.addEventListener('drop', async (e) => {
    e.preventDefault();
    els.composer.classList.remove('dragging');
    const dropped = e.dataTransfer?.files;
    if (dropped?.length) {
      await addFiles(dropped);
      updateSendState();
    }
  });

  /* 新建对话 */
  function newSession() {
    if (state.streaming) stopStreaming();
    untrackDeepRun();
    stopAllSurfacePolls();
    state.streamToken += 1;
    state.sessionId = null;
    state.messages = [];
    state.surfaces = new Map();
    state.surfaceFlashes.clear();
    state.deepLocked = false;
    state.browserPreview = null;
    els.btnBrowserPreview.setAttribute('aria-pressed', 'false');
    syncDeepUI();
    LS.set('sessionId', null);
    renderWelcome();
    renderSessionList();
    els.app.classList.remove('mobile-open');
    if (!matchMedia('(pointer: coarse)').matches) els.input.focus();
  }
  $('#btnNew').addEventListener('click', newSession);
  $('#btnNewTop')?.addEventListener('click', newSession);

  /* 模型切换 */
  els.modelSelect.addEventListener('change', async () => {
    state.model = els.modelSelect.value;
    LS.set('model', state.model);
    if (state.sessionId) {
      await api(`/api/sessions/${state.sessionId}`, {
        method: 'PATCH',
        body: JSON.stringify({ model: state.model }),
      }).catch(() => {});
      state.sessions = state.sessions.map((s) =>
        s.id === state.sessionId ? { ...s, model: state.model } : s
      );
    }
    toast(
      state.model === 'deepseek-v4-pro'
        ? '已切到 V4 Pro（不联网，深度推理）'
        : '已切到 Flash（支持联网与图片）'
    );
  });

  /* 联网开关 */
  els.btnSearch.addEventListener('click', () => {
    state.useSearch = !state.useSearch;
    syncSearchBtn();
    api('/api/config', { method: 'POST', body: JSON.stringify({ webSearch: state.useSearch }) }).catch(
      () => {}
    );
  });

  /* 深度思考开关：按轮生效，同时同步全局默认值 */
  els.btnThink.addEventListener('click', () => {
    state.thinking = !state.thinking;
    syncThinkBtn();
    api('/api/config', { method: 'POST', body: JSON.stringify({ thinking: state.thinking }) }).catch(
      () => {}
    );
  });
  els.btnDeep?.addEventListener('click', () => {
    if (state.deepLocked) {
      toast('这个会话已经是深度任务线程，线性执行到底');
      return;
    }
    state.deepMode = !state.deepMode;
    syncDeepUI();
    if (state.deepMode) toast('深度任务模式：agent 在服务器端自主执行，分钟级，可锁屏等待');
  });
  els.btnBrowserPreview.addEventListener('click', () => {
    const pressed = els.btnBrowserPreview.getAttribute('aria-pressed') === 'true';
    els.btnBrowserPreview.setAttribute('aria-pressed', String(!pressed));
  });
  els.btnScripts?.addEventListener('click', () => {
    state.scriptsMode = !state.scriptsMode;
    localStorage.setItem('ds.scripts', state.scriptsMode ? '1' : '0');
    els.btnScripts.setAttribute('aria-pressed', String(state.scriptsMode));
    toast(state.scriptsMode ? '交互应用已开启：可生成本地可操作的界面' : '交互应用已关闭：只用文字和简单面板回答');
  });

  /* 明暗切换 */
  $('#btnTheme').addEventListener('click', () => {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });
  // 跟随系统（用户未手动选过时）
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    if (LS.get('theme', null) === null) applyTheme(e.matches ? 'dark' : 'light');
  });

  /* 侧栏折叠 / 展开 */
  /** expanded: true 展开 / false 收起 / 不传则切换 */
  function toggleSidebar(expanded) {
    if (window.innerWidth <= 820) {
      els.app.classList.toggle('mobile-open', expanded === undefined ? undefined : expanded);
      return;
    }
    const collapsed = els.app.classList.contains('collapsed');
    const next = expanded === undefined ? !collapsed : !expanded;
    els.app.classList.toggle('collapsed', next);
    LS.set('collapsed', next);
  }

  $('#btnCollapse').addEventListener('click', () => toggleSidebar(false));
  $('#btnMenu').addEventListener('click', () => toggleSidebar());

  // 快捷键：Ctrl/Cmd + B 切换侧栏（和常见编辑器一致）
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      toggleSidebar();
    }
  });
  els.scrim.addEventListener('click', () => els.app.classList.remove('mobile-open'));

  // ===== 移动端交互层（移植自旧安卓前端） =====
  // 打字锁：键盘可见且焦点在主输入框时锁死滚动——否则下拉会把布局拖偏、输入框脱离键盘上沿。
  // 判定必须看键盘实际可见(vv 高度差)，WebView 里按返回收键盘后 DOM focus 仍在，单信 focus 不可靠。
  function updateTypingLock() {
    const vv = window.visualViewport;
    const kbOpen = vv ? (window.innerHeight - vv.height) > 100 : false;
    // 只锁主输入框：编辑态也是 textarea 聚焦，但编辑必须能滚动看上下文
    document.body.classList.toggle('typing', !!(kbOpen && document.activeElement === els.input));
  }
  document.addEventListener('focusin', updateTypingLock);
  document.addEventListener('focusout', () => setTimeout(updateTypingLock, 0));
  window.addEventListener('safearea', updateTypingLock);
  // 旋转/分屏改变宽度后立刻重测 cv 高度（不等下次渲染，估算失真期间滚动会跳）
  let cvResizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(cvResizeTimer);
    cvResizeTimer = setTimeout(() => { if (state.messages.length) applyAccurateCV(); }, 220);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      updateTypingLock();
      // 键盘弹收改变可视高度时，把编辑中的气泡重新送回可视区中部
      const ed = state.editing && document.querySelector('.msg.editing');
      if (ed) ed.scrollIntoView({ block: 'center' });
    });
    window.visualViewport.addEventListener('scroll', updateTypingLock);
  }

  // 边缘手势：中部右滑拉出侧栏；侧栏开着时任何位置左滑收起。
  // 起势让开左缘 40px（系统返回手势区）；落在可横向滚动元素上（代码块）不抢。
  let edgeSwipe = null;
  document.addEventListener('touchstart', (e) => {
    edgeSwipe = null;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (els.app.classList.contains('mobile-open')) {
      edgeSwipe = { x: t.clientX, id: t.identifier, close: true };
      return;
    }
    if (t.clientX <= 40 || t.clientX > window.innerWidth * 0.7) return;
    for (let p = e.target; p && p !== document.body; p = p.parentElement) {
      if (p.scrollWidth > p.clientWidth + 8 && p.scrollLeft > 4) return;
    }
    edgeSwipe = { x: t.clientX, id: t.identifier };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!edgeSwipe) return;
    for (const t of e.changedTouches) {
      if (t.identifier !== edgeSwipe.id) continue;
      const dx = t.clientX - edgeSwipe.x;
      if (edgeSwipe.close) {
        if (dx < -72) { els.app.classList.remove('mobile-open'); edgeSwipe = null; }
      } else if (dx > 72) {
        els.app.classList.add('mobile-open');
        edgeSwipe = null;
      }
    }
  }, { passive: true });
  document.addEventListener('touchend', () => { edgeSwipe = null; }, { passive: true });
  document.addEventListener('touchcancel', () => { edgeSwipe = null; }, { passive: true });

  // 视口跨过断点时清理移动端专属状态，避免残留遮罩
  let wasNarrow = window.innerWidth <= 820;
  window.addEventListener('resize', () => {
    const narrow = window.innerWidth <= 820;
    if (wasNarrow !== narrow) {
      els.app.classList.remove('mobile-open');
      els.app.classList.toggle('collapsed', LS.get('collapsed', false));
      wasNarrow = narrow;
    }
  });

  /* 设置 */
  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnCloseSettings').addEventListener('click', closeSettings);
  $('#btnSaveSettings').addEventListener('click', saveSettings);
  els.btnCloseSources.addEventListener('click', closeSourcesDrawer);
  els.sourcesScrim.addEventListener('click', closeSourcesDrawer);
  // 安卓壳返回键委派：能关 UI 就关 UI，没事可关才退出 app
  window.__handleBack = function () {
    if (!els.settingsModal.hidden) { closeSettings(); return true; }
    if (els.sourcesDrawer && els.sourcesDrawer.classList.contains('open')) { closeSourcesDrawer(); return true; }
    if (els.app.classList.contains('mobile-open')) { els.app.classList.remove('mobile-open'); return true; }
    if (editSession) { cancelEdit(); return true; }
    return false;
  };

  els.settingsModal.addEventListener('click', (e) => {
    if (e.target === els.settingsModal) closeSettings();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (els.sourcesDrawer.classList.contains('open')) {
        closeSourcesDrawer();
        return;
      }
      if (editSession) {
        cancelEdit();
        return;
      }
      if (!els.settingsModal.hidden) closeSettings();
      els.app.classList.remove('mobile-open');
    }
  });
  $('#btnToggleKey').addEventListener('click', () => {
    const isPw = els.apiKeyInput.type === 'password';
    els.apiKeyInput.type = isPw ? 'text' : 'password';
    $('#btnToggleKey').textContent = isPw ? '隐藏' : '显示';
  });
  $('#btnTestKey').addEventListener('click', async () => {
    const btn = $('#btnTestKey');
    const old = btn.textContent;
    btn.textContent = '测试中…';
    btn.disabled = true;
    try {
      // 若表单里填了新 key，先临时保存
      const key = els.apiKeyInput.value.trim();
      if (key) await api('/api/config', { method: 'POST', body: JSON.stringify({ apiKey: key }) });
      await api('/api/test-key', { method: 'POST' });
      btn.textContent = '连接正常 ✓';
      toast('API Key 可用');
    } catch (err) {
      btn.textContent = '测试失败';
      toast(err.message, true);
    } finally {
      setTimeout(() => {
        btn.textContent = old;
        btn.disabled = false;
      }, 1800);
    }
  });

  /* 消息操作（事件委托） */
  els.messages.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('.copy-code');
    if (copyBtn) {
      const code = copyBtn.closest('pre')?.querySelector('code')?.textContent || '';
      await copyText(code);
      copyBtn.textContent = '已复制';
      setTimeout(() => (copyBtn.textContent = '复制'), 1400);
      return;
    }
    const actCopy = e.target.closest('.act-copy');
    if (actCopy) {
      const msg = actCopy.closest('.msg');
      const text = msg.querySelector('.prose')?.innerText || '';
      await copyText(text);
      const label = actCopy.querySelector('.act-label');
      if (label) label.textContent = '已复制';
      actCopy.classList.add('done');
      setTimeout(() => {
        if (label) label.textContent = '复制';
        actCopy.classList.remove('done');
      }, 1400);
      return;
    }
    const actRegen = e.target.closest('.act-regen');
    if (actRegen) {
      const msg = actRegen.closest('.msg');
      const aid = msg?.dataset.id;
      if (!aid) { toast('这条回答还没保存，暂时不能重新生成', true); return; }
      if (state.streaming) { toast('正在生成，先停止再重试', true); return; }
      // 两条提问夹着一个回答：往上找最近一条提问
      const i = state.messages.findIndex((m) => m.id === aid);
      let qid = null;
      for (let k = i - 1; k >= 0; k--) {
        if (state.messages[k].role === 'user') { qid = state.messages[k].id; break; }
      }
      if (!qid) { toast('找不到这条回答对应的提问', true); return; }
      send(qid);
      return;
    }
    const actEdit = e.target.closest('.act-edit');
    if (actEdit) {
      const msg = actEdit.closest('.msg');
      const id = msg?.dataset.id;
      if (!id) {
        toast('这条提问还没保存，暂时不能编辑', true);
        return;
      }
      if (state.streaming) {
        toast('正在生成，先停止再编辑', true);
        return;
      }
      startEdit(id);
    }
  });

  /* 双击提问也能进编辑 */
  els.messages.addEventListener('dblclick', (e) => {
    const bubble = e.target.closest('.msg.user .bubble');
    const id = bubble?.closest('.msg')?.dataset.id;
    if (id && !state.streaming) startEdit(id);
  });

  /* 移动端输入时避免被键盘遮挡：只在原本就贴着底部时才贴底，
     否则会把锚定阅读中的用户拽走（与安卓端同一语义） */
  els.input.addEventListener('focus', () => {
    const near = els.scroll.scrollHeight - els.scroll.scrollTop - els.scroll.clientHeight < 120;
    if (near) setTimeout(() => scrollToBottom(true), 260);
  });

  /* 回到底部 */
  els.scroll.addEventListener('scroll', syncJumpLatest, { passive: true });
  els.btnJumpLatest.addEventListener('click', () => {
    els.scroll.scrollTo({ top: els.scroll.scrollHeight, behavior: 'smooth' });
  });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

/* ============ 启动 ============ */
init();

/* ---------------- 访问令牌输入层 ---------------- */
(function initAuthGate() {
  const gate = document.getElementById('authGate');
  if (!gate) return;
  const input = document.getElementById('authTokenInput');
  const btn = document.getElementById('authTokenBtn');
  const submit = () => {
    const t = (input.value || '').trim();
    if (!t) return;
    localStorage.setItem('ds.token', t);
    location.reload();
  };
  btn.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
  });
  // 已有 token 但 401 时多半是输错了——进层时清空重输
  if (authToken() && !gate.hidden) input.value = authToken();
})();
