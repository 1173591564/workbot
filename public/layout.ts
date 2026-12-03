/* 滚动、发送键、content-visibility 高度缓存。 */
import { state, els, ui } from './store.js';

const cvHeights = {};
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

export function updateSendState() {
  const has = els.input.value.trim().length > 0 || state.attachments.some((f) => f.fileId && !f.error);
  (els.btnSend as HTMLButtonElement).disabled = state.streaming ? false : !has;
  els.btnSend.classList.toggle('stop', state.streaming);
  els.btnSend.title = state.streaming ? '停止生成' : '发送';
}

export function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 200)}px`;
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

/* ---- 提问锚定：发送后把提问固定在视口顶部，流式期间不追滚 ----
   追滚会跟着 SSE 输出不停改 scrollTop，整个页面持续重排，观感就是抖。
   改为：发送时一次性把提问滚到顶部，回答在下方生长，滚动位置完全不动。
   尾部补位（spacer）保证提问「够得着」顶部：随着回答变长补位缩小，
   总高度恒等于「提问置顶所需的最小高度」，不产生多余空白。 */
export function anchorQuestion(msgEl) {
  if (!msgEl) return;
  // 先清掉上轮残留补位再测量——它还夹在消息中间，会污染 target
  els.messages.querySelector('.stream-spacer')?.remove();
  const sc = els.scroll;
  const target = Math.max(0,
    msgEl.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 12);
  ui.streamAnchor = { top: target };
  updateAnchorSpacer();
  sc.scrollTop = target;
  syncJumpLatest();
}

export function updateAnchorSpacer() {
  if (!ui.streamAnchor) return;
  const sc = els.scroll;
  let sp = els.messages.querySelector<HTMLElement>('.stream-spacer');
  if (!sp) {
    sp = document.createElement('div');
    sp.className = 'stream-spacer';
    sp.style.pointerEvents = 'none';
  }
  // 必须在末尾：上一轮的残留补位可能夹在消息中间，appendChild 兼具移动语义
  els.messages.appendChild(sp);
  sp.style.height = '0px';
  const deficit = ui.streamAnchor.top + sc.clientHeight - sc.scrollHeight;
  sp.style.height = `${Math.max(0, deficit)}px`;
  syncJumpLatest();
}

export function clearStreamAnchor() {
  ui.streamAnchor = null;
  els.messages.querySelector('.stream-spacer')?.remove();
}
