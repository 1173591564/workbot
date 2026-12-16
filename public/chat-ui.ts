/* 会话列表、欢迎页、消息树、引用、工具卡、表单。 */
import { errorMessage } from './errors.js';
import { extractRefs } from './references.js';
import { openPanel, refreshPanel } from './panel.js';
import { ARTIFACT_FENCE } from './artifact-contract.js';
import { clearArtifactValues, createArtifactFrame } from './artifact-form.js';
import { escapeHtml, renderMarkdown, renderMarkdownWithCitations, sanitizeUrl } from './markdown.js';
import { state, els, LS, $, el, fmtNum, hooks, ui, type Attachment } from './store.js';

/** 一条工具调用记录（SSE 的 tool_start/tool_result 合起来看） */
interface ToolCard { key?: string; tool?: string; label?: string; ok?: boolean; summary?: string; items?: { title?: string; url?: string }[] }
/** 官方 annotations 里的 url_citation；位置化引用靠 start/end_index */
interface UrlCitationLike {
  url?: string;
  title?: string;
  start_index?: number | null;
  end_index?: number | null;
  /** 官方 SSE 的注解是套一层的：{ type: 'url_citation', url_citation: {...} } */
  url_citation?: UrlCitationLike;
}
import { api, toast } from './http.js';
import { haptic } from './native.js';
import { confirmDialog } from './confirm-ui.js';
import { fmtTokens, formatMsgUsageText, renderContextMeter } from './usage-ui.js';
import { syncMemoryBtn } from './memory-ui.js';
import {
  surfaceFor,
  surfaceBusy,
  hasPendingSurface,
  clearSessionInFlight,
  syncSessionSurfaces,
  syncPendingBriefs,
  mountSurface,
  mountPendingBrief,
  stopAllSurfacePolls,
  startSurfacePoll,
} from './surfaces-client.js';
import {
  applyAccurateCV,
  updateSendState,
  autosize,
  scrollToBottom,
  syncJumpLatest,
  scrollEditingIntoView,
  clearStreamAnchor,
} from './layout.js';

export async function loadSessions(query = state.sessionQuery, { baseline = false } = {}) {
  try {
    const url = query ? `/api/sessions?q=${encodeURIComponent(query)}` : '/api/sessions';
    const { sessions } = await api(url);
    // 输入框在请求飞行途中又被改了 → 这份结果已经过期，丢掉
    if (query !== state.sessionQuery) return;
    state.sessions = sessions;
    renderSessionList();
    // 我们自己刚做完一轮动作：把当前状态当作「已看过」，否则下一拍会把
    // 自己的改动误报成「另一台设备更新了」
    if (baseline) hooks.sessionBaseline?.();
  } catch (err) {
    console.warn(err);
  }
}

/** 退出搜索态（新建对话、或从别处主动清） */
export function clearSessionSearch() {
  if (!state.sessionQuery && !els.sessionSearch?.value) return;
  state.sessionQuery = '';
  if (els.sessionSearch) els.sessionSearch.value = '';
  if (els.sessionSearchClear) els.sessionSearchClear.hidden = true;
}

/** 侧栏搜索：边打字边搜，250ms 防抖；只发当前输入对应的那一次请求 */
let searchTimer = 0;
export function bindSessionSearch() {
  const input = els.sessionSearch;
  if (!input) return;
  const onInput = () => {
    const q = input.value.trim();
    const changed = q !== state.sessionQuery;
    state.sessionQuery = q;
    els.sessionSearchClear.hidden = !q;
    if (!changed) return;
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout((): void => void loadSessions(q), 250);
  };
  input.addEventListener('input', onInput);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // 别让这次 Esc 冒泡到 app.ts 的全局处理：那边会顺手把手机端抽屉关上，
      // 结果「清一下搜索」变成了「退出搜索并把侧栏藏起来」
      e.stopPropagation();
      input.value = '';
      state.sessionQuery = '';
      els.sessionSearchClear.hidden = true;
      void loadSessions('');
      input.blur();
    }
    if (e.key === 'Enter') e.preventDefault();
  });
  els.sessionSearchClear.addEventListener('click', () => {
    input.value = '';
    state.sessionQuery = '';
    els.sessionSearchClear.hidden = true;
    void loadSessions('');
    input.focus();
  });
}

/* ============ 5. 会话列表 ============ */

const MATCH_BADGES: Record<string, string> = {
  hybrid: '混合',
  vector: '语义',
  memory: '记忆',
};

/** XSS 安全的关键词高亮节点构造（纯 textNode + <mark>，绝不拼接 raw HTML） */
function buildHighlightedSnippet(text: string, terms: string[] = []): HTMLElement {
  const span = el('span', 's-snippet');
  const cleanTerms = [...new Set(terms.map((t) => String(t || '').trim()).filter((t) => t.length >= 1))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 8);
  if (!cleanTerms.length) {
    span.textContent = text;
    return span;
  }
  const escaped = cleanTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(${escaped.join('|')})`, 'gi');
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? -1;
    if (idx < last) continue;
    if (idx > last) span.append(document.createTextNode(text.slice(last, idx)));
    const mark = el('mark', '', m[0]);
    span.append(mark);
    last = idx + m[0].length;
  }
  if (last < text.length) span.append(document.createTextNode(text.slice(last)));
  return span;
}

export function renderSessionList() {
  els.sessionList.innerHTML = '';
  if (!state.sessions.length) {
    els.sessionList.append(el('div', 'session-empty',
      state.sessionQuery
        ? `没有匹配「${state.sessionQuery}」的对话\n换个词试试，或点搜索框右侧 × 清除`
        : '还没有对话记录\n点上面「开启新对话」开始'));
    return;
  }
  // 搜索态按服务端 RRF 相关度排序（不再按「今天/更早」打散相关度顺序）
  const groups: Record<string, typeof state.sessions> = state.sessionQuery
    ? { [`相关对话 · ${state.sessions.length}`]: state.sessions }
    : { 今天: [], 昨天: [], '近 7 天': [], 更早: [] };
  if (!state.sessionQuery) {
    const now = new Date();
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startYesterday = startToday - 86400_000;
    const start7Days = startToday - 7 * 86400_000;
    for (const s of state.sessions) {
      const ts = new Date(s.updatedAt).getTime();
      if (ts >= startToday) groups['今天'].push(s);
      else if (ts >= startYesterday) groups['昨天'].push(s);
      else if (ts >= start7Days) groups['近 7 天'].push(s);
      else groups['更早'].push(s);
    }
  }
  for (const [label, list] of Object.entries(groups)) {
    if (!list.length) continue;
    els.sessionList.append(el('div', 'session-group-label', label));
    for (const s of list) {
      const item = el('div', `session-item${s.id === state.sessionId ? ' active' : ''}`);
      item.dataset.id = s.id;
      // 正文命中时标题下面再挂一行摘要，所以标题/摘要要包成一块竖排，
      // 不然它们会被 .session-item 的横排 flex 摆成同一行
      const main = el('div', 's-main');
      const titleRow = el('div', 's-title-row');
      titleRow.append(el('span', 's-title', s.title || '新对话'));
      if (state.sessionQuery) {
        if (s.reranked) {
          titleRow.append(el('span', 's-match-tag is-rerank', '精排'));
        } else if (s.matchType && MATCH_BADGES[s.matchType]) {
          titleRow.append(el('span', `s-match-tag is-${s.matchType}`, MATCH_BADGES[s.matchType]));
        }
        if (s.sourceDate) {
          titleRow.append(el('span', 's-match-date', String(s.sourceDate)));
        }
      }
      main.append(titleRow);
      if (s.snippet) {
        main.append(buildHighlightedSnippet(s.snippet, Array.isArray(s.matchedTerms) ? s.matchedTerms : [state.sessionQuery]));
      }
      item.append(main);
      if (s.model === 'deepseek-v4-pro') item.append(el('span', 's-badge', 'Pro'));
      if (s.hermesId) item.append(el('span', 's-badge deep', '深度'));
      const del = el('button', 's-del');
      del.title = '删除对话';
      del.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>`;
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        const ok = await confirmDialog({
          title: `删除「${s.title || '新对话'}」？`,
          message: '删除后该对话消息与工作台将无法恢复（Token 历史账单统计仍保留）。',
          confirmLabel: '删除',
          danger: true,
        });
        if (!ok) return;
        await api(`/api/sessions/${s.id}`, { method: 'DELETE' });
        state.sessions = state.sessions.filter((x) => x.id !== s.id);
        if (state.sessionId === s.id) {
          state.streamToken += 1;
          state.sessionId = null;
          state.messages = [];
          state.surfaces = new Map();
          state.contextBudget = null;
          state.sessionUsage = null;
          state.memoryCheckpoint = null;
          renderContextMeter(null);
          syncMemoryBtn();
          clearSessionInFlight();
          state.surfaceFlashes.clear();
          stopAllSurfacePolls();
          state.browserPreview = null;
          // 深度态必须一并重置——否则 deepLocked 泄漏到下一段对话,
          // 普通新聊天被强制执行分钟级深度任务（对比 newSession 全量清理）
          state.deepLocked = false;
          state.hermesGen = 0;
          hooks.untrackDeepRun();
          hooks.syncDeepUI();
          LS.set('sessionId', null);
          renderMessages();   // 统一清理入口——见 newSession 同款注释
        }
        renderSessionList();
        toast('已删除');
      });
      item.append(del);
      item.addEventListener('click', () => {
        openSession(s.id, { focusNodeId: s.hitNodeId || null });
        els.app.classList.remove('mobile-open');
      });
      els.sessionList.append(item);
    }
  }
}

export async function openSession(id: string, opts?: { focusNodeId?: string | null }) {
  clearStreamAnchor();
  if (state.streaming) hooks.stopStreaming();
  state.streamToken += 1;   // 让旧会话里在途的流作废
  const openToken = state.streamToken;
  try {
    const { session, surfaces, pendingBriefs, contextBudget, sessionUsage, memoryCheckpoint, recalls } = await api(`/api/sessions/${id}`);
    // 等待期间又开了别的会话——这份迟到的响应不得覆盖更新的状态
    if (openToken !== state.streamToken) return;
    hooks.untrackDeepRun();
    stopAllSurfacePolls();
    clearSessionInFlight();
    state.sessionId = session.id;
    state.messages = session.messages || [];
    state.branches = session.branches || {};
    state.contextBudget = contextBudget || null;
    state.sessionUsage = sessionUsage || null;
    state.memoryCheckpoint = memoryCheckpoint || null;
    state.recallByNode.clear();
    if (recalls && typeof recalls === 'object') {
      for (const [assistantId, recPayload] of Object.entries(recalls as Record<string, import('./store.js').NodeRecallPayload>)) {
        if (recPayload?.items?.length) state.recallByNode.set(assistantId, recPayload);
      }
    }
    renderContextMeter(state.contextBudget);
    syncMemoryBtn();
    syncSessionSurfaces(surfaces);
    syncPendingBriefs(pendingBriefs);
    state.model = session.model || state.model;
    state.deepLocked = !!session.hermesId;
    state.hermesGen = session.hermesGen || 0;
    state.browserPreview = null;
    els.btnBrowserPreview.setAttribute('aria-pressed', 'false');
    hooks.syncDeepUI();
    els.modelSelect.value = state.model;
    LS.set('sessionId', id);
    LS.set('model', state.model);
    els.chatTitle.textContent = session.title || '';
    renderMessages();
    renderSessionList();
    if (opts?.focusNodeId) {
      const hitEl = els.messages.querySelector<HTMLElement>(`.msg[data-id="${cssEscape(opts.focusNodeId)}"]`);
      if (hitEl) {
        requestAnimationFrame(() => {
          hitEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
          hitEl.classList.add('msg-search-hit');
          window.setTimeout(() => hitEl.classList.remove('msg-search-hit'), 2200);
        });
      } else {
        scrollToBottom(true);
      }
    } else {
      scrollToBottom(true);
    }
    // 刚切到这个会话：以服务端当前状态为基线，别把「切会话」当外部更新
    hooks.sessionBaseline();
    // 断连恢复: 这个会话的深度任务还在跑——开始追踪,跑完自动更新
    if (session.deepRunning) {
      const secs = Math.floor((Date.now() - session.deepRunning.startedAt) / 1000);
      els.hintText.textContent = `深度任务执行中（已运行 ${Math.floor(secs / 60)} 分 ${secs % 60} 秒）…`;
      hooks.trackDeepRun(session.id);
    }
    // 工作台动作同理: 还有排队/执行中/待核实的动作就接着轮询
    for (const snapshot of state.surfaces.values()) {
      if (surfaceBusy(snapshot) || hasPendingSurface(snapshot.surfaceId)) startSurfacePoll(snapshot.surfaceId);
    }
  } catch (err) {
    toast(`打开会话失败：${errorMessage(err)}`, true);
  }
}

/* ============ 6. 消息渲染 ============ */

export function renderWelcome() {
  // 注意：这里不能顺手清 state.sessionId——编辑/重生成第一条提问时发送管道会
  // 把消息截空再重画，空列表会走到这里，一旦清掉 sessionId 编辑就会退化成新建会话
  //（正经的「新对话/删会话」路径自己会先清掉再调这里）。
  els.chatTitle.textContent = '';
  els.usageText.textContent = '';
  els.messages.innerHTML = '';

  const isTask = !!(state.deepLocked || state.deepMode);
  const wrap = el('div', 'welcome');
  wrap.dataset.mode = isTask ? 'task' : 'chat';
  wrap.innerHTML = isTask
    ? `
    <div class="welcome-mark"><img src="/icon-192.png" alt="Kova" width="48" height="48"></div>
    <h1>需要我为你完成什么任务？</h1>
    <p class="welcome-sub">调研对比、写代码跑验证、操作浏览器或构建交互工作台，后台自主执行到底。</p>
    <div class="suggests"></div>`
    : `
    <div class="welcome-mark"><img src="/icon-192.png" alt="Kova" width="48" height="48"></div>
    <h1>今天想聊点什么？</h1>
    <p class="welcome-sub">问问题、查资料、读文档，或让它帮你写代码。${state.config?.webSearch ? '需要最新消息时会自动联网。' : ''}</p>
    <div class="suggests"></div>`;

  const suggests = isTask
    ? [
        ['research', '深度调研对比', '帮我调研并对比目前主流的 3 款开源向量数据库（性能、部署复杂度、内存占用），整理成可筛选对比看板', '多源查证，沉淀结构化结论'],
        ['script', '写脚本跑验证', '帮我写一个 Python 蒙特卡洛模拟脚本并实际运行验证结果，给出误差分析', '真机执行代码并核验输出'],
        ['board', '搭一个交互看板', '帮我设计一个 5 天云南自由行预算与行程交互看板，支持按人数与酒店档次实时试算', '自动生成可操作交互工作台'],
        ['plan', '拆解复杂方案', '帮我把一个个人知识库升级方案拆解成可执行里程碑、风险清单与验收标准', '分步推进，支持后台长时执行'],
      ]
    : [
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
    research: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4M11 8v6M8 11h6"/>',
    script: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="m8 10 3 2.5L8 15M13 15h3"/>',
    board: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M9.5 9.5V20"/>',
    plan: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
  };
  const box = wrap.querySelector('.suggests');
  for (const [icon, title, text, desc] of suggests) {
    const b = el('button', 'suggest');
    b.innerHTML = `<span class="s-ico"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${icons[icon as keyof typeof icons]}</svg></span><span class="s-main"><b>${escapeHtml(title)}</b><span>${escapeHtml(desc)}</span></span><span class="s-go" aria-hidden="true">↗</span>`;
    b.addEventListener('click', () => {
      els.input.value = text;
      autosize();
      updateSendState();
      els.input.focus();
      els.input.setSelectionRange(els.input.value.length, els.input.value.length);
    });
    box.append(b);
  }

  els.messages.append(wrap);
}

export function renderMessages() {
  ui.editSession = null;   // 任何重画都会销毁编辑 UI，状态同步置空（切会话/新会话天然取消编辑）
  document.body.classList.remove('is-editing');
  // 工作台视图跟着 DOM 一起销毁；草稿在草稿库里，重画后原样灌回
  for (const view of state.surfaceViews.values()) view.destroy();
  state.surfaceViews.clear();
  els.messages.innerHTML = '';
  if (!state.messages.length) {
    renderWelcome();
    refreshPanel();   // 空会话不得残留旧会话的引用页/工作台标签
    return;
  }
  const wmId = state.memoryCheckpoint?.watermarkNodeId || null;
  for (const m of state.messages) {
    if (m.role === 'user') addUserMessage(m.content, m.id, m.files);
    else if (m.role === 'assistant') {
      // finish() 触发同步冲刷：setContent 走的是为流式输出设计的 60ms 节流渲染，
      // 历史消息若不冲刷，openSession 的 scrollToBottom 会在空壳状态下量出错误高度
      const a = addAssistantMessage(m.content, m.reasoning, m.tools, m.model, m.id, m.annotations || null, m.usage || null);
      a.finish();
      // 统一引用入口：annotations(快速)与正文内联链接(深度)都归并成「参考来源 · N」。
      // 带 annotations 的消息在 flush 里已经挂过一次——这里是幂等重挂,不深究谁先谁后
      const refs = extractRefs(m);
      if (refs.length) renderSourcesTrigger(a.node.querySelector('.sources-slot'), refs, m.id);
      const preview = state.browserPreview;
      if (preview && m.id === preview.assistantId) showBrowserPreview(a.node, preview.image);
      if (m.artifactHtml && m === state.messages.at(-1)) showArtifactForm(a.node, m.id, m.artifactHtml);
      // 工作台挂在「生成它的那条回答」下面；若 GUI 编译曾失败则挂持久化重试卡
      const snapshot = surfaceFor(m.id);
      if (snapshot) mountSurface(a.node, snapshot);
      else if (m.id && state.pendingBriefs.has(m.id)) mountPendingBrief(a.node, state.pendingBriefs.get(m.id)!);
      if (m.id && state.recallByNode.has(m.id)) a.setRecall(state.recallByNode.get(m.id)!);
    }
    if (wmId && m.id === wmId) {
      const cp = state.memoryCheckpoint!;
      const saved = Math.max(0, (cp.beforeTokens || 0) - (cp.afterTokens || 0));
      const div = el('div', 'compact-divider');
      const lbl = el('span', 'compact-divider-text',
        `以上 ${cp.compactedCount || '较早'} 条已压缩至工作记忆${saved > 0 ? `（省 ~${fmtTokens(saved)} tokens）` : ''}`);
      const btn = el('button', 'compact-divider-btn', '查看记忆');
      btn.type = 'button';
      btn.addEventListener('click', () => openPanel('memory'));
      div.append(lbl, btn);
      els.messages.append(div);
    }
  }
  paintBranches();
  applyAccurateCV();
  refreshPanel();
}

export function showArtifactForm(msg: HTMLElement, assistantId: string, html: string) {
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
      clearArtifactValues(assistantId);   // 已经发出去了，别在下次重画时把旧值灌回来
      hooks.send(null, { assistantId, fields });
    };
    const actions = el('div', 'artifact-actions');
    actions.append(back, confirm);
    review.replaceChildren(el('strong', '', '请核对将发往当前对话的内容'), values, actions);
    frame.inert = true;
    review.hidden = false;
    review.scrollIntoView({ block: 'nearest' });
    confirm.focus({ preventScroll: true });
  }, { key: assistantId });
  card.append(el('strong', '', '交互表单'),
    el('p', 'artifact-note', '由 Hermes 生成。不要在这里填写密码、验证码或令牌；确认后，回复会进入聊天历史。'));
  if (frame) card.append(frame, status, review);
  else card.append(el('p', 'artifact-note', '表单没有可用字段，请在聊天中回复。'));
  msg.querySelector('.prose').after(card);
}

export function showBrowserPreview(msg: HTMLElement, image: string | null) {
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


export function cssEscape(v: string) {
  return String(v).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
}

export function paintBranches() {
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
    sw.querySelector<HTMLButtonElement>('.b-prev').disabled = info.index <= 1;
    sw.querySelector<HTMLButtonElement>('.b-next').disabled = info.index >= info.count;
    sw.addEventListener('click', (e) => {
      const dir = (e.target as Element).closest('.b-prev') ? 'prev' : (e.target as Element).closest('.b-next') ? 'next' : null;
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
export async function switchBranch(nodeId: string, dir: 'prev' | 'next') {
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
    toast(`切换版本失败：${errorMessage(err)}`, true);
  }
}

export function addUserMessage(text: string, nodeId: string | null, files: Attachment[] | null) {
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
      const isImg = f.isImage === true || /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(f.name || '');
      if (isImg) {
        if (f.image || f.deepInline || (f.fileId && f.purpose === 'user_data')) {
          chip.append(el('span', 'c-size', '图片'));
        } else {
          chip.append(el('span', 'c-size', '仅当轮可见'));
          chip.title = '旧版本上传的图片仅在当轮可见，如需继续追问请重新附图';
        }
      } else if (f.deepInline) {
        chip.append(el('span', 'c-size', '已附文本'));
      } else if (f.fileId) {
        chip.append(el('span', 'c-size', '已解析'));
      } else if (f.imageDropped) {
        chip.append(el('span', 'c-size', '已省略'));
      }
      box.append(chip);
    }
  } else {
    msg.querySelector('.msg-files')?.remove();
  }
  // 深度会话专属: 回退按钮(线性线程的"后悔药")
  const rewindBtn = msg.querySelector<HTMLElement>('.act-rewind');
  if (state.deepLocked && nodeId) {
    rewindBtn.hidden = false;
    rewindBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const ok = await confirmDialog({
        title: '回退到这条提问？',
        message: '这条提问及之后的内容将被删掉，原文会回填输入框；原深度线程封存，新线程会自动继承此前的上下文与工作记忆。',
        confirmLabel: '确认回退',
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/api/sessions/${state.sessionId}/rewind`, {
          method: 'POST',
          body: JSON.stringify({ nodeId, hermesGen: state.hermesGen }),
        });
        // 提问原文回填输入框——回退就是为了换个问法/换个方向
        els.input.value = text;
        autosize();
        updateSendState();
        // 重载会话视图
        const { session, surfaces, memoryCheckpoint, contextBudget } = await api(`/api/sessions/${state.sessionId}`);
        state.messages = session.messages || [];
        state.branches = session.branches || {};
        state.hermesGen = session.hermesGen || 0;
        state.memoryCheckpoint = memoryCheckpoint || null;
        state.contextBudget = contextBudget || null;
        renderContextMeter(state.contextBudget);
        syncMemoryBtn();
        clearSessionInFlight();
        syncSessionSurfaces(surfaces);
        stopAllSurfacePolls();
        renderMessages();
        scrollToBottom(true);
        toast('已回退，重新编辑或直接发送');
      } catch (err) {
        toast(`回退失败：${errorMessage(err)}`, true);
      }
    });
  } else {
    rewindBtn.hidden = true;
  }
  els.messages.append(msg);
  return msg;
}

/** 原地编辑：气泡本体变成编辑框，下游消息变暗提示「发送后将被新版本取代」。
    编辑态是纯 UI 状态（ui.editSession），只在点发送的那一瞬才把 editing 注入发送管道——
    管道（分支、锚定、落库）与正常发送完全同一条路径，且编辑期间输入框仍可发新消息。 */

export function startEdit(nodeId: string) {
  const m = state.messages.find((x) => x.id === nodeId);
  if (!m) return;
  // 深度会话是线性线程——编辑在服务端没有语义，入口层直接拦掉
  if (state.deepLocked) {
    toast('深度任务线程不支持编辑——直接追问补充即可', true);
    return;
  }
  if (ui.editSession) cancelEdit();   // 同时只编辑一条，先恢复上一条
  const msgEl = els.messages.querySelector(`.msg.user[data-id="${cssEscape(nodeId)}"]`);
  const bubble = msgEl?.querySelector('.bubble');
  if (!bubble) return;

  ui.editSession = { nodeId, parentId: m.parentId || null, files: (m.files || []) as Attachment[], text: m.content, msgEl: msgEl as HTMLElement };
  document.body.classList.add('is-editing');
  msgEl.classList.add('editing');
  for (let n = msgEl.nextElementSibling; n; n = n.nextElementSibling) n.classList.add('dim-edit');
  syncJumpLatest();

  bubble.innerHTML = `
    <textarea class="edit-input" rows="1" aria-label="编辑历史提问"></textarea>
    <div class="edit-foot">
      <span class="edit-hint">将创建新分支，原回答仍可切换保留</span>
      <div class="edit-actions">
        <button class="edit-cancel" type="button">取消</button>
        <button class="edit-send" type="button" disabled>保存并发送</button>
      </div>
    </div>`;
  const ta = bubble.querySelector<HTMLTextAreaElement>('.edit-input');
  const sendBtn = bubble.querySelector<HTMLButtonElement>('.edit-send');
  ta.value = m.content;
  const syncEditBtn = () => {
    const trimmed = ta.value.trim();
    if (sendBtn) sendBtn.disabled = !trimmed || trimmed === m.content.trim();
  };
  const grow = () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 320) + 'px';
    syncEditBtn();
  };
  ta.addEventListener('input', grow);
  const coarse = matchMedia('(pointer: coarse)').matches;
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarse) {
      e.preventDefault();
      if (!sendBtn?.disabled) confirmEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelEdit();
    }
  });
  bubble.querySelector('.edit-cancel').addEventListener('click', cancelEdit);
  sendBtn.addEventListener('click', confirmEdit);
  grow();
  // 先把编辑卡片瞬间滚进上半屏安全区（预留软键盘高度），再聚焦 textarea，
  // 杜绝触屏设备在键盘弹起瞬间因编辑框仍在下半屏而触发 visualViewport.offsetTop 漂移
  scrollEditingIntoView(msgEl as HTMLElement, !coarse, coarse);
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

export function cancelEdit() {
  if (!ui.editSession) return;
  const { msgEl, text } = ui.editSession;
  ui.editSession = null;
  document.body.classList.remove('is-editing');
  const bubble = msgEl.querySelector('.bubble');
  if (bubble) bubble.textContent = text;   // 气泡内容本来就是纯文本，直接恢复
  msgEl.classList.remove('editing');
  els.messages.querySelectorAll('.dim-edit').forEach((x) => x.classList.remove('dim-edit'));
  syncJumpLatest();
}

export function confirmEdit() {
  if (!ui.editSession || state.streaming) return;
  const ta = ui.editSession.msgEl.querySelector<HTMLTextAreaElement>('.edit-input');
  const text = (ta?.value || '').trim();
  if (!text) { toast('内容不能为空', true); return; }
  const { nodeId, parentId, files, text: orig } = ui.editSession;
  if (text === orig.trim()) { cancelEdit(); return; }   // 没改动 = 取消，不制造重复分支
  // 保护底部输入框里用户写了一半的草稿，避免编辑历史消息时被静默覆盖
  const savedDraft = els.input.value;
  state.editing = { nodeId, parentId };
  // 旧实现编辑会丢附件：chips 就在气泡下方，确认时原样带上
  state.attachments = (files || []).filter((f) => f.fileId).map((f) => ({ ...f }));
  els.input.value = text;
  ui.editSession = null;
  document.body.classList.remove('is-editing');
  syncJumpLatest();
  hooks.send();
  if (savedDraft && savedDraft !== text) {
    queueMicrotask(() => {
      if (!els.input.value) {
        els.input.value = savedDraft;
        autosize();
        updateSendState();
      }
    });
  }
}

/**
 * 创建助手消息容器，返回操作句柄
 */
export function addAssistantMessage(text = '', reasoning = '', tools: ToolCard[] = [], model = '', nodeId = '', annotationList: UrlCitationLike[] | null = null, usage: import('../lib/types.js').Usage | null = null) {
  els.messages.querySelector('.welcome')?.remove();
  const isFreshStream = !text && !reasoning && !(tools?.length);
  const msg = el('div', `msg assistant${isFreshStream ? ' is-streaming is-waiting' : ''}`);
  if (state.deepLocked) msg.classList.add('deep-linear');   // 线性线程: 隐藏重生成入口
  if (nodeId) msg.dataset.id = nodeId;
  msg.innerHTML = `
    <div class="msg-avatar" aria-hidden="true"><img src="/icon-192.png" alt="" width="24" height="24"></div>
    <div class="msg-body">
      <div class="msg-role"><span>Kova</span>${model === 'deepseek-v4-pro' ? '<span class="model-tag">V4 Pro</span>' : '<span class="model-tag">Flash</span>'}</div>
      <div class="recall-slot"></div>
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
      <div class="prose">${isFreshStream ? '<div class="stream-loader" aria-label="正在思考并生成回答"><span class="sl-dots"><i></i><i></i><i></i></span><span class="sl-text">正在组织回答…</span></div>' : '<p class="caret-blink"></p>'}</div>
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

  const prose = msg.querySelector<HTMLElement>('.prose');
  const processBox = msg.querySelector<HTMLElement>('.process-box');
  const processHead = processBox.querySelector('.process-head');
  const processTitle = processBox.querySelector('.p-title');
  const processMeta = processBox.querySelector('.p-meta');
  const processMore = processBox.querySelector('.p-more');
  const toolStack = processBox.querySelector<HTMLElement>('.tool-stack');
  const reasoningEl = processBox.querySelector<HTMLElement>('.reasoning');
  const reasoningHead = reasoningEl.querySelector('.reasoning-head');
  const reasoningBody = reasoningEl.querySelector('.reasoning-body');
  const reasoningMore = reasoningEl.querySelector('.r-more');
  const sourcesSlot = msg.querySelector('.sources-slot');
  const recallSlot = msg.querySelector<HTMLElement>('.recall-slot');
  const actions = msg.querySelector('.msg-actions');
  const usageLabel = formatMsgUsageText(usage);
  if (usageLabel && actions) {
    actions.append(el('span', 'msg-usage-pill', usageLabel));
  }

  let raw = text;
  let think = reasoning;
  let anns: UrlCitationLike[] | null = null;
  let renderTimer: number | null = null;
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
    setContent(t: string) {
      if (t) msg.classList.remove('is-waiting');
      raw = t;
      schedule();
    },
    setReasoning(t: string) {
      think = t;
      ensureReasoning();
      reasoningBody.textContent = think;
      reasoningBody.scrollTop = reasoningBody.scrollHeight;
    },
    addTool(tool: ToolCard) {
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
    fail(msg2: string) {
      msg.classList.remove('is-streaming', 'is-waiting');
      prose.querySelector('.caret-blink')?.remove();
      prose.querySelector('.stream-loader')?.remove();
      const box = el('div', 'err-box', msg2);
      // 手动重试：重新生成语义复用已有提问节点（幂等），普通发送则回填重发
      const retryBtn = el('button', 'err-retry', '重试');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => {
        box.remove();
        hooks.retrySend();
      });
      box.appendChild(retryBtn);
      msg.querySelector('.msg-body').insertBefore(box, actions);
    },
    /** 中止：保留已生成的内容，只在末尾标一句「已停止」 */
    notice(text2: string) {
      prose.querySelector('.caret-blink')?.remove();
      if (!msg.querySelector('.stop-note')) {
        msg.querySelector('.msg-body').insertBefore(el('div', 'stop-note', text2), actions);
      }
    },
    getContent: () => raw,
    setAnnotations(list: UrlCitationLike[] | null) {
      anns = list;
      if (list && list.length) {
        dirty = true;
        if (!renderTimer) flush();
      }
    },
    setRecall(payload: import('./store.js').NodeRecallPayload | import('../lib/types.js').RecallItem[]) {
      if (!recallSlot) return;
      const normalized: import('./store.js').NodeRecallPayload = Array.isArray(payload)
        ? { items: payload }
        : payload;
      if (!normalized.items?.length) return;
      const fallbackUserId = nodeId
        ? (state.messages.find((m) => m.id === nodeId)?.parentId || undefined)
        : undefined;
      renderRecallBar(recallSlot, normalized, fallbackUserId);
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

  function updateProcessHeader(finished: boolean) {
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
    renderTimer = window.setTimeout(flush, 60);
  }

  function patchProseBlocks(target: HTMLElement, html: string) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html || '<p class="caret-blink"></p>';
    const nextNodes = Array.from(tpl.content.childNodes);
    const curNodes = Array.from(target.childNodes);
    // 保留前方已稳定闭合的块节点，避免流式期间打断用户选字或重置代码块横向滚动条
    let i = 0;
    while (i < curNodes.length - 1 && i < nextNodes.length - 1) {
      const a = curNodes[i];
      const b = nextNodes[i];
      if (a.nodeType === b.nodeType && a.nodeType === 1 && (a as Element).outerHTML === (b as Element).outerHTML) {
        i += 1;
      } else {
        break;
      }
    }
    while (target.childNodes.length > i) target.lastChild?.remove();
    for (let j = i; j < nextNodes.length; j += 1) {
      target.appendChild(nextNodes[j]);
    }
  }

  function enhanceLongCodeBlocks(target: HTMLElement) {
    if (state.streaming) return;
    for (const pre of target.querySelectorAll<HTMLElement>('pre')) {
      if (pre.dataset.collapsibleBound) continue;
      const code = pre.querySelector('code');
      if (!code) continue;
      const lines = (code.textContent || '').split('\n').length;
      if (lines <= 26) continue;
      pre.dataset.collapsibleBound = '1';
      pre.classList.add('is-collapsible', 'is-collapsed');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'code-expand-btn';
      btn.textContent = `展开全部 ${lines} 行代码`;
      btn.addEventListener('click', () => {
        const collapsed = pre.classList.toggle('is-collapsed');
        btn.textContent = collapsed ? `展开全部 ${lines} 行代码` : '收起代码';
      });
      pre.append(btn);
    }
  }

  function flush() {
    if (!dirty) return;
    dirty = false;
    clearTimeout(renderTimer);
    renderTimer = null;
    if (anns && anns.length) {
      const { html, sources } = renderMarkdownWithCitations(raw, anns);
      prose.innerHTML = html || '<p class="caret-blink"></p>';
      bindCitationEvents(prose, (idx: number) => {
        openPanel('references', { nodeId: nodeId || null, num: idx });
      });
      renderSourcesTrigger(sourcesSlot as HTMLElement, sources, nodeId || null);
    } else {
      patchProseBlocks(prose, renderMarkdown(raw));
    }
    if (!state.streaming) {
      msg.classList.remove('is-streaming', 'is-waiting');
      prose.querySelector('.caret-blink')?.remove();
      prose.querySelector('.stream-loader')?.remove();
      enhanceLongCodeBlocks(prose);
    }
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
export function normCite(a: UrlCitationLike | null | undefined): { url: string; title: string; start_index: number | null; end_index: number | null } | null {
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

function bindCitationEvents(container: HTMLElement, onOpenSource?: (num: number) => void) {
  container.querySelectorAll<HTMLElement>('sup.cite[data-cite]').forEach((sup) => {
    const num = Number(sup.dataset.cite);
    if (!num) return;
    const openIt = (e: Event) => {
      e.stopPropagation();
      if (onOpenSource) onOpenSource(num);
    };
    sup.addEventListener('click', openIt);
    sup.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();   // 空格不能滚页面
      openIt(e);
    });
  });
}

/** @returns {Array<{url: string, title?: string}>} 正文里真正挂上角标的来源（顺序即角标编号） */
export function applyAnnotations(
  container: HTMLElement,
  anns: UrlCitationLike[] | null | undefined,
  raw: string,
  onOpenSource: (num: number) => void,
) {
  const { html, sources } = renderMarkdownWithCitations(raw, anns);
  container.innerHTML = html;
  bindCitationEvents(container, onOpenSource);
  return sources;
}

export function renderSourcesTrigger(slot: HTMLElement, sources: { url: string; title?: string }[] | null | undefined, nodeId: string | null = null) {
  slot.innerHTML = '';
  if (!sources || !sources.length) return;
  const btn = el('button', 'sources-trigger');
  btn.type = 'button';
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M10 13.5a3.6 3.6 0 0 0 5.1 0l2.2-2.2a3.6 3.6 0 0 0-5.1-5.1L11 7.4"/><path d="M14 10.5a3.6 3.6 0 0 0-5.1 0L6.7 12.7a3.6 3.6 0 0 0 5.1 5.1l1.2-1.2"/></svg><span>参考来源 · ${sources.length}</span><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="m9 6 6 6-6 6"/></svg>`;
  btn.addEventListener('click', () => openPanel('references', nodeId ? { nodeId } : null));
  slot.append(btn);
}

export function addToolCard(stack: HTMLElement, tool: { tool?: string; label?: string; status?: string; ms?: number; items?: any; content?: string; error?: string; page?: any } = {}) {
  const card = el('div', 'tool-card');
  const head = el('button', 'tool-head');
  head.type = 'button';
  head.innerHTML = `
    <span class="tool-ico">${TOOL_ICONS[tool.tool as keyof typeof TOOL_ICONS] || ''}</span>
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

export function fillToolResult(handle: { card: HTMLElement; head: HTMLElement; body: HTMLElement }, evt: { ok?: boolean; ms?: number; items?: { title?: string; url?: string; snippet?: string }[]; page?: { url?: string; title?: string; text?: string; chars?: number; truncated?: boolean }; error?: string }) {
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

const RECALL_CHANNEL_LABELS: Record<string, string> = {
  trigger: '场景',
  hybrid: '混合',
  vector: '语义',
  fts: '词法',
  entity: '实体',
  timeline: '时间线',
};

const SVG_THUMB_UP = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v10"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>';
const SVG_THUMB_DOWN = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V4"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>';
const SVG_CHEVRON = '<svg class="rc-chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

/** 渲染精修纸墨风格的「记忆召回卡片组」，内置 👍/👎/已过时 实时反馈与全文预览 */
function renderRecallBar(
  slot: HTMLElement,
  payload: import('./store.js').NodeRecallPayload,
  fallbackUserNodeId?: string,
) {
  const prevOpen = slot.querySelector('.recall-box')?.classList.contains('open') || false;
  slot.innerHTML = '';
  const items = payload.items || [];
  if (!items.length) return;
  const userNodeId = payload.userNodeId || fallbackUserNodeId || '';

  const box = el('div', `recall-box${prevOpen ? ' open' : ''}`);
  const head = el('button', 'recall-head');
  head.type = 'button';
  head.setAttribute('aria-expanded', String(prevOpen));

  const headLeft = el('span', 'recall-head-left');
  headLeft.innerHTML = `<span class="recall-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/></svg></span>`;
  headLeft.append(el('strong', 'recall-title', `已参考 ${items.length} 条历史记忆`));

  const rescuedCount = items.filter((x) => x.wasMissed).length;
  if (payload.learnerModel && payload.learnerModel !== 'baseline') {
    headLeft.append(el('span', 'rc-head-pill is-calibrated', payload.learnerModel === 'residual_mlp' ? 'L2 已校准' : 'L1 已校准'));
  }
  if (rescuedCount > 0) {
    headLeft.append(el('span', 'rc-head-pill is-rescue', `含 ${rescuedCount} 条补捞`));
  }

  const headRight = el('span', 'recall-head-right');
  const tally = el('span', 'recall-tally');
  const more = el('span', 'recall-more');
  more.innerHTML = `<span class="recall-more-txt">${prevOpen ? '收起' : '展开评价'}</span>${SVG_CHEVRON}`;
  headRight.append(tally, more);
  head.append(headLeft, headRight);

  const syncHeaderTally = () => {
    const up = items.filter((x) => x.feedback === 1).length;
    const down = items.filter((x) => x.feedback === -1).length;
    tally.innerHTML = '';
    if (up > 0) tally.append(el('span', 'rt-chip is-up', `👍 ${up}`));
    if (down > 0) tally.append(el('span', 'rt-chip is-down', `👎 ${down}`));
  };
  syncHeaderTally();

  head.addEventListener('click', () => {
    const opened = box.classList.toggle('open');
    head.setAttribute('aria-expanded', String(opened));
    const txt = more.querySelector('.recall-more-txt');
    if (txt) txt.textContent = opened ? '收起' : '展开评价';
  });

  const list = el('div', 'recall-list');

  for (const it of items) {
    const card = el('article', `recall-card is-${it.wasMissed ? 'rescue' : (it.matchType || 'hybrid')}`);
    card.dataset.blockId = it.blockId;

    const top = el('div', 'rc-top');
    const srcBtn = el('button', 'rc-source recall-item');
    srcBtn.type = 'button';
    srcBtn.title = '跳转到来源对话';
    srcBtn.append(el('span', 'rc-source-title', it.sessionTitle || '历史对话'));
    srcBtn.append(el('span', 'rc-source-go', '↗'));
    srcBtn.addEventListener('click', () => {
      if (it.sessionId) void openSession(it.sessionId, { focusNodeId: it.nodeId || null });
    });

    const meta = el('div', 'rc-meta');
    if (it.sourceDate) meta.append(el('span', 'recall-date', it.sourceDate));
    if (it.wasMissed) {
      meta.append(el('span', 's-match-tag is-rescue', '工具补捞'));
    } else {
      const tagText = RECALL_CHANNEL_LABELS[it.matchType] || '历史';
      meta.append(el('span', `s-match-tag is-${it.matchType}`, tagText));
    }
    if (it.reranked) meta.append(el('span', 's-match-tag is-rerank', '精排'));
    if (it.hasImage) meta.append(el('span', 's-match-tag is-vision', '视觉'));
    if (typeof it.score === 'number' && Number.isFinite(it.score) && it.score > 0) {
      const pct = Math.min(99, Math.max(1, Math.round(it.score * 100)));
      const scoreEl = el('span', 'rc-score', `${pct}%`);
      const tipParts = [`综合匹配 ${it.score.toFixed(2)}`];
      if (typeof it.baseScore === 'number') tipParts.push(`基线 ${it.baseScore.toFixed(2)}`);
      if (typeof it.utilityQ === 'number' && it.utilityQ !== 0) {
        tipParts.push(`效用 Q ${it.utilityQ > 0 ? '+' : ''}${it.utilityQ.toFixed(2)}`);
      }
      scoreEl.title = tipParts.join(' · ');
      meta.append(scoreEl);
    }
    top.append(srcBtn, meta);

    const body = el('div', 'rc-body');
    const snip = el('p', 'rc-snippet', it.snippet || '（无正文摘要）');
    const outdatedNote = el('span', 'rc-outdated-note', '已标为过时，后续不再召回');
    const preview = el('div', 'rc-preview');
    preview.hidden = true;
    body.append(snip, outdatedNote, preview);

    const foot = el('div', 'rc-foot');
    const footLeft = el('div', 'rc-foot-left');
    const expandBtn = el('button', 'rc-expand-btn');
    expandBtn.type = 'button';
    expandBtn.innerHTML = `<span>展开全文</span>${SVG_CHEVRON}`;
    let previewLoaded = false;
    expandBtn.addEventListener('click', async () => {
      const nextOpen = Boolean(preview.hidden);
      preview.hidden = !nextOpen;
      expandBtn.classList.toggle('is-open', nextOpen);
      const lbl = expandBtn.querySelector('span');
      if (lbl) lbl.textContent = nextOpen ? '收起全文' : '展开全文';
      if (nextOpen && !previewLoaded) {
        preview.innerHTML = '<span class="rc-preview-loading">正在读取完整问答…</span>';
        try {
          const full = await api(`/api/memory/blocks/${encodeURIComponent(it.blockId)}?limit=2400`);
          previewLoaded = true;
          preview.innerHTML = '';
          const rawText = String(full.text || it.snippet || '').replace(/^\[Block 原文[^\n]*\]\s*/i, '').trim();
          const qaMatch = rawText.match(/^\[Q\]\s*([\s\S]*?)(?:\n+\[A\]\s*([\s\S]*))?$/);
          if (qaMatch) {
            const qBody = (qaMatch[1] || '').trim();
            const aBody = (qaMatch[2] || '').trim();
            if (qBody) {
              const row = el('div', 'rc-qa-row');
              row.append(el('span', 'rc-qa-lbl', '问'), el('div', 'rc-qa-val', qBody));
              preview.append(row);
            }
            if (aBody) {
              const row = el('div', 'rc-qa-row');
              row.append(el('span', 'rc-qa-lbl is-a', '答'), el('div', 'rc-qa-val', aBody));
              preview.append(row);
            }
          } else {
            preview.append(el('div', 'rc-preview-text', rawText));
          }
          if (Array.isArray(full.attachments) && full.attachments.length) {
            const attRow = el('div', 'rc-preview-atts', `附件：${full.attachments.map((a: { title?: string }) => a.title || '附件').join(' · ')}`);
            preview.append(attRow);
          }
        } catch {
          preview.innerHTML = '<span class="rc-preview-loading">无法读取完整内容</span>';
        }
      }
    });
    footLeft.append(expandBtn);
    if (it.attachmentsCount && it.attachmentsCount > 0) {
      footLeft.append(el('span', 'rc-att-chip', `${it.attachmentsCount} 附件`));
    }

    const fbGroup = el('div', 'rc-fb-group');
    const outdatedBtn = el('button', 'rc-outdated-btn', '标为已过时');
    outdatedBtn.type = 'button';
    const undoOutdatedBtn = el('button', 'rc-undo-outdated', '撤销过时');
    undoOutdatedBtn.type = 'button';

    const seg = el('div', 'rc-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '评价这条记忆是否有用');
    const btnUp = el('button', 'rc-fb-btn is-up');
    btnUp.type = 'button';
    btnUp.innerHTML = `${SVG_THUMB_UP}<span>有用</span>`;
    const btnDown = el('button', 'rc-fb-btn is-down');
    btnDown.type = 'button';
    btnDown.innerHTML = `${SVG_THUMB_DOWN}<span>无用</span>`;
    seg.append(btnUp, el('span', 'rc-seg-div'), btnDown);
    fbGroup.append(outdatedBtn, undoOutdatedBtn, seg);
    foot.append(footLeft, fbGroup);

    const syncCardState = () => {
      const fb = it.feedback ?? null;
      const isUp = fb === 1;
      const isDown = fb === -1;
      const isOutdated = Boolean(isDown && it.feedbackReason === 'outdated');
      card.classList.toggle('is-rated-up', isUp);
      card.classList.toggle('is-rated-down', isDown && !isOutdated);
      card.classList.toggle('is-outdated', isOutdated);
      btnUp.classList.toggle('is-active', isUp);
      btnUp.setAttribute('aria-pressed', String(isUp));
      btnDown.classList.toggle('is-active', isDown);
      btnDown.setAttribute('aria-pressed', String(isDown));
      outdatedBtn.classList.toggle('is-visible', isDown && !isOutdated);
      undoOutdatedBtn.hidden = !isOutdated;
      outdatedNote.hidden = !isOutdated;
      syncHeaderTally();
    };
    syncCardState();

    let busy = false;
    const submitFeedback = async (nextLabel: 1 | -1 | 0, nextReason: '' | 'irrelevant' | 'outdated' = '') => {
      if (busy) return;
      if (!userNodeId) {
        toast('等待回答落库后再评价', true);
        return;
      }
      busy = true;
      haptic('toggle');
      const prevLabel = it.feedback ?? null;
      const prevReason = it.feedbackReason || '';
      // Optimistic update
      it.feedback = nextLabel === 0 ? null : nextLabel;
      it.feedbackReason = nextLabel === 0 ? '' : nextReason;
      syncCardState();

      try {
        const res = await api('/api/memory/feedback', {
          method: 'POST',
          body: JSON.stringify({
            userNodeId,
            sessionId: state.sessionId || '',
            blockId: it.blockId,
            label: nextLabel,
            reason: nextReason,
          }),
        });
        if (nextLabel === 1) {
          toast(res.triggerAdded ? '已标记有用 · 已补入触发场景' : '已标记有用');
        } else if (nextLabel === -1 && nextReason === 'outdated') {
          toast('已标为过时并下线该记忆，随时可撤销');
        } else if (nextLabel === -1) {
          toast('已标记无用 · 后续相似场景将压低权重');
        } else {
          toast(res.blockReactivated ? '已撤销 · 该记忆已重新启用' : '已撤销评价');
        }
      } catch (err) {
        // Rollback on failure
        it.feedback = prevLabel;
        it.feedbackReason = prevReason;
        syncCardState();
        toast(errorMessage(err, '提交反馈失败'), true);
      } finally {
        busy = false;
      }
    };

    btnUp.addEventListener('click', () => {
      void submitFeedback(it.feedback === 1 ? 0 : 1, '');
    });
    btnDown.addEventListener('click', () => {
      void submitFeedback(it.feedback === -1 ? 0 : -1, 'irrelevant');
    });
    outdatedBtn.addEventListener('click', () => {
      void submitFeedback(-1, 'outdated');
    });
    undoOutdatedBtn.addEventListener('click', () => {
      void submitFeedback(0, '');
    });

    card.append(top, body, foot);
    list.append(card);
  }

  box.append(head, list);
  slot.append(box);
}
