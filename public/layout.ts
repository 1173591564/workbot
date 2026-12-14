/* 滚动、发送键、content-visibility 高度缓存。 */
import { state, els, ui } from './store.js';

/**
 * 什么时候算「窄屏」（侧栏要变成浮层，而不是常驻一列）。
 *
 * 只看宽度是不够的：手机横过来是 844×390，宽度过了 820 的阈值，于是被当成桌面——
 * 侧栏常驻 252px 占掉三成宽度，正文只剩一小条，纵向还挤。
 * 所以补一条「屏幕很矮」的判断，CSS 里用的是同一个查询串（别各写各的，
 * 两边一旦不一致，就会出「JS 以为在展开、CSS 以为在浮层」的错位）。
 */
export const NARROW_QUERY = '(max-width: 820px), (max-height: 520px)';

export function isNarrowViewport(): boolean {
  return typeof matchMedia === 'function' ? matchMedia(NARROW_QUERY).matches : false;
}

const cvHeights: Record<string, number> = {};
let cvWidth = 0;
export function applyAccurateCV() {
  const w = els.messages.clientWidth;
  if (w !== cvWidth) {
    cvWidth = w;
    for (const k in cvHeights) delete cvHeights[k];
    els.messages.querySelectorAll<HTMLElement>('.msg.cv').forEach((n) => {
      n.classList.remove('cv');
      n.style.containIntrinsicSize = '';
    });
  }
  const nodes = els.messages.querySelectorAll<HTMLElement>('.msg[data-id]');
  for (const n of nodes) {
    const h = Math.round(n.getBoundingClientRect().height);
    const id = n.getAttribute('data-id') as string;
    if (h > 0) cvHeights[id] = h;
  }
  for (const n of nodes) {
    const h = cvHeights[n.getAttribute('data-id') as string];
    if (h > 0) {
      n.classList.add('cv');
      n.style.containIntrinsicSize = 'auto ' + h + 'px';
    }
  }
}

/** 给每条消息挂上「同一位置有几个版本」的切换器 */

export function updateSendState() {
  // 流式期间告诉读屏器「这块在变，先别念」——结束再放开，
  // 否则逐字插播会把整段回答念成噪音
  els.messages.setAttribute('aria-busy', state.streaming ? 'true' : 'false');
  const has = els.input.value.trim().length > 0
    || state.attachments.some((f) => (f.fileId || f.deepInline || f.image || f.textContent) && !f.error && !f.uploading);
  (els.btnSend as HTMLButtonElement).disabled = state.streaming ? false : !has;
  els.btnSend.classList.toggle('stop', state.streaming);
  els.btnSend.title = state.streaming ? '停止生成' : '发送';
}

export function autosize() {
  if (!els.input.value) {
    els.input.style.height = '';
    els.input.style.overflowY = 'hidden';
    return;
  }
  els.input.style.height = '0px';
  const maxH = 200;
  const sh = els.input.scrollHeight;
  const h = Math.max(32, Math.min(sh, maxH));
  els.input.style.height = `${h}px`;
  els.input.style.overflowY = sh > maxH ? 'auto' : 'hidden';
}

export function scrollToBottom(force = false) {
  const near = els.scroll.scrollHeight - els.scroll.scrollTop - els.scroll.clientHeight < 180;
  if (force || near) els.scroll.scrollTop = els.scroll.scrollHeight;
  syncJumpLatest();
}

export function syncJumpLatest() {
  const far = els.scroll.scrollHeight - els.scroll.scrollTop - els.scroll.clientHeight > 240;
  els.btnJumpLatest.hidden = !far || !!ui.editSession;
}

/**
 * 把正在编辑的消息气泡滚入「顶栏与软键盘之间」的真实可见区。
 * 只调整 .chat-scroll 的 scrollTop，绝不调用原生 scrollIntoView——
 * 原生 scrollIntoView 会顺带滚动 visualViewport，在移动端 WebView 里把顶栏顶出屏外。
 */
export function scrollEditingIntoView(msgEl: HTMLElement | null, smooth = false, reserveKeyboard = false) {
  if (!msgEl || !els.scroll) return;
  const sc = els.scroll;
  const scRect = sc.getBoundingClientRect();
  const safeBottom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-bottom')) || 0;
  const vvH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  let visibleBottom = Math.min(scRect.bottom, window.innerHeight - safeBottom, vvH);
  // 触屏端刚进入编辑、软键盘尚未完全弹出时，预留 46% 屏高作为键盘区，
  // 在 focus() 前先把编辑卡片一次性摆到上半屏安全区，彻底避免 Chromium 因焦点落在下半屏而平移 visualViewport.offsetTop。
  if (reserveKeyboard && safeBottom < 40 && typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches) {
    visibleBottom = Math.min(visibleBottom, Math.round(window.innerHeight * 0.54));
  }
  const availH = Math.max(120, visibleBottom - scRect.top);
  const msgRect = msgEl.getBoundingClientRect();
  const msgTopInScroll = msgRect.top - scRect.top + sc.scrollTop;
  let targetTop: number;
  if (msgRect.height + 24 <= availH) {
    // 整个编辑卡片（含「取消 / 保存并发送」）都能放进可见区：居中摆正
    targetTop = msgTopInScroll - Math.round((availH - msgRect.height) / 2);
  } else {
    // 卡片本身比剩余视口更高：优先贴近顶栏留出 12px 呼吸，同时用户可向下滑点按钮
    targetTop = msgTopInScroll - 12;
  }
  const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
  targetTop = Math.max(0, Math.min(maxScroll, targetTop));
  const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (smooth && typeof sc.scrollTo === 'function' && !reduceMotion) {
    sc.scrollTo({ top: targetTop, behavior: 'smooth' });
  } else {
    sc.scrollTop = targetTop;
  }
  syncJumpLatest();
}

/* ---- 提问锚定：发送后把提问固定在视口顶部，流式期间不追滚 ----
   追滚会跟着 SSE 输出不停改 scrollTop，整个页面持续重排，观感就是抖。
   改为：发送时一次性把提问滚到顶部，回答在下方生长，滚动位置完全不动。
   尾部补位（spacer）保证提问「够得着」顶部：随着回答变长补位缩小，
   总高度恒等于「提问置顶所需的最小高度」，不产生多余空白。 */
export function anchorQuestion(msgEl: HTMLElement | null) {
  if (!msgEl) return;
  // 先清掉上轮残留补位再测量——它还夹在消息中间，会污染 target
  els.messages.querySelector('.stream-spacer')?.remove();
  const sc = els.scroll;
  const target = Math.max(0,
    msgEl.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 12);
  ui.streamAnchor = { top: target };
  updateAnchorSpacer();
  const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (typeof sc.scrollTo === 'function' && !reduceMotion) {
    sc.scrollTo({ top: target, behavior: 'smooth' });
  } else {
    sc.scrollTop = target;
  }
  syncJumpLatest();
}

let lastSpacerHeight = 0;

export function updateAnchorSpacer() {
  if (!ui.streamAnchor) return;
  const sc = els.scroll;
  let sp = els.messages.querySelector<HTMLElement>('.stream-spacer');
  if (!sp) {
    sp = document.createElement('div');
    sp.className = 'stream-spacer';
    sp.style.pointerEvents = 'none';
    lastSpacerHeight = 0;
  }
  // 仅当补位不在末尾时才移动，避免无意义 DOM 变更
  if (sp.parentElement !== els.messages || els.messages.lastElementChild !== sp) {
    els.messages.appendChild(sp);
  }
  // 单次读布局后计算净高度，彻底消除「写 0px -> 读 scrollHeight -> 写新值」强制同步重排
  const contentHeight = sc.scrollHeight - lastSpacerHeight;
  const nextH = Math.max(0, Math.round(ui.streamAnchor.top + sc.clientHeight - contentHeight));
  if (nextH !== lastSpacerHeight) {
    lastSpacerHeight = nextH;
    sp.style.height = `${nextH}px`;
  }
  syncJumpLatest();
}

export function clearStreamAnchor() {
  ui.streamAnchor = null;
  lastSpacerHeight = 0;
  els.messages.querySelector('.stream-spacer')?.remove();
}
