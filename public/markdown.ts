/* Markdown 渲染：零依赖 tokenizer + Temml 公式。入口仍是 app.js。 */

/* ============ 1. Markdown 渲染 ============ */

const ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export const escapeHtml = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ESCAPE_MAP[c as keyof typeof ESCAPE_MAP]);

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

function highlight(code: string, lang = '') {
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
// blockquote 递归深度计数：病态嵌套输入（模型半可信输出）会让无上限递归栈溢出,
// 而已落库内容每次重开会话都重新渲染——那就是持久化前端 DoS
let quoteDepth = 0;
const hasTemml = typeof temml !== 'undefined' && temml && typeof temml.renderToString === 'function';
function mml(tex: string, display: unknown) {
  if (!hasTemml) return null;
  try { return temml.renderToString(tex, { displayMode: !!display }); }
  catch (e) { return null; }
}

/* --- 嵌入式 SVG 白名单安全净化 + 网页图片卡片辅助 --- */
const SVG_ALLOWED_TAGS = new Set([
  'svg', 'g', 'defs', 'title', 'desc',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath',
  'marker', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern',
  'filter', 'fedropshadow', 'fegaussianblur', 'feoffset', 'feblend', 'fecolormatrix', 'femerge', 'femergenode',
  'use',
]);

const SVG_ALLOWED_ATTRS = new Set([
  'viewbox', 'preserveaspectratio', 'xmlns', 'id', 'class',
  'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'dx', 'dy',
  'width', 'height', 'd', 'points', 'transform', 'opacity',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
  'font-family', 'font-size', 'font-weight', 'font-style', 'letter-spacing',
  'text-anchor', 'dominant-baseline', 'alignment-baseline', 'text-decoration',
  'marker-start', 'marker-mid', 'marker-end', 'markerwidth', 'markerheight',
  'refx', 'refy', 'orient', 'markerunits', 'clip-path', 'mask', 'filter',
  'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'gradienttransform',
  'patternunits', 'patterntransform', 'stddeviation', 'flood-color', 'flood-opacity',
  'in', 'in2', 'mode', 'result', 'type', 'values', 'href', 'xlink:href',
]);

const SVG_URL_REF_ATTRS = new Set(['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end']);

let svgScopeSeq = 0;

function rewriteLocalIds(raw: string, prefix: string): string {
  const ids = new Set<string>();
  raw.replace(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/gi, (_, a, b) => {
    const v = (a || b || '').trim();
    if (v && /^[\w-]+$/.test(v)) ids.add(v);
    return '';
  });
  if (!ids.size) return raw;
  let out = raw;
  for (const id of ids) {
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const scoped = `${prefix}_${id}`;
    out = out
      .replace(new RegExp(`(\\bid\\s*=\\s*)(["'])${esc}\\2`, 'gi'), `$1$2${scoped}$2`)
      .replace(new RegExp(`url\\(\\s*#${esc}\\s*\\)`, 'g'), `url(#${scoped})`)
      .replace(new RegExp(`((?:xlink:)?href\\s*=\\s*)(["'])#${esc}\\2`, 'gi'), `$1$2#${scoped}$2`);
  }
  return out;
}

/**
 * 严格白名单净化内联 SVG：
 * - 彻底剔除 <script>、<style>、<foreignObject>、<image>、on* 事件与任何外链 URL；
 * - 为局部 id 加唯一作用域前缀，防止同一页面多个 SVG 互相覆盖箭头/渐变定义；
 * - 归一化 viewBox 使其响应式自适应容器宽度。
 * 返回 { svg, title } 或 null（不安全/不可解析时降级回普通代码块）。
 */
export function sanitizeSvg(raw: string): { svg: string; title: string } | null {
  const src = String(raw || '').trim();
  if (!src || src.length > 60_000) return null;
  if (!/<svg\b/i.test(src) || !/<\/svg>\s*$/i.test(src)) return null;

  // 静态快速拦截危险构造（同时在 Node 无 DOM 环境下作为兜底防线）
  if (/<(?:script|foreignobject|iframe|object|embed|style|animate|set|handler)\b/i.test(src)) {
    // 浏览器环境走 DOMParser 逐节点剥离；无 DOM 环境直接拒收含危险标签的 SVG
    if (typeof DOMParser === 'undefined') return null;
  }

  const scopePrefix = `ksvg${(++svgScopeSeq).toString(36)}`;
  const scopedSrc = rewriteLocalIds(src, scopePrefix);

  if (typeof DOMParser !== 'undefined' && typeof document !== 'undefined') {
    let doc: Document;
    try {
      doc = new DOMParser().parseFromString(scopedSrc, 'image/svg+xml');
    } catch {
      return null;
    }
    if (doc.querySelector('parsererror')) return null;
    const root = doc.documentElement;
    if (!root || root.localName.toLowerCase() !== 'svg') return null;

    const SVG_NS = 'http://www.w3.org/2000/svg';
    let titleText = '';

    const cleanNode = (node: Node): Node | null => {
      if (node.nodeType === 3) return document.createTextNode(node.nodeValue || '');
      if (node.nodeType !== 1) return null;
      const el = node as Element;
      const tag = el.localName.toLowerCase();
      if (!SVG_ALLOWED_TAGS.has(tag)) return null;
      if (tag === 'title' && !titleText) {
        titleText = (el.textContent || '').trim().slice(0, 120);
      }

      const outEl = document.createElementNS(SVG_NS, el.localName);
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim();
        if (name.startsWith('on') || name === 'style') continue;
        if (!SVG_ALLOWED_ATTRS.has(name)) continue;
        if (/javascript:|vbscript:|data:/i.test(val)) continue;
        if (name === 'href' || name === 'xlink:href') {
          // 仅允许指向当前 SVG 内部 #id 的引用，严禁任何外部 URL
          if (!/^#[\w-]+$/.test(val)) continue;
          outEl.setAttribute('href', val);
          continue;
        }
        if (SVG_URL_REF_ATTRS.has(name) && /url\s*\(/i.test(val)) {
          if (!/^url\(\s*#[\w-]+\s*\)$/i.test(val)) continue;
        }
        outEl.setAttribute(attr.name, val);
      }
      for (const child of Array.from(el.childNodes)) {
        const cleaned = cleanNode(child);
        if (cleaned) outEl.appendChild(cleaned);
      }
      return outEl;
    };

    const safeRoot = cleanNode(root) as Element | null;
    if (!safeRoot) return null;

    // 归一化 viewBox，移除固定像素尺寸让 SVG 随卡片等比缩放
    const vb = safeRoot.getAttribute('viewBox');
    const wAttr = parseFloat(safeRoot.getAttribute('width') || '');
    const hAttr = parseFloat(safeRoot.getAttribute('height') || '');
    if (!vb && Number.isFinite(wAttr) && wAttr > 0 && Number.isFinite(hAttr) && hAttr > 0) {
      safeRoot.setAttribute('viewBox', `0 0 ${wAttr} ${hAttr}`);
    }
    safeRoot.removeAttribute('width');
    safeRoot.removeAttribute('height');
    safeRoot.setAttribute('xmlns', SVG_NS);
    safeRoot.setAttribute('role', 'img');
    if (titleText && !safeRoot.getAttribute('aria-label')) {
      safeRoot.setAttribute('aria-label', titleText);
    }

    const holder = document.createElement('div');
    holder.appendChild(safeRoot);
    return { svg: holder.innerHTML, title: titleText };
  }

  // Node 单测/SSR 环境兜底校验：拒绝任何危险属性与外链
  if (/\son[a-z]+\s*=/i.test(scopedSrc)) return null;
  if (/(?:javascript:|vbscript:|data:)/i.test(scopedSrc)) return null;
  if (/\b(?:xlink:)?href\s*=\s*(?:"(?!#)|'(?!#))/i.test(scopedSrc)) return null;
  if (/url\(\s*(?!#)/i.test(scopedSrc)) return null;
  const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(scopedSrc);
  return { svg: scopedSrc, title: titleMatch ? titleMatch[1].trim().slice(0, 120) : '' };
}

function hostLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function renderFigureCard(rawAlt: string, rawUrl: string, extraCaption = ''): string {
  const safe = sanitizeUrl(rawUrl);
  if (!safe) return escapeHtml(rawAlt || extraCaption);
  const decodedUrl = rawUrl.trim().replace(/&amp;/g, '&');
  const rawDesc = String(extraCaption || rawAlt || '').trim();
  let caption = rawDesc;
  let source = '';
  const srcMatch = /(?:^|\s*[|｜·—-]\s*|\s+)(?:来源|Source)\s*[:：]\s*(.+)$/i.exec(rawDesc);
  if (srcMatch) {
    source = srcMatch[1].trim();
    caption = rawDesc.slice(0, srcMatch.index).trim();
  }
  const host = hostLabel(decodedUrl);
  const sourceLabel = source || host;
  const capHtml = caption || sourceLabel
    ? `<figcaption class="md-figcaption">${caption ? `<span class="md-fig-text">${escapeHtml(caption)}</span>` : ''}${sourceLabel ? `<a class="md-fig-source" href="${safe}" target="_blank" rel="noopener noreferrer">来源：${escapeHtml(sourceLabel)}</a>` : ''}</figcaption>`
    : '';
  return `<figure class="md-figure" data-img-src="${safe}">` +
    `<div class="md-figure-frame">` +
      `<img class="md-figure-img" src="${safe}" alt="${escapeHtml(caption || rawAlt || '参考图示')}" loading="lazy" decoding="async" referrerpolicy="no-referrer">` +
      `<div class="md-figure-tools">` +
        `<button class="md-fig-btn md-fig-zoom" type="button" title="放大查看" aria-label="放大查看">` +
          `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>` +
        `</button>` +
        `<a class="md-fig-btn" href="${safe}" target="_blank" rel="noopener noreferrer" title="打开原图" aria-label="打开原图">` +
          `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 5h5v5M19 5l-9 9M11 7H6a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-5"/></svg>` +
        `</a>` +
      `</div>` +
    `</div>` +
    capHtml +
  `</figure>`;
}

function renderSvgCard(code: string, metaCaption: string, closed: boolean): string {
  const b64Payload = escapeHtml(code);
  if (!closed) {
    return `<figure class="svg-card is-streaming">` +
      `<div class="svg-card-loading"><span class="svg-dot"></span><span>正在绘制矢量图示…</span></div>` +
    `</figure>`;
  }
  const safe = sanitizeSvg(code);
  if (!safe) {
    return `<pre><div class="code-head"><span>svg</span>` +
      `<button class="copy-code" type="button">复制</button></div>` +
      `<code class="lang-svg">${highlight(code, 'svg')}</code></pre>`;
  }
  const caption = (metaCaption || safe.title || '').trim();
  const capHtml = caption ? `<figcaption class="md-figcaption"><span class="md-fig-text">${escapeHtml(caption)}</span></figcaption>` : '';
  return `<figure class="svg-card">` +
    `<div class="svg-card-stage">` +
      `<div class="svg-card-tools">` +
        `<button class="svg-act svg-toggle-src" type="button" title="查看 SVG 源码" aria-label="查看 SVG 源码">&lt;/&gt;</button>` +
        `<button class="svg-act svg-copy" type="button" title="复制 SVG" aria-label="复制 SVG">` +
          `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>` +
        `</button>` +
        `<button class="svg-act svg-download" type="button" title="下载 SVG" aria-label="下载 SVG">` +
          `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14"/></svg>` +
        `</button>` +
        `<button class="svg-act svg-zoom" type="button" title="放大查看" aria-label="放大查看">` +
          `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>` +
        `</button>` +
      `</div>` +
      `<div class="svg-canvas">${safe.svg}</div>` +
    `</div>` +
    `<pre class="svg-src-pre" hidden><div class="code-head"><span>svg</span><button class="copy-code" type="button">复制</button></div><code class="lang-svg">${highlight(code, 'svg')}</code></pre>` +
    `<template class="svg-raw-tpl">${b64Payload}</template>` +
    capHtml +
  `</figure>`;
}

/* --- 行内元素 --- */
function renderInline(text: unknown): string {
  const codes: string[] = [];
  // 先把行内代码挖出来，避免里面的 * 被当成强调
  let s = String(text).replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(`<code>${escapeHtml(c)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });

  // 数学公式也先挖出来占位，避免 * ^ _ 被当成强调
  const maths: { raw: string; tex: string; d: boolean }[] = [];
  const grabMath = (re: RegExp, d?: number) => {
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
  // URL 允许一层平衡括号——Wikipedia 的 ...(planet) 形式否则在第一个 ) 处被截断
  s = s.replace(/!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, alt, url) => {
    const safe = sanitizeUrl(url);
    return safe ? `<img class="md-inline-img" src="${safe}" alt="${alt}" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : alt;
  });
  // 链接 [text](url)
  s = s.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, label, url) => {
    const safe = sanitizeUrl(url);
    return safe
      ? `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : label;
  });
  // 裸链接（排除私有区引用哨兵 \uE000，避免紧跟 URL 后的角标标记被吸进 href）
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<）\uE000]+)/g, (_, pre, url) => {
    // 尾部剥离与 references.ts 统一：中英文收尾标点都不是 URL 的一部分；
    // 不平衡的右括号同理（平衡括号是 Wikipedia 形式的合法内容）
    let trimmed = url.replace(/[.,;:!?，。；：！？、]+$/, '');
    while (trimmed.endsWith(')') && trimmed.split(')').length - 1 > trimmed.split('(').length - 1) {
      trimmed = trimmed.slice(0, -1);
    }
    const tail = url.slice(trimmed.length);
    return `${pre}<a href="${sanitizeUrl(trimmed)}" target="_blank" rel="noopener noreferrer">${trimmed}</a>${tail}`;
  });

  // 到这里为止出现的 < 只可能是我们自己造的标签（用户输入已被 escapeHtml 掉）。
  // 强调类正则是对整串跑的文字替换，落在属性里就会把 URL/alt 咬出 <em>——
  // 先把标签整体替换成占位符，跑完再还原。
  // 占位符用 STX（\u0002）：SOH（\u0001）已被上面的公式占位符占用，
  // 混用会让公式在还原标签那一步被当成标签吞掉（西文公式直接消失）。
  const tags: string[] = [];
  s = s.replace(/<\/?(?:a|img)\b[^>]*>/g, (tag) => {
    tags.push(tag);
    return `\u0002${tags.length - 1}\u0002`;
  });

  s = s
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__([^_]+)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/&lt;br\s*\/?&gt;/gi, '<br>');

  s = s.replace(/\u0002(\d+)\u0002/g, (_, i) => tags[Number(i)] || '');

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

export function sanitizeUrl(url = '') {
  const u = String(url).trim().replace(/&amp;/g, '&');
  if (/^(https?:|mailto:|data:image\/)/i.test(u)) return escapeHtml(u).replace(/"/g, '%22');
  if (/^[./#]/.test(u)) return escapeHtml(u);
  return '';
}

/* --- 块级解析 --- */
export function renderMarkdown(src: unknown = ''): string {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;

  const isFence = (l: string) => /^\s*(```|~~~)(.*)$/.exec(l);
  const isBlank = (l: string) => !l.trim();

  while (i < lines.length) {
    const line = lines[i];

    /* 代码块（含嵌入式 SVG 矢量图） */
    const fence = isFence(line);
    if (fence) {
      const marker = fence[1];
      const infoStr = fence[2].trim();
      const lang = infoStr.split(/\s+/)[0] || '';
      const langLow = lang.toLowerCase();
      const buf = [];
      i += 1;
      let closed = false;
      while (i < lines.length) {
        if (new RegExp(`^\\s*${marker}\\s*$`).test(lines[i])) {
          closed = true;
          i += 1;
          break;
        }
        buf.push(lines[i]);
        i += 1;
      }
      const code = buf.join('\n');
      const isSvgBlock = langLow === 'svg' || ((langLow === 'xml' || langLow === 'html') && /^\s*<svg\b/i.test(code));
      if (isSvgBlock) {
        const titleM = /(?:title|caption)\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(infoStr);
        let metaCaption = titleM ? (titleM[1] || titleM[2] || '') : '';
        // 兼容紧跟在 svg 块后面的单行斜体图注（*图注内容*）
        if (!metaCaption && closed) {
          let k = i;
          while (k < lines.length && isBlank(lines[k])) k += 1;
          const capLine = k < lines.length ? /^\s*(?:\*([^*\n]{2,120})\*|_([^_\n]{2,120})_)\s*$/.exec(lines[k]) : null;
          if (capLine) {
            metaCaption = (capLine[1] || capLine[2] || '').trim();
            i = k + 1;
          }
        }
        html.push(renderSvgCard(code, metaCaption, closed));
        continue;
      }
      html.push(
        `<pre><div class="code-head"><span>${escapeHtml(lang || 'text')}</span>` +
          `<button class="copy-code" type="button">复制</button></div>` +
          `<code class="lang-${escapeHtml(lang || 'text')}">${highlight(code, lang)}</code></pre>`
      );
      continue;
    }

    /* 独立图片段落 → 升级为 Gemini 风格引用图卡（支持紧随其后的斜体图注） */
    const imgOnly = /^\s*!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)\s*$/.exec(line);
    if (imgOnly) {
      let extraCaption = '';
      let nextIdx = i + 1;
      while (nextIdx < lines.length && isBlank(lines[nextIdx])) nextIdx += 1;
      const capLine = nextIdx < lines.length ? /^\s*(?:\*([^*\n]{2,140})\*|_([^_\n]{2,140})_)\s*$/.exec(lines[nextIdx]) : null;
      if (capLine) {
        extraCaption = (capLine[1] || capLine[2] || '').trim();
        i = nextIdx + 1;
      } else {
        i += 1;
      }
      html.push(renderFigureCard(imgOnly[1], imgOnly[2], extraCaption));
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
      if (quoteDepth >= 20) {
        html.push(`<blockquote>${renderInline(buf.join(' ').replace(/^\s*>\s?/gm, ''))}</blockquote>`);
      } else {
        quoteDepth += 1;
        try {
          html.push(`<blockquote>${renderMarkdown(buf.join('\n'))}</blockquote>`);
        } finally {
          quoteDepth -= 1;
        }
      }
      continue;
    }

    /* 块级数学公式 $$...$$ 或 \[...\] */
    const mb = /^\s*(\$\$|\\\[)([\s\S]*)$/.exec(line);
    if (mb) {
      const close = mb[1] === '$$' ? '$$' : '\\]';
      let body = mb[2];
      let trailing = '';
      const ci = body.lastIndexOf(close);
      const afterInlineClose = ci > 0 ? body.slice(ci + close.length) : '';
      if (body.trim() && ci > 0 && afterInlineClose.replace(/\uE000[^\uE001]*\uE001/g, '').trim() === '') {
        trailing = afterInlineClose.trim();
        body = body.slice(0, ci);
        i += 1;
      } else {
        const mbuf = [body];
        i += 1;
        while (i < lines.length) {
          const mc = lines[i].indexOf(close);
          if (mc >= 0) {
            mbuf.push(lines[i].slice(0, mc));
            const rest = lines[i].slice(mc + close.length);
            if (rest.replace(/\uE000[^\uE001]*\uE001/g, '').trim() === '') trailing = rest.trim();
            i += 1;
            break;
          }
          mbuf.push(lines[i]);
          i += 1;
        }
        body = mbuf.join('\n');
      }
      const tex = body.trim();
      const m = mml(tex, true);
      html.push((m ? `<div class="math math-block">${m}</div>` : `<pre class="math-raw">${escapeHtml(tex)}</pre>`) + trailing);
      continue;
    }

    /* 表格 */
    if (/\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:-]*-[\s|:-]*$/.test(lines[i + 1]) && /-/.test(lines[i + 1])) {
      const parseRow = (l: string) =>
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
      !/^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i]) &&
      !/^\s*!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)\s*$/.test(lines[i])
    ) {
      buf.push(lines[i]);
      i += 1;
    }
    if (buf.length) html.push(`<p>${renderInline(buf.join('\n')).replace(/\n/g, '<br>')}</p>`);
    else i += 1;
  }

  return html.join('');
}

function buildList(items: { ordered?: boolean; indent: number; text: unknown }[]) {
  // 按缩进构建嵌套列表
  let out = '';
  const stack: { indent: number; tag: string }[] = [];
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

/* ============ 2. 位置化引用前置码点注入 ============ */

export interface CitationInput {
  type?: string;
  url?: string;
  title?: string;
  start_index?: number | null;
  end_index?: number | null;
  url_citation?: {
    url?: string;
    title?: string;
    start_index?: number | null;
    end_index?: number | null;
  };
}

export interface CitationSource {
  url: string;
  title: string;
}

interface Span { start: number; end: number }

function normCitation(a: CitationInput | null | undefined) {
  if (!a) return null;
  const c = a.url_citation || a;
  if (!c || !c.url) return null;
  const url = String(c.url);
  if (!/^https?:\/\//i.test(url)) return null;
  return {
    url,
    title: c.title ? String(c.title) : '',
    start_index: typeof c.start_index === 'number' ? c.start_index : null,
    end_index: typeof c.end_index === 'number' ? c.end_index : null,
  };
}

/** 建立 UTF-16 索引 → 码点索引映射表（供正文片段正则匹配换算回码点偏移） */
function utf16ToCodePointMap(str: string): number[] {
  const map = new Array<number>(str.length + 1);
  let cp = 0;
  for (let i = 0; i < str.length; ) {
    const code = str.codePointAt(i)!;
    const step = code > 0xffff ? 2 : 1;
    map[i] = cp;
    if (step === 2) map[i + 1] = cp;
    i += step;
    cp += 1;
  }
  map[str.length] = cp;
  return map;
}

function collectSpans(lineStr: string, baseCp: number, re: RegExp, target: Span[]) {
  const u2c = utf16ToCodePointMap(lineStr);
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(lineStr))) {
    target.push({ start: baseCp + u2c[m.index], end: baseCp + u2c[m.index + m[0].length] });
  }
}

/** 单遍扫描原始 Markdown 的保护区间（围栏代码 / 行内代码 / 公式 / 链接 URL / 图片 / 裸 URL），全部以码点下标计 */
function scanProtectedSpans(raw: string, cps: string[]) {
  const codeBlocks: Span[] = [];
  const blockMaths: Span[] = [];
  const inlineProtected: Span[] = [];

  // 按 \n 切行同时精确记录每行在 cps 里的起始码点位置
  const lineInfos: { text: string; startCp: number; endCp: number }[] = [];
  let lineStart = 0;
  for (let i = 0; i <= cps.length; i += 1) {
    if (i === cps.length || cps[i] === '\n') {
      const endNoCr = i > lineStart && cps[i - 1] === '\r' ? i - 1 : i;
      lineInfos.push({ text: cps.slice(lineStart, endNoCr).join(''), startCp: lineStart, endCp: endNoCr });
      lineStart = i + 1;
    }
  }

  let li = 0;
  while (li < lineInfos.length) {
    const cur = lineInfos[li];
    const fence = /^\s*(```|~~~)(.*)$/.exec(cur.text);
    if (fence) {
      const marker = fence[1];
      const closeRe = new RegExp(`^\\s*${marker}\\s*$`);
      const blockStart = cur.startCp;
      li += 1;
      while (li < lineInfos.length && !closeRe.test(lineInfos[li].text)) li += 1;
      const blockEnd = li < lineInfos.length ? lineInfos[li].endCp : cps.length;
      if (li < lineInfos.length) li += 1;
      codeBlocks.push({ start: blockStart, end: blockEnd });
      continue;
    }

    const mb = /^\s*(\$\$|\\\[)([\s\S]*)$/.exec(cur.text);
    if (mb) {
      const close = mb[1] === '$$' ? '$$' : '\\]';
      const body = mb[2];
      const ci = body.lastIndexOf(close);
      if (body.trim() && ci > 0 && body.slice(ci) === close) {
        blockMaths.push({ start: cur.startCp, end: cur.endCp });
        li += 1;
        continue;
      }
      const mStart = cur.startCp;
      li += 1;
      while (li < lineInfos.length && lineInfos[li].text.indexOf(close) < 0) li += 1;
      const mEnd = li < lineInfos.length ? lineInfos[li].endCp : cps.length;
      if (li < lineInfos.length) li += 1;
      blockMaths.push({ start: mStart, end: mEnd });
      continue;
    }

    // 非代码行：与 renderInline 同序识别行内代码、行内公式、图片、链接 ](url)、裸 URL
    const text = cur.text;
    const u2c = utf16ToCodePointMap(text);
    let masked = text.replace(/`([^`\n]+)`/g, (m, _c, off: number) => {
      inlineProtected.push({ start: cur.startCp + u2c[off], end: cur.startCp + u2c[off + m.length] });
      return ' '.repeat(m.length);
    });
    for (const re of [
      /\\\((?:[^\\]|\\(?!\)))+?\\\)/g,
      /\\\[(?:[^\]]|\](?!\\))+?\\\]/g,
      /\$\$[^$\n]+?\$\$/g,
      /\$([^\s$](?:[^$\n]*[^\s$])?)\$(?!\d)/g,
    ]) {
      masked = masked.replace(re, (m, ...rest) => {
        const off = rest[rest.length - 2] as number;
        inlineProtected.push({ start: cur.startCp + u2c[off], end: cur.startCp + u2c[off + m.length] });
        return ' '.repeat(m.length);
      });
    }
    // 图片 ![alt](url)（整体保护）
    masked = masked.replace(/!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, (m, _a, _u, off: number) => {
      inlineProtected.push({ start: cur.startCp + u2c[off], end: cur.startCp + u2c[off + m.length] });
      return ' '.repeat(m.length);
    });
    // 链接 [label](url)：仅保护 ](url) 部分，让落在 URL 里的偏移贴齐到 ) 之后
    masked = masked.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g, (m, label: string, _u, off: number) => {
      const bracketCloseOff = off + 1 + label.length;
      inlineProtected.push({ start: cur.startCp + u2c[bracketCloseOff], end: cur.startCp + u2c[off + m.length] });
      return ' '.repeat(m.length);
    });
    collectSpans(masked, cur.startCp, /https?:\/\/[^\s<）]+/g, inlineProtected);
    li += 1;
  }

  return { codeBlocks, blockMaths, inlineProtected };
}

/**
 * 带位置化角标渲染 Markdown：
 * 先按官方原始码点偏移 `end_index` 注入零冲突哨兵，再跑 `renderMarkdown`，
 * 最后把哨兵替换为按出现序正序排列的 `<sup class="cite">`（[1][2][3]）。
 * 彻底消除 renderMarkdown 丢失标记字符后 DOM 双指针对齐的漂移与弃权问题。
 */
export function renderMarkdownWithCitations(
  src: unknown = '',
  anns: CitationInput[] | null | undefined = null,
): { html: string; sources: CitationSource[] } {
  const raw = String(src ?? '');
  const seen = new Map<string, number>();
  const sources: CitationSource[] = [];
  const normed: { num: number; url: string; title: string; start: number; end: number }[] = [];

  for (const rawCite of anns || []) {
    const c = normCitation(rawCite);
    if (!c) continue;
    let num = seen.get(c.url);
    if (!num) {
      num = sources.length + 1;
      seen.set(c.url, num);
      sources.push({ url: c.url, title: c.title });
    }
    if (c.start_index !== null && c.end_index !== null) {
      normed.push({ num, url: c.url, title: c.title, start: c.start_index, end: c.end_index });
    }
  }
  if (!sources.length) return { html: renderMarkdown(raw), sources: [] };
  if (!normed.length) return { html: renderMarkdown(raw), sources };

  const cps = Array.from(raw);
  const { codeBlocks, blockMaths, inlineProtected } = scanProtectedSpans(raw, cps);
  const allProtected = [...blockMaths, ...inlineProtected];

  // 同偏移处可能有多个引用：按输入顺序分组保序（[1][2][3]）
  const grouped = new Map<number, { num: number; url: string; title: string }[]>();
  for (const item of normed) {
    let pos = Math.max(0, Math.min(cps.length, item.end));
    const floor = Math.max(0, Math.min(pos, item.start));

    // 落在围栏代码块内（排除块首前一字）直接跳过，避免污染代码区
    if (codeBlocks.some((b) => pos > b.start && pos <= b.end)) continue;

    // 落在公式 / 行内代码 / 链接 URL / 图片 / 裸 URL 内 → 贴齐到闭合符之后
    let moved = true;
    while (moved) {
      moved = false;
      for (const sp of allProtected) {
        if (pos > sp.start && pos < sp.end) {
          pos = sp.end;
          moved = true;
        }
      }
    }

    // 落在行尾换行/空白上 → 向左收进上一行句末，防止跨段掉到下一段开头
    if (pos > floor && (cps[pos - 1] === '\n' || cps[pos - 1] === '\r')) {
      while (pos > floor && (cps[pos - 1] === '\n' || cps[pos - 1] === '\r' || cps[pos - 1] === ' ' || cps[pos - 1] === '\t')) {
        pos -= 1;
      }
    }
    // 落在 Markdown 表格竖线 | 后 → 收进前一单元格内
    if (pos > floor && cps[pos - 1] === '|') {
      while (pos > floor && cps[pos - 1] === '|') pos -= 1;
      while (pos > floor && (cps[pos - 1] === ' ' || cps[pos - 1] === '\t')) pos -= 1;
    }
    // 避免把闭合 ** / __ / ~~ 从中间劈开
    if (pos > 0 && pos < cps.length && cps[pos - 1] === cps[pos] && (cps[pos] === '*' || cps[pos] === '_' || cps[pos] === '~')) {
      const ch = cps[pos];
      while (pos < cps.length && cps[pos] === ch) pos += 1;
    }

    if (codeBlocks.some((b) => pos > b.start && pos <= b.end)) continue;

    let bucket = grouped.get(pos);
    if (!bucket) {
      bucket = [];
      grouped.set(pos, bucket);
    }
    if (!bucket.some((x) => x.num === item.num)) {
      bucket.push({ num: item.num, url: item.url, title: item.title });
    }
  }

  if (!grouped.size) return { html: renderMarkdown(raw), sources };

  // 选择原文本绝对没出现过的私用区哨兵，模型输出无法伪造
  const OPEN = '\uE000';
  const CLOSE = '\uE001';
  let tag = 'C';
  while (raw.includes(`${OPEN}${tag}`)) tag += 'x';

  const entries = [...grouped.entries()].sort((a, b) => b[0] - a[0]);
  const outCps = cps.slice();
  const groupPayloads: { num: number; url: string; title: string }[][] = [];
  for (const [pos, list] of entries) {
    const gid = groupPayloads.length;
    groupPayloads.push(list);
    outCps.splice(pos, 0, `${OPEN}${tag}:${gid}${CLOSE}`);
  }

  let html = renderMarkdown(outCps.join(''));
  const tokenRe = new RegExp(`${OPEN}${tag}:(\\d+)${CLOSE}`, 'g');
  // 兜底：若边缘情况有哨兵落入 <pre>...</pre> 代码块，直接清理掉
  html = html.replace(/<pre\b[\s\S]*?<\/pre>/g, (blk) => blk.replace(tokenRe, ''));
  html = html.replace(tokenRe, (_, idStr: string) => {
    const list = groupPayloads[Number(idStr)] || [];
    return list
      .map(
        (it) =>
          `<sup class="cite" data-cite="${it.num}" tabindex="0" role="button" aria-label="打开参考来源 ${it.num}" title="${escapeHtml(it.title || it.url)}">${it.num}</sup>`
      )
      .join('');
  });
  return { html, sources };
}

