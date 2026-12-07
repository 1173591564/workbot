/* 侧栏面板外壳：标签条 + 参考引用页 + 多工作台标签。
 *
 * 标签模型（用户拍板的浏览器语义）：
 *   - 标签是「内容对象的实例」不是页型单例——多轮对话生成多个工作台,每个都可以
 *     有自己的标签;只认最新一个等于把早期工作台关进死胡同;
 *   - 工作台标签随「打开」出现:点内联入口卡是开,点 + 菜单选也是开——条上不是
 *     会话全部对象的陈列,是用户真正在用的那几个;
 *   - 同一时刻只有一个工作台占住面板内容区(展开是纯 CSS 定位,收放都不毁 DOM);
 *   - 引用页永远在场:它是会话内容的视角,空态本身就是教学;
 *   - Esc/收起 = 关整个面板,不是关当前标签。
 *
 * 与 surface-renderer 的契约：展开状态的所有权仍在视图里（重建恢复逻辑依赖它），
 * 面板通过 hooks.surfaceExpanded 听变化；restore（重画后自动恢复）不抢标签。 */
import { state, el, hooks } from './store.js';
import { extractSessionRefs } from './references.js';
import { memoryItemCount, renderMemoryPane } from './memory-ui.js';

let strip: HTMLElement | null = null;
let refsBox: HTMLElement | null = null;
let memoryBox: HTMLElement | null = null;
let tabBar: HTMLElement | null = null;
let plusMenu: HTMLElement | null = null;

/* state.panel: { open, tab: 'references'|'wb:<surfaceId>'|null, focus, openWbs: Set } */
if (!state.panel) state.panel = { open: false, tab: null, focus: null, openWbs: new Set(), opener: null };
state.panel.openWbs ||= new Set();

/* 程序化切换标签时会先收后扩工作台——hook 不能把这一收当成「用户关面板」 */
let switching = false;

function ensureDom() {
  if (strip) return;
  strip = el('div', 'panel-strip');
  strip.id = 'panelStrip';
  // 面板没开时这条标签条必须一开始就是隐藏的：
  // 它是 position:fixed + z-index:91 的整条，创建出来默认可见就等于在顶栏上
  // 盖了一块透明（其实有底色和阴影）的玻璃——手机上整条顶栏的菜单/标题/新对话/
  // 主题按钮全被它吃掉点击，而且首帧就多一条色带。之前只有 syncVisibility()
  // 被调用时才置 hidden，而首次挂载没有任何东西会去调它。
  strip.hidden = true;
  tabBar = el('div', 'panel-tabbar');
  strip.append(tabBar);
  refsBox = el('div', 'panel-refs');
  refsBox.id = 'panelRefs';
  refsBox.hidden = true;
  memoryBox = el('div', 'panel-memory');
  memoryBox.id = 'panelMemory';
  memoryBox.hidden = true;
  plusMenu = el('div', 'panel-plus-menu');
  plusMenu.hidden = true;
  document.body.append(strip, refsBox, memoryBox, plusMenu);
  strip.addEventListener('click', (e) => {
    if (!(e.target instanceof Element)) return;
    if (e.target.closest('.panel-plus')) { togglePlusMenu(); return; }
    const tabBtn = e.target.closest<HTMLElement>('[data-tab]');
    if (tabBtn?.dataset.tab) { activateTab(tabBtn.dataset.tab); return; }
    if (e.target.closest('.panel-collapse')) closePanel();
  });
  document.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (!plusMenu.hidden && !t.closest('.panel-plus-menu') && !t.closest('.panel-plus')) {
      plusMenu.hidden = true;
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!plusMenu.hidden) {
      plusMenu.hidden = true;
      // 菜单这层的 Esc 已被消费——不得再穿透到工作台/面板的同级监听
      e.stopImmediatePropagation();
      return;
    }
    if (!state.panel.open) return;
    // 工作台展开时 Esc 由工作台自己收（它的收起会带动面板关）；引用/记忆页兜底
    if ((state.panel.tab === 'references' || state.panel.tab === 'memory') && !expandedSurfaceView()) closePanel();
  });
}

/* ---------- 会话内容盘点 ---------- */

/** 会话的全部工作台,按创建顺序——标签与 + 菜单共用这份清单 */
function sessionSurfaces() {
  return [...state.surfaces.values()]
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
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
  // 整条 innerHTML 清空会销毁正在聚焦的那个按钮（流式回答期间 syncVisibility 一直跑），
  // 键盘焦点就这么掉到 body 上了——先记住落点，重建完再放回去
  const keep = stripFocusTarget();
  tabBar.innerHTML = '';
  const surfaces = sessionSurfaces();
  const tabs = [];
  for (const s of surfaces) {
    if (!state.panel.openWbs.has(s.surfaceId)) continue;
    tabs.push({ id: `wb:${s.surfaceId}`, label: s.title || '工作台', archived: s.status !== 'active' });
  }
  // 引用页与工作记忆页永远在场
  const n = refsCount();
  tabs.push({ id: 'references', label: '参考引用', badge: n || 0 });
  const mCount = memoryItemCount();
  tabs.push({ id: 'memory', label: '工作记忆', badge: mCount || 0 });
  for (const t of tabs) {
    const btn = el('button', `panel-tab${state.panel.tab === t.id ? ' is-active' : ''}`);
    btn.type = 'button';
    btn.dataset.tab = t.id;
    btn.append(el('span', 'panel-tab-label', t.label));
    if (t.archived) btn.append(el('span', 'panel-tab-badge', '归档'));
    else if (t.badge > 0) btn.append(el('span', 'panel-tab-badge', String(t.badge)));
    tabBar.append(btn);
  }
  const plus = el('button', 'panel-plus');
  plus.type = 'button';
  plus.title = '打开本会话的页面';
  plus.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
  tabBar.append(plus);
  const collapse = el('button', 'panel-collapse');
  collapse.type = 'button';
  collapse.title = '收回聊天流（Esc）';
  collapse.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m14 6-6 6 6 6"/><path d="M20 4v16"/></svg>';
  tabBar.append(collapse);
  if (keep) {
    const back = keep.tab
      ? tabBar.querySelector<HTMLElement>(`[data-tab="${CSS.escape(keep.tab)}"]`)
      : tabBar.querySelector<HTMLElement>(`.${keep.cls}`);
    back?.focus({ preventScroll: true });
  }
}

/** 标签条上此刻的焦点落点：标签按钮按 data-tab 记，+ / 收起按类名记 */
function stripFocusTarget(): { tab: string; cls?: undefined } | { cls: string; tab?: undefined } | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !tabBar?.contains(active)) return null;
  const tab = active.closest<HTMLElement>('[data-tab]')?.dataset.tab;
  if (tab) return { tab };
  if (active.classList.contains('panel-plus')) return { cls: 'panel-plus' };
  if (active.classList.contains('panel-collapse')) return { cls: 'panel-collapse' };
  return null;
}

/** + 菜单：会话全部可开页面的清单——长会话里不用翻聊天记录找旧工作台 */
function togglePlusMenu() {
  if (!plusMenu.hidden) { plusMenu.hidden = true; return; }
  plusMenu.innerHTML = '';
  const surfaces = sessionSurfaces();
  const n = refsCount();
  const items = [
    ...surfaces.map((s) => ({
      tab: `wb:${s.surfaceId}`,
      label: s.title || '工作台',
      hint: s.status !== 'active' ? '归档' : `v${s.revision}`,
    })),
    { tab: 'references', label: '参考引用', hint: n ? `${n} 条` : '空' },
    { tab: 'memory', label: '工作记忆', hint: memoryItemCount() ? `${memoryItemCount()} 条` : '空' },
  ];
  for (const item of items) {
    const row = el('button', 'panel-plus-item');
    row.type = 'button';
    row.append(el('span', 'panel-plus-label', item.label));
    row.append(el('span', 'panel-plus-hint', item.hint));
    row.addEventListener('click', () => {
      plusMenu.hidden = true;
      if (!state.panel.open) openPanel(item.tab);
      else activateTab(item.tab);
    });
    plusMenu.append(row);
  }
  // 贴齐 + 按钮右缘——条宽随窗口变,CSS 算不出这个位置
  const btn = tabBar.querySelector('.panel-plus');
  if (btn) {
    const r = btn.getBoundingClientRect();
    plusMenu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  }
  plusMenu.hidden = false;
}

/** 引用页内容：按回答分节，节头取它回答的那个问题（定位感），卡片带编号与正文角标同号 */
function renderRefs() {
  const groups = extractSessionRefs(state.messages);
  refsBox.innerHTML = '';
  if (!groups.length) {
    refsBox.append(el('p', 'panel-refs-empty', '这个会话还没有引用来源。联网搜索或深度任务给出的回答里,来源会自动归集到这里,读长文时可以对照着看。'));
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

function syncLayoutFit() {
  if (!state.panel.open) {
    document.body.classList.remove('panel-fits');
    return;
  }
  const sidebar = document.querySelector('.sidebar');
  const app = document.querySelector('.app');
  const sidebarW = !sidebar || app?.classList.contains('collapsed') ? 0 : sidebar.getBoundingClientRect().width;
  const panelW = Math.min(Math.max(420, window.innerWidth * 0.55), 860);
  // 260 是真底线:再窄聊天列就换行换到没法读(837px 窗口+侧栏只剩 165px 的竖排灾难
  // 是实测);1280 桌面+侧栏剩 324px 虽然窄但能用——控制通道是产品本体,门槛就低不就高
  const fits = window.innerWidth > 700 && (window.innerWidth - sidebarW - panelW) >= 260;
  document.body.classList.toggle('panel-fits', fits);
}

function syncVisibility() {
  const { open, tab } = state.panel;
  document.body.classList.toggle('has-panel-open', open);
  syncLayoutFit();
  if (!open) {
    strip.hidden = true;
    refsBox.hidden = true;
    if (memoryBox) memoryBox.hidden = true;
    if (plusMenu) plusMenu.hidden = true;
    for (const [, view] of state.surfaceViews) view.node.classList.remove('is-backgrounded');
    return;
  }
  const refsActive = tab === 'references';
  const memActive = tab === 'memory';
  refsBox.hidden = !refsActive;
  if (memoryBox) memoryBox.hidden = !memActive;
  if (refsActive) renderRefs();
  if (memActive && memoryBox) {
    renderMemoryPane(memoryBox, {
      onAfterCompact: () => {
        hooks.renderMessages?.();
      },
    });
  }
  // 工作台保持展开状态只是藏起来——display:none 不卸载 iframe，切回即还原
  for (const [, view] of state.surfaceViews) {
    view.node.classList.toggle('is-backgrounded', (refsActive || memActive) && view.isExpanded?.());
  }
  renderStrip();
}

/* ---------- 状态机 ---------- */

/** 让指定工作台占住面板内容区:同刻只能一个展开,其余收回(收放都不毁 DOM) */
function expandWorkbench(surfaceId: string) {
  const target = state.surfaceViews.get(surfaceId);
  if (!target) return false;
  switching = true;
  try {
    for (const [id, view] of state.surfaceViews) {
      if (id !== surfaceId && view.isExpanded?.()) view.setExpanded(false);
    }
    if (!target.isExpanded?.()) target.setExpanded(true);
  } finally {
    switching = false;
  }
  return true;
}

/** focus: 打开后要聚焦的对象——工作台 tab 名，或 { nodeId, num } 里的某条引用 */
export function openPanel(tab: string = 'references', focus: any = null) {
  ensureDom();
  const wasOpen = state.panel.open;
  captureOpener();
  state.panel.open = true;
  state.panel.tab = tab;
  state.panel.focus = focus;
  if (tab.startsWith('wb:')) {
    const surfaceId = tab.slice(3);
    state.panel.openWbs.add(surfaceId);
    expandWorkbench(surfaceId);
  }
  syncVisibility();
  // 只有真正的「关→开」才抢焦点：后台重画恢复展开态时也会走到这，
  // 那时候用户正在工作台里打字，焦点一挪就等于打断他
  if (!wasOpen) moveFocusIntoPanel();
}

/** 记住是谁把面板打开的：关掉之后焦点要回到那个角标/按钮上 */
function captureOpener() {
  if (state.panel.open) return;
  const active = document.activeElement;
  state.panel.opener = active instanceof HTMLElement && active !== document.body ? active : null;
}

/**
 * 打开面板后把焦点送进去。读屏用户不知道「屏幕下半截换了内容」，
 * 所以至少要落到当前标签页或收起按钮上，再用 Tab 往下走。
 */
function moveFocusIntoPanel() {
  const target = tabBar?.querySelector<HTMLElement>('[data-tab].is-active')
    || tabBar?.querySelector<HTMLElement>('.panel-collapse');
  target?.focus({ preventScroll: true });
}

/** 焦点此刻是否在面板里（标签条或引用页）——决定 Esc 之后该不该把焦点还回去 */
function isFocusInPanel() {
  const active = document.activeElement;
  if (!(active instanceof Node)) return false;
  return !!strip?.contains(active) || !!refsBox?.contains(active) || !!memoryBox?.contains(active);
}

export function closePlusMenuIfOpen(): boolean {
  if (!plusMenu || plusMenu.hidden) return false;
  plusMenu.hidden = true;
  return true;
}

export function closePanel() {
  if (!state.panel.open) return;
  // 判定要抢在隐藏之前：hidden 一落地，面板里的焦点已经被浏览器丢给 body
  const hadFocus = isFocusInPanel();
  const opener = state.panel.opener;
  state.panel.opener = null;
  state.panel.open = false;
  state.panel.tab = null;
  switching = true;
  try {
    expandedSurfaceView()?.view.setExpanded(false);
  } finally {
    switching = false;
  }
  finishClose(hadFocus, opener);
}

/**
 * 关面板的公共收尾。焦点还原只做一件事：把焦点还给「把面板顶开的那个元素」，
 * 而且只在焦点确实落在面板里的时候——用户在输入框里按 Esc 想收面板时
 * 焦点必须留在原地，否则收面板反而是把人从输入框里踢出来。
 * 元素可能已经被重画换掉了（isConnected 为假），那就不抢。
 */
function finishClose(hadFocus: boolean, opener: HTMLElement | null) {
  syncVisibility();
  if (hadFocus && opener?.isConnected) opener.focus({ preventScroll: true });
}

export function activateTab(tab: string, focus: any = null) {
  if (!state.panel.open) { openPanel(tab, focus); return; }
  state.panel.tab = tab;
  if (focus) state.panel.focus = focus;
  if (tab.startsWith('wb:')) {
    const surfaceId = tab.slice(3);
    state.panel.openWbs.add(surfaceId);
    expandWorkbench(surfaceId);
  }
  syncVisibility();
}

/** 消息重画/会话切换后刷新：会话里没有的标签剪掉,活动标签失了对象就降级 */
export function refreshPanel() {
  if (!strip) return;
  if (!state.panel.open) return;
  const ids = new Set(sessionSurfaces().map((s) => s.surfaceId));
  for (const id of [...state.panel.openWbs]) {
    if (!ids.has(id)) state.panel.openWbs.delete(id);
  }
  // 空白会话(没消息没工作台)面板开着也是占地方——收掉;其余情况内容跟着会话走
  if (!ids.size && !state.messages.length) { closePanel(); return; }
  if (state.panel.tab?.startsWith('wb:') && !ids.has(state.panel.tab.slice(3))) {
    state.panel.tab = state.panel.openWbs.size ? `wb:${[...state.panel.openWbs][0]}` : 'references';
    if (state.panel.tab.startsWith('wb:')) expandWorkbench(state.panel.tab.slice(3));
  }
  syncVisibility();
}

/** 装监听：工作台展开/收回驱动面板开合。restored=重画后的自动恢复,不抢当前标签 */
export function initPanel() {
  ensureDom();
  window.addEventListener('resize', syncLayoutFit);
  // 侧栏收放改变可用宽度——它的 transition 结束后剩余宽度才稳定,直接按 class 变化重算
  new MutationObserver(syncLayoutFit).observe(document.querySelector('.app'), { attributes: true, attributeFilter: ['class'] });
  hooks.surfaceExpanded = (surfaceId, { restored } = {}) => {
    if (surfaceId) {
      // 同刻只留一个展开:用户在聊天里直接开了另一个,前一个让位
      for (const [id, view] of state.surfaceViews) {
        if (id !== surfaceId && view.isExpanded?.()) {
          switching = true;
          try { view.setExpanded(false); } finally { switching = false; }
        }
      }
      const wasOpen = state.panel.open;
      if (!wasOpen) captureOpener();
      state.panel.open = true;
      state.panel.openWbs.add(surfaceId);
      if (!restored) state.panel.tab = `wb:${surfaceId}`;
      else if (!wasOpen || !state.panel.tab) state.panel.tab ||= `wb:${surfaceId}`;
      syncVisibility();
      // 从入口卡把面板顶开也是一次「关→开」：焦点跟着进面板；
      // restored 是后台重画后自动恢复展开，不是用户手势，绝不挪焦点
      if (!wasOpen && !restored) moveFocusIntoPanel();
      return;
    }
    if (switching) return;   // 程序化切换/关面板的中间态,不是用户手势
    // 工作台被用户收回 = 关面板（引用页没有独立存在的形态——它是面板的一个标签）
    if (state.panel.open) {
      const hadFocus = isFocusInPanel();
      const opener = state.panel.opener;
      state.panel.opener = null;
      state.panel.open = false;
      state.panel.tab = null;
      finishClose(hadFocus, opener);
    }
  };
}
