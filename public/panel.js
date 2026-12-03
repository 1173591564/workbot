/* 侧栏面板外壳：标签条 + 参考引用页。
 *
 * 架构纪律（两个真实页型压出来的抽象，不多不少）：
 *   - 面板是会话级工作区，不是某个工作台的附属品——引用页可以独立于工作台打开；
 *   - 工作台页型不搬 DOM（脚本岛 iframe 搬移即重载）：展开的表面继续用纯 CSS 定位
 *     占住面板内容区，切到引用页只是给它加 display:none（不卸载 iframe）；
 *   - 标签条活在面板外壳里、独立于两个内容元素——不然工作台隐藏时条也跟着没了；
 *   - Esc/收起 = 关整个面板，不是关当前标签。
 *
 * 与 surface-renderer 的契约：展开状态的所有权仍在视图里（重建恢复逻辑依赖它），
 * 面板通过 hooks.surfaceExpanded 听变化；restore（重画后自动恢复）不抢标签。 */
import { state, el, hooks } from './store.js';
import { extractSessionRefs } from './references.js';

let strip = null;
let refsBox = null;
let tabBar = null;

/* state.panel: { open: bool, tab: 'workbench'|'references'|null, focus: {nodeId,num}|null } */
if (!state.panel) state.panel = { open: false, tab: null, focus: null };

function ensureDom() {
  if (strip) return;
  strip = el('div', 'panel-strip');
  strip.id = 'panelStrip';
  tabBar = el('div', 'panel-tabbar');
  strip.append(tabBar);
  refsBox = el('div', 'panel-refs');
  refsBox.id = 'panelRefs';
  refsBox.hidden = true;
  document.body.append(strip, refsBox);
  strip.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) { activateTab(tabBtn.dataset.tab); return; }
    if (e.target.closest('.panel-collapse')) closePanel();
  });
  document.addEventListener('keydown', (e) => {
    // 工作台展开时 Esc 由工作台自己收（它的收起会带动面板关）；
    // 引用页在工作台未展开时独立开着，这里兜底
    if (e.key !== 'Escape' || !state.panel.open) return;
    if (state.panel.tab === 'references' && !expandedSurfaceView()) closePanel();
  });
}

/* ---------- 会话内容盘点 ---------- */

/** 当前会话最近一个 active 工作台（工作台标签指向它） */
function sessionSurface() {
  let best = null;
  for (const s of state.surfaces.values()) {
    if (s.status !== 'active') continue;
    if (!best || String(s.createdAt || '') >= String(best.createdAt || '')) best = s;
  }
  return best;
}

function expandedSurfaceView() {
  for (const [id, view] of state.surfaceViews) {
    if (view.isExpanded?.()) return { id, view };
  }
  return null;
}

function refsCount() {
  return extractSessionRefs(state.messages).reduce((n, g) => n + g.refs.length, 0);
}

/* ---------- 外壳渲染 ---------- */

function renderStrip() {
  if (!state.panel.open) { strip.hidden = true; return; }
  strip.hidden = false;
  tabBar.innerHTML = '';
  const surface = sessionSurface();
  const tabs = [];
  if (surface) tabs.push({ id: 'workbench', label: surface.title || '工作台' });
  const n = refsCount();
  if (n) tabs.push({ id: 'references', label: '参考引用', badge: n });
  for (const t of tabs) {
    const btn = el('button', `panel-tab${state.panel.tab === t.id ? ' is-active' : ''}`);
    btn.type = 'button';
    btn.dataset.tab = t.id;
    btn.append(el('span', 'panel-tab-label', t.label));
    if (t.badge) btn.append(el('span', 'panel-tab-badge', String(t.badge)));
    tabBar.append(btn);
  }
  const collapse = el('button', 'panel-collapse');
  collapse.type = 'button';
  collapse.title = '收回聊天流（Esc）';
  collapse.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m14 6-6 6 6 6"/><path d="M20 4v16"/></svg>';
  tabBar.append(collapse);
}

/** 引用页内容：按回答分节，节头取它回答的那个问题（定位感），卡片带编号与正文角标同号 */
function renderRefs() {
  const groups = extractSessionRefs(state.messages);
  refsBox.innerHTML = '';
  if (!groups.length) {
    refsBox.append(el('p', 'panel-refs-empty', '这个会话还没有可对照的参考来源'));
    return;
  }
  const focus = state.panel.focus;
  let hitCard = null;
  for (const g of groups) {
    const idx = state.messages.findIndex((m) => m.id === g.nodeId);
    const question = [...state.messages.slice(0, idx)].reverse().find((m) => m.role === 'user');
    const section = el('section', 'refs-group');
    section.dataset.nodeId = g.nodeId;
    section.append(el('h3', 'refs-group-title', question ? question.content.slice(0, 42) : '回答'));
    for (const ref of g.refs) {
      const card = el('a', 'refs-card');
      card.href = ref.url;
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
      card.dataset.num = String(ref.num);
      card.append(el('span', 'refs-num', String(ref.num)));
      const main = el('div', 'refs-main');
      let host = '';
      try { host = new URL(ref.url).host.replace(/^www\./, ''); } catch { host = ''; }
      main.append(el('span', 'refs-title', ref.title || host || ref.url));
      if (host && (ref.title || ref.context || ref.snippet)) main.append(el('span', 'refs-host', host));
      const detail = ref.context || ref.snippet;
      if (detail) main.append(el('span', 'refs-context', detail));
      card.append(main);
      if (focus && focus.nodeId === g.nodeId && focus.num === ref.num) {
        card.classList.add('hit');
        hitCard = card;
      }
      section.append(card);
    }
    if (focus && focus.nodeId === g.nodeId && !hitCard) hitCard = section;
    refsBox.append(section);
  }
  if (hitCard) requestAnimationFrame(() => hitCard.scrollIntoView({ block: 'nearest' }));
  state.panel.focus = null;
}

/* ---------- 可见性协调 ---------- */

function syncVisibility() {
  const { open, tab } = state.panel;
  document.body.classList.toggle('has-panel-open', open);
  if (!open) {
    strip.hidden = true;
    refsBox.hidden = true;
    for (const [, view] of state.surfaceViews) view.node.classList.remove('is-backgrounded');
    return;
  }
  const expanded = expandedSurfaceView();
  const refsActive = tab === 'references';
  refsBox.hidden = !refsActive;
  if (refsActive) renderRefs();
  // 工作台保持展开状态只是藏起来——display:none 不卸载 iframe，切回即还原
  for (const [, view] of state.surfaceViews) {
    view.node.classList.toggle('is-backgrounded', refsActive && view.isExpanded?.());
  }
  renderStrip();
}

/* ---------- 状态机 ---------- */

export function openPanel(tab = 'references', focus = null) {
  ensureDom();
  state.panel.open = true;
  state.panel.tab = tab;
  state.panel.focus = focus;
  if (tab === 'workbench') ensureWorkbenchExpanded();
  syncVisibility();
}

export function closePanel() {
  if (!state.panel.open) return;
  state.panel.open = false;
  state.panel.tab = null;
  const expanded = expandedSurfaceView();
  expanded?.view.setExpanded(false);
  syncVisibility();
}

export function activateTab(tab, focus = null) {
  if (!state.panel.open) { openPanel(tab, focus); return; }
  state.panel.tab = tab;
  if (focus) state.panel.focus = focus;
  if (tab === 'workbench') ensureWorkbenchExpanded();
  syncVisibility();
}

function ensureWorkbenchExpanded() {
  if (expandedSurfaceView()) return;
  const surface = sessionSurface();
  if (!surface) return;
  const view = state.surfaceViews.get(surface.surfaceId);
  view?.setExpanded(true);
}

/** 消息重画/会话切换后刷新计数与内容；会话里没有的东西把面板降级或关掉 */
export function refreshPanel() {
  if (!strip) return;
  if (!state.panel.open) return;
  const hasWorkbench = !!sessionSurface();
  const hasRefs = refsCount() > 0;
  if (!hasWorkbench && !hasRefs) { closePanel(); return; }
  if (state.panel.tab === 'workbench' && !hasWorkbench && hasRefs) state.panel.tab = 'references';
  if (state.panel.tab === 'references' && !hasRefs && hasWorkbench) state.panel.tab = 'workbench';
  syncVisibility();
}

/** 装监听：工作台展开/收回驱动面板开合。restored=重画后的自动恢复,不抢当前标签 */
export function initPanel() {
  ensureDom();
  hooks.surfaceExpanded = (surfaceId, { restored } = {}) => {
    if (surfaceId) {
      const wasOpen = state.panel.open;
      state.panel.open = true;
      if (!wasOpen || !restored) {
        if (!restored) state.panel.tab = 'workbench';
        else if (!state.panel.tab) state.panel.tab = 'workbench';
      }
      syncVisibility();
      return;
    }
    // 工作台收回 = 关面板（引用页没有独立存在的形态——它是面板的一个标签）
    if (state.panel.open) {
      state.panel.open = false;
      state.panel.tab = null;
      syncVisibility();
    }
  };
}
