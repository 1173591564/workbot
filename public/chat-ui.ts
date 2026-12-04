/* 会话列表、欢迎页、消息树、引用、工具卡、表单。 */
import { errorMessage } from './errors.js';
import { extractRefs } from './references.js';
import { openPanel, refreshPanel } from './panel.js';
import { ARTIFACT_FENCE } from './artifact-contract.js';
import { clearArtifactValues, createArtifactFrame } from './artifact-form.js';
import { escapeHtml, renderMarkdown, sanitizeUrl } from './markdown.js';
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
import {
  surfaceFor,
  surfaceBusy,
  syncSessionSurfaces,
  mountSurface,
  stopAllSurfacePolls,
  startSurfacePoll,
} from './surfaces-client.js';
import {
  applyAccurateCV,
  updateSendState,
  autosize,
  scrollToBottom,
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

export function renderSessionList() {
  els.sessionList.innerHTML = '';
  if (!state.sessions.length) {
    els.sessionList.append(el('div', 'session-empty',
      state.sessionQuery
        ? `没有匹配「${state.sessionQuery}」的对话\n换个词试试，或按 Esc 清除`
        : '还没有对话记录\n点上面「开启新对话」开始'));
    return;
  }
  const groups: Record<string, typeof state.sessions> = { 今天: [], 更早: [] };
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
      // 正文命中时标题下面再挂一行摘要，所以标题/摘要要包成一块竖排，
      // 不然它们会被 .session-item 的横排 flex 摆成同一行
      const main = el('div', 's-main');
      main.append(el('span', 's-title', s.title || '新对话'));
      if (s.snippet) main.append(el('span', 's-snippet', s.snippet));
      item.append(main);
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
          // 深度态必须一并重置——否则 deepLocked 泄漏到下一段对话,
          // 普通新聊天被强制执行分钟级深度任务（对比 newSession 全量清理）
          state.deepLocked = false;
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
        openSession(s.id);
        els.app.classList.remove('mobile-open');
      });
      els.sessionList.append(item);
    }
  }
}

export async function openSession(id: string) {
  clearStreamAnchor();
  if (state.streaming) hooks.stopStreaming();
  state.streamToken += 1;   // 让旧会话里在途的流作废
  const openToken = state.streamToken;
  try {
    const { session, surfaces } = await api(`/api/sessions/${id}`);
    // 等待期间又开了别的会话——这份迟到的响应不得覆盖更新的状态
    if (openToken !== state.streamToken) return;
    hooks.untrackDeepRun();
    stopAllSurfacePolls();
    state.sessionId = session.id;
    state.messages = session.messages || [];
    state.branches = session.branches || {};
    syncSessionSurfaces(surfaces);
    state.model = session.model || state.model;
    state.deepLocked = !!session.hermesId;
    state.browserPreview = null;
    els.btnBrowserPreview.setAttribute('aria-pressed', 'false');
    hooks.syncDeepUI();
    els.modelSelect.value = state.model;
    LS.set('sessionId', id);
    LS.set('model', state.model);
    els.chatTitle.textContent = session.title || '';
    renderMessages();
    renderSessionList();
    scrollToBottom(true);
    // 刚切到这个会话：以服务端当前状态为基线，别把「切会话」当外部更新
    hooks.sessionBaseline();
    // 断连恢复: 这个会话的深度任务还在跑——开始追踪,跑完自动更新
    if (session.deepRunning) {
      const secs = Math.floor((Date.now() - session.deepRunning.startedAt) / 1000);
      els.hintText.textContent = `深度任务执行中（已运行 ${Math.floor(secs / 60)} 分 ${secs % 60} 秒）…`;
      hooks.trackDeepRun(session.id);
    }
    // 工作台动作同理: 还有排队/执行中的动作就接着轮询
    for (const snapshot of state.surfaces.values()) {
      if (surfaceBusy(snapshot)) startSurfacePoll(snapshot.surfaceId);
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
    b.innerHTML = `<span class="s-ico"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${icons[icon as keyof typeof icons]}</svg></span><span class="s-main"><b>${escapeHtml(title)}</b><span>${escapeHtml(desc)}</span></span><span class="s-go" aria-hidden="true">↗</span>`;
    b.addEventListener('click', () => {
      els.input.value = text;
      autosize();
      updateSendState();
      hooks.send();
    });
    box.append(b);
  }

  els.messages.append(wrap);
}

export function renderMessages() {
  ui.editSession = null;   // 任何重画都会销毁编辑 UI，状态同步置空（切会话/新会话天然取消编辑）
  // 工作台视图跟着 DOM 一起销毁；草稿在草稿库里，重画后原样灌回
  for (const view of state.surfaceViews.values()) view.destroy();
  state.surfaceViews.clear();
  els.messages.innerHTML = '';
  if (!state.messages.length) {
    renderWelcome();
    refreshPanel();   // 空会话不得残留旧会话的引用页/工作台标签
    return;
  }
  for (const m of state.messages) {
    if (m.role === 'user') addUserMessage(m.content, m.id, m.files);
    else if (m.role === 'assistant') {
      // finish() 触发同步冲刷：setContent 走的是为流式输出设计的 60ms 节流渲染，
      // 历史消息若不冲刷，openSession 的 scrollToBottom 会在空壳状态下量出错误高度
      const a = addAssistantMessage(m.content, m.reasoning, m.tools, m.model, m.id, m.annotations || null);
      a.finish();
      // 统一引用入口：annotations(快速)与正文内联链接(深度)都归并成「参考来源 · N」。
      // 带 annotations 的消息在 flush 里已经挂过一次——这里是幂等重挂,不深究谁先谁后
      const refs = extractRefs(m);
      if (refs.length) renderSourcesTrigger(a.node.querySelector('.sources-slot'), refs, m.id);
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
      if (f.fileId) chip.append(el('span', 'c-size', f.image ? '图片' : '已解析'));
      else if (f.imageDropped) chip.append(el('span', 'c-size', '已省略'));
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
  msgEl.classList.add('editing');
  for (let n = msgEl.nextElementSibling; n; n = n.nextElementSibling) n.classList.add('dim-edit');

  bubble.innerHTML = `
    <textarea class="edit-input" rows="1"></textarea>
    <div class="edit-actions">
      <button class="edit-cancel" type="button">取消</button>
      <button class="edit-send" type="button">发送</button>
    </div>`;
  const ta = bubble.querySelector<HTMLTextAreaElement>('.edit-input');
  ta.value = m.content;
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 300) + 'px'; };
  ta.addEventListener('input', grow);
  const coarse = matchMedia('(pointer: coarse)').matches;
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

export function cancelEdit() {
  if (!ui.editSession) return;
  const { msgEl, text } = ui.editSession;
  ui.editSession = null;
  const bubble = msgEl.querySelector('.bubble');
  if (bubble) bubble.textContent = text;   // 气泡内容本来就是纯文本，直接恢复
  msgEl.classList.remove('editing');
  els.messages.querySelectorAll('.dim-edit').forEach((x) => x.classList.remove('dim-edit'));
}

export function confirmEdit() {
  if (!ui.editSession || state.streaming) return;
  const ta = ui.editSession.msgEl.querySelector<HTMLTextAreaElement>('.edit-input');
  const text = (ta?.value || '').trim();
  if (!text) { toast('内容不能为空', true); return; }
  const { nodeId, parentId, files, text: orig } = ui.editSession;
  if (text === orig) { cancelEdit(); return; }   // 没改动 = 取消，不制造重复分支
  // 确认的这一瞬才把编辑上下文注入发送管道；DOM 由管道里的 renderMessages 重画
  state.editing = { nodeId, parentId };
  // 旧实现编辑会丢附件：chips 就在气泡下方，确认时原样带上
  state.attachments = (files || []).filter((f) => f.fileId).map((f) => ({ ...f }));
  els.input.value = text;
  ui.editSession = null;
  hooks.send();
}

/**
 * 创建助手消息容器，返回操作句柄
 */
export function addAssistantMessage(text = '', reasoning = '', tools: ToolCard[] = [], model = '', nodeId = '', annotationList: UrlCitationLike[] | null = null) {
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
  const actions = msg.querySelector('.msg-actions');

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
      prose.querySelector('.caret-blink')?.remove();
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

  function flush() {
    if (!dirty) return;
    dirty = false;
    clearTimeout(renderTimer);
    renderTimer = null;
    prose.innerHTML = renderMarkdown(raw) || '<p class="caret-blink"></p>';
    if (anns && anns.length) {
      const sources = applyAnnotations(prose, anns, raw, (idx: number) => {
        openPanel('references', { nodeId: nodeId || null, num: idx });
      });
      renderSourcesTrigger(sourcesSlot as HTMLElement, sources, nodeId || null);
    }
    if (!state.streaming) prose.querySelector('.caret-blink')?.remove();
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

/** @returns {Array<{url: string, title?: string}>} 正文里真正挂上角标的来源（顺序即角标编号） */
export function applyAnnotations(
  container: HTMLElement,
  anns: UrlCitationLike[] | null | undefined,
  raw: string,
  onOpenSource: (num: number) => void,
) {
  container.querySelectorAll('.cite, .cite-sources').forEach((n: Element) => n.remove());

  const seen = new Map();
  const sources = [];
  for (const rawCite of anns || []) {
    const c = normCite(rawCite);
    if (!c) continue;
    // 非 http(s) 来源不占号——references 面板同口径过滤,
    // 否则两边编号错一位,正文角标与面板卡片指向不同来源
    if (!/^https?:\/\//i.test(c.url)) continue;
    if (!seen.has(c.url)) {
      seen.set(c.url, sources.length + 1);
      sources.push(c);
    }
  }
  if (!sources.length) return [];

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
      if ((n.parentNode as Element | null)?.closest?.('.code-head, button, .cite, .cite-sources, .caret-blink')) continue;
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
    const ri0 = ri;
    let guard = 0;
    while (ri < srcCps.length && srcCps[ri] !== ch && guard < 400) {
      if (SKIP.has(srcCps[ri])) skipped += 1;
      ri += 1;
      guard += 1;
    }
    if (ri >= srcCps.length) break;
    if (srcCps[ri] !== ch) {
      // guard 耗尽=这个字符在原文里根本不存在（典型：数学渲染把 \alpha 变成一个码点 α）。
      // 写映射=钉死在错误位置、后续全部漂移——必须放弃该字符并回退扫描位置
      ri = ri0;
      continue;
    }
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
      .filter((c) => !!c && !!c.url && c.start_index !== null && c.end_index !== null)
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
      if ((at.node.parentNode as Element | null)?.closest?.('pre, code, sup')) continue;

      const num = seen.get(c.url);
      const sup = el('sup', 'cite');
      sup.textContent = String(num);
      sup.title = c.title || c.url;
      // 角标是打开参考面板的入口，键盘也得能到、能按：
      // 一个 tabindex=0 + Enter/Space 的按钮语义，读屏才会念出「打开参考来源 2」
      sup.tabIndex = 0;
      sup.setAttribute('role', 'button');
      sup.setAttribute('aria-label', `打开参考来源 ${num}`);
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
