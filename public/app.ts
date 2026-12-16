/* =========================================================
   Kova — 前端入口：初始化与事件绑定。
   ========================================================= */

import { errorMessage } from './errors.js';
import { sweepDrafts } from './surface-drafts.js';
import { state, els, LS, $, hooks, ui } from './store.js';
import { api, authToken, toast, applyTheme, currentTheme } from './http.js';
import { copyText as nativeCopyText, flushStorage, haptic, inShell, installNativeResolver, openExternal, shellVersion } from './native.js';
import { closeConfirmIfOpen } from './confirm-ui.js';
import { stopAllSurfacePolls, clearSessionInFlight, pollSurface } from './surfaces-client.js';
import {
  updateSendState,
  autosize,
  scrollToBottom,
  applyAccurateCV,
  syncJumpLatest,
  scrollEditingIntoView,
  isNarrowViewport,
} from './layout.js';
import {
  loadSessions,
  bindSessionSearch,
  clearSessionSearch,
  renderSessionList,
  openSession,
  renderWelcome,
  renderMessages,
  cancelEdit,
  startEdit,
} from './chat-ui.js';
import { addFiles, attachMenuOpen, closeAttach, openAttach, send, stopStreaming, retrySend, refreshSession, takePhoto } from './composer.js';
import { bindBackup } from './backup.js';
import { applyRemoteUpdate, markSessionSynced, startSessionWatch, stopSessionWatch } from './session-watch.js';
import { initPanel, closePanel, openPanel, closePlusMenuIfOpen } from './panel.js';
import { bindUsageUi, closeUsageModal, renderContextMeter } from './usage-ui.js';
import { syncMemoryBtn } from './memory-ui.js';
import {
  applyEmbedPreset,
  fillSettingsForm,
  openSettings,
  closeSettings,
  saveSettings,
  syncSearchBtn,
  syncThinkBtn,
  syncDeepUI,
  trackDeepRun,
  untrackDeepRun,
  testEmbeddingFromSettings,
  testRerankFromSettings,
  reindexSearchFromSettings,
  extractStructFromSettings,
  trainLearnerFromSettings,
  resetLearnerFromSettings,
} from './shell.js';

hooks.applyAccurateCV = applyAccurateCV;
hooks.refreshSession = (opts) => refreshSession(opts);
hooks.send = send;
hooks.retrySend = retrySend;
hooks.stopStreaming = stopStreaming;
hooks.trackDeepRun = trackDeepRun;
hooks.untrackDeepRun = untrackDeepRun;
hooks.syncDeepUI = syncDeepUI;
hooks.renderMessages = renderMessages;
hooks.renderWelcome = renderWelcome;

async function init() {
  initPanel();
  // 一次性迁移：旧版本收起后没有任何入口能展开，这里强制恢复为展开并清掉旧状态，
  // 用户之后可以正常用汉堡按钮收起。
  if (LS.get<boolean>('collapsedMigrated', false) !== true) {
    LS.set('collapsed', false);
    LS.set('collapsedMigrated', true);
  }
  els.app.classList.toggle('collapsed', LS.get('collapsed', false));
  sweepDrafts();   // 清掉太久没碰过的工作台草稿
  state.model = LS.get('model', 'deepseek-flash');
  // 老版本存下来的已停用模型名，直接兜底到新模型
  if (!['deepseek-flash', 'deepseek-v4-pro'].includes(state.model)) state.model = 'deepseek-flash';
  els.modelSelect.value = state.model;

  // 先绑输入，再拉配置：模块图变大后 init 更慢，等配置会让发送键一直 disabled。
  // 壳的回调入口（window.__nativeResolve）必须在任何原生调用之前装好：
  // 照片可能是几百毫秒后才回来的，晚装一步就丢了这一张
  installNativeResolver();
  bindEvents();
  await loadConfig();
  await loadSessions();
  syncDeepUI();

  const last = LS.get('sessionId', null);
  if (last && state.sessions.some((s) => s.id === last)) {
    await openSession(last);
  } else {
    renderWelcome();
  }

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
    toast(`读取配置失败：${errorMessage(err)}`, true);
  }
}

function bindEvents() {
  /* 胶囊工具栏动态双侧渐隐：仅在某侧确实还有隐藏胶囊时显示该侧柔和渐隐 */
  const pillsEl = document.getElementById('composerPills');
  const syncPillScrollFade = () => {
    if (!pillsEl) return;
    const maxScroll = pillsEl.scrollWidth - pillsEl.clientWidth;
    pillsEl.classList.toggle('has-fade-left', maxScroll > 4 && pillsEl.scrollLeft > 4);
    pillsEl.classList.toggle('has-fade-right', maxScroll > 4 && pillsEl.scrollLeft < maxScroll - 4);
  };
  if (pillsEl) {
    pillsEl.addEventListener('scroll', syncPillScrollFade, { passive: true });
    window.addEventListener('resize', syncPillScrollFade);
    new MutationObserver(() => requestAnimationFrame(syncPillScrollFade)).observe(pillsEl, {
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden'],
    });
    requestAnimationFrame(syncPillScrollFade);
  }

  /* 顶栏自定义模型选择 Popover（与 #modelSelect 双向同步，兼容所有既有逻辑） */
  const modelBtn = document.getElementById('modelMenuBtn') as HTMLButtonElement | null;
  const modelBtnLabel = document.getElementById('modelBtnLabel');
  const modelPopover = document.getElementById('modelPopover');
  const MODEL_LABELS: Record<string, string> = {
    'deepseek-flash': 'Kova Flash',
    'deepseek-v4-pro': 'Kova V4 Pro',
  };
  const syncModelPopoverUI = () => {
    const val = els.modelSelect.value || 'deepseek-flash';
    if (modelBtnLabel) modelBtnLabel.textContent = MODEL_LABELS[val] || val;
    if (modelPopover) {
      for (const opt of modelPopover.querySelectorAll<HTMLButtonElement>('[data-model]')) {
        const on = opt.dataset.model === val;
        opt.classList.toggle('is-active', on);
        opt.setAttribute('aria-selected', String(on));
      }
    }
  };
  const closeModelPopover = () => {
    if (!modelPopover || modelPopover.hidden) return false;
    modelPopover.hidden = true;
    modelBtn?.setAttribute('aria-expanded', 'false');
    return true;
  };
  if (modelBtn && modelPopover) {
    syncModelPopoverUI();
    modelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = modelPopover.hidden;
      modelPopover.hidden = !willOpen;
      modelBtn.setAttribute('aria-expanded', String(willOpen));
      if (willOpen) syncModelPopoverUI();
    });
    modelPopover.addEventListener('click', (e) => {
      const opt = (e.target as Element | null)?.closest<HTMLButtonElement>('[data-model]');
      if (!opt?.dataset.model) return;
      els.modelSelect.value = opt.dataset.model;
      els.modelSelect.dispatchEvent(new Event('change'));
      syncModelPopoverUI();
      closeModelPopover();
    });
    els.modelSelect.addEventListener('change', syncModelPopoverUI);
    document.addEventListener('click', (e) => {
      if (!modelPopover.hidden && !(e.target as Element | null)?.closest('#modelPick')) {
        closeModelPopover();
      }
    });
  }

  /* 斜杠快捷命令浮层：支持键盘 ↑/↓/Tab/Enter/Esc 全流程选择 */
  let slashMenu: HTMLElement | null = null;
  let slashMatched: typeof slashCommands = [];
  let slashActiveIdx = 0;
  const slashCommands = [
    {
      cmd: '/compact',
      title: '压缩当前对话记忆',
      desc: '提炼结构化工作记忆并释放上下文窗口',
      run: () => {
        els.input.value = '/compact';
        autosize();
        updateSendState();
        send();
      },
    },
    {
      cmd: '/memory',
      title: '打开工作记忆面板',
      desc: '查看、编辑置顶永久指令与已核实事实',
      run: () => {
        els.input.value = '';
        autosize();
        updateSendState();
        openPanel('memory');
      },
    },
  ];
  const closeSlashMenu = (): boolean => {
    if (!slashMenu || slashMenu.hidden) return false;
    slashMenu.hidden = true;
    slashMatched = [];
    slashActiveIdx = 0;
    return true;
  };
  const paintSlashActive = () => {
    if (!slashMenu) return;
    const btns = slashMenu.querySelectorAll<HTMLButtonElement>('.slash-menu-item');
    btns.forEach((b, idx) => {
      const on = idx === slashActiveIdx;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
    });
  };
  const syncSlashMenu = () => {
    const val = els.input.value;
    if (!/^\/[a-z]*$/i.test(val)) {
      closeSlashMenu();
      return;
    }
    const q = val.toLowerCase();
    const matched = slashCommands.filter((c) => c.cmd.startsWith(q));
    if (!matched.length) {
      closeSlashMenu();
      return;
    }
    slashMatched = matched;
    slashActiveIdx = Math.min(slashActiveIdx, matched.length - 1);
    if (!slashMenu && els.composer) {
      slashMenu = document.createElement('div');
      slashMenu.className = 'slash-menu';
      slashMenu.setAttribute('role', 'listbox');
      slashMenu.setAttribute('aria-label', '快捷指令');
      els.composer.append(slashMenu);
    }
    if (!slashMenu) return;
    slashMenu.innerHTML = '';
    matched.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'slash-menu-item' + (idx === slashActiveIdx ? ' is-active' : '');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === slashActiveIdx));
      const head = document.createElement('span');
      head.className = 'slash-menu-head';
      const code = document.createElement('code');
      code.textContent = item.cmd;
      const title = document.createElement('strong');
      title.textContent = item.title;
      head.append(code, title);
      const desc = document.createElement('span');
      desc.className = 'slash-menu-desc';
      desc.textContent = item.desc;
      btn.append(head, desc);
      btn.addEventListener('mouseenter', () => { slashActiveIdx = idx; paintSlashActive(); });
      btn.addEventListener('click', () => {
        haptic('tap');
        closeSlashMenu();
        item.run();
      });
      slashMenu!.append(btn);
    });
    slashMenu.hidden = false;
  };
  document.addEventListener('click', (e) => {
    const t = e.target as Element | null;
    if (slashMenu && !slashMenu.hidden && !t?.closest('.slash-menu') && t !== els.input) {
      closeSlashMenu();
    }
  });

  syncDeepUI();
  els.input.addEventListener('input', () => {
    autosize();
    updateSendState();
    syncSlashMenu();
  });
  const coarse = matchMedia('(pointer: coarse)').matches;
  els.input.addEventListener('keydown', (e) => {
    if (slashMenu && !slashMenu.hidden && slashMatched.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashActiveIdx = (slashActiveIdx + 1) % slashMatched.length;
        paintSlashActive();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashActiveIdx = (slashActiveIdx - 1 + slashMatched.length) % slashMatched.length;
        paintSlashActive();
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const chosen = slashMatched[slashActiveIdx];
        closeSlashMenu();
        chosen?.run();
        return;
      }
    }
    if (e.key === 'Escape' && (closeSlashMenu() || closeModelPopover())) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarse) {
      e.preventDefault();
      closeSlashMenu();
      if (!state.streaming) send();
    }
  });
  els.btnSend.addEventListener('click', () => {
    closeSlashMenu();
    if (state.streaming) {
      haptic('tap');
      stopStreaming();
    } else {
      haptic('confirm');
      send();
    }
  });

  /* 附件：按钮 / 选择文件 / 粘贴 */
  // 「+」：触屏先给「拍照 / 选择文件」，桌面直接开文件框（见 composer.openAttach）
  els.btnAttach?.addEventListener('click', () => openAttach());
  els.attachMenuCamera?.addEventListener('click', () => { closeAttach(); void takePhoto(); });
  els.attachMenuFile?.addEventListener('click', () => { closeAttach(); els.filePicker?.click(); });
  els.cameraPicker?.addEventListener('change', async () => {
    if (els.cameraPicker.files?.length) await addFiles(els.cameraPicker.files);
    els.cameraPicker.value = '';      // 同一张照片连拍两次也要能触发 change
    updateSendState();
  });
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
    // 搜索态下新建会话：过滤条件还在的话新会话不满足就被藏起来，
    // 用户会以为没建成——先清搜索词，再把全量列表拉回来（state.sessions 里
    // 现在装的还是上一次搜索结果）
    clearSessionSearch();
    void loadSessions('');
    untrackDeepRun();
    stopAllSurfacePolls();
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
    state.deepLocked = false;
    state.hermesGen = 0;
    state.browserPreview = null;
    els.btnBrowserPreview.setAttribute('aria-pressed', 'false');
    syncDeepUI();
    LS.set('sessionId', null);
    // 统一走 renderMessages——直接 renderWelcome 会绕过工作台视图销毁与面板清理,
    // 旧会话的引用页/展开工作台/标签条会残留在新会话里
    renderMessages();
    renderSessionList();
    els.app.classList.remove('mobile-open');
    if (!matchMedia('(pointer: coarse)').matches) els.input.focus();
  }
  bindSessionSearch();
  bindBackup();
  bindUsageUi();
  // 多设备：空闲时用会话列表当哨兵，发现别处改过就摆提示条（不自动重画）
  hooks.sessionBaseline = markSessionSynced;
  startSessionWatch();
  els.remoteNoticeApply?.addEventListener('click', () => void applyRemoteUpdate());
  els.remoteNoticeClose?.addEventListener('click', () => {
    markSessionSynced();     // 忽略 = 以当前服务器状态为准，别再弹同一次
  });
  $('#btnNew').addEventListener('click', newSession);
  $('#btnNewTop')?.addEventListener('click', newSession);
  els.btnMemory?.addEventListener('click', () => {
    haptic('tap');
    if (state.panel?.open && state.panel.tab === 'memory') closePanel();
    else openPanel('memory');
  });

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
    haptic('toggle');
    state.useSearch = !state.useSearch;
    syncSearchBtn();
    api('/api/config', { method: 'POST', body: JSON.stringify({ webSearch: state.useSearch }) }).catch(
      () => {}
    );
  });

  /* 跨会话召回开关（默认常开自动工作，点击可临时关闭并记入本地偏好） */
  els.btnRecall?.setAttribute('aria-pressed', String(state.recallMode));
  els.btnRecall?.addEventListener('click', () => {
    haptic('toggle');
    state.recallMode = !state.recallMode;
    localStorage.setItem('ds.recall', state.recallMode ? '1' : '0');
    els.btnRecall?.setAttribute('aria-pressed', String(state.recallMode));
    els.btnRecall?.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
    toast(state.recallMode ? '已开启跨会话召回：提问时将自动检索其他历史对话与工作记忆' : '已关闭跨会话召回');
  });

  /* 深度思考开关：按轮生效，同时同步全局默认值 */
  els.btnThink.addEventListener('click', () => {
    haptic('toggle');
    state.thinking = !state.thinking;
    syncThinkBtn();
    api('/api/config', { method: 'POST', body: JSON.stringify({ thinking: state.thinking }) }).catch(
      () => {}
    );
  });
  els.btnChatMode?.addEventListener('click', () => {
    haptic('toggle');
    if (state.deepLocked) {
      toast('当前会话已进入任务模式，新建对话可切回对话模式');
      return;
    }
    if (!state.deepMode) return;
    state.deepMode = false;
    syncDeepUI();
  });
  els.btnDeep?.addEventListener('click', () => {
    haptic('toggle');
    if (state.deepLocked) {
      toast('当前会话已进入任务模式，新建对话可切回对话模式');
      return;
    }
    if (state.deepMode) return;
    state.deepMode = true;
    syncDeepUI();
  });
  els.btnBrowserPreview.addEventListener('click', () => {
    haptic('toggle');
    const pressed = els.btnBrowserPreview.getAttribute('aria-pressed') === 'true';
    els.btnBrowserPreview.setAttribute('aria-pressed', String(!pressed));
  });
  els.btnScripts?.addEventListener('click', () => {
    haptic('toggle');
    state.scriptsMode = !state.scriptsMode;
    localStorage.setItem('ds.scripts', state.scriptsMode ? '1' : '0');
    els.btnScripts.setAttribute('aria-pressed', String(state.scriptsMode));
    toast(state.scriptsMode ? '交互应用已开启：可生成本地可操作的界面' : '交互应用已关闭：只用文字和简单面板回答');
  });

  /* 明暗切换 */
  $('#btnTheme').addEventListener('click', () => {
    haptic('toggle');
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });
  // 跟随系统（用户未手动选过时）
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    if (LS.get('theme', null) === null) applyTheme(e.matches ? 'dark' : 'light');
  });

  /* 侧栏折叠 / 展开 */
  /** expanded: true 展开 / false 收起 / 不传则切换 */
  function toggleSidebar(expanded?: boolean) {
    if (isNarrowViewport()) {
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
  // 判定同时看壳注入的 --safe-bottom 与 vv 高度差（壳启用 overlays-content 后 vv 不再收缩）。
  function updateTypingLock() {
    const vv = window.visualViewport;
    const safeBottom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-bottom')) || 0;
    const kbOpen = safeBottom > 100 || (vv ? (window.innerHeight - vv.height) > 100 : false);
    // 只锁主输入框：编辑态也是 textarea 聚焦，但编辑必须能滚动看上下文
    document.body.classList.toggle('typing', !!(kbOpen && document.activeElement === els.input));
    // 防止 WebView 意外把 visualViewport / 根文档滚偏，把顶栏顶出屏幕或露出底部安全区白块
    if (inShell() && (window.scrollY > 0 || (vv && vv.offsetTop > 0))) {
      window.scrollTo(0, 0);
    }
  }
  function keepEditingVisible() {
    if (!ui.editSession) return;
    const ed = document.querySelector<HTMLElement>('.msg.editing');
    if (ed) scrollEditingIntoView(ed, false);
  }
  document.addEventListener('focusin', updateTypingLock);
  document.addEventListener('focusout', () => setTimeout(updateTypingLock, 0));
  window.addEventListener('safearea', () => {
    updateTypingLock();
    // 壳上报键盘高度后，把编辑卡片重新居中到顶栏与软键盘之间
    requestAnimationFrame(keepEditingVisible);
  });
  // 旋转/分屏改变宽度后立刻重测 cv 高度（不等下次渲染，估算失真期间滚动会跳）
  let cvResizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(cvResizeTimer);
    cvResizeTimer = window.setTimeout(() => { if (state.messages.length) applyAccurateCV(); }, 220);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      updateTypingLock();
      keepEditingVisible();
    });
    window.visualViewport.addEventListener('scroll', updateTypingLock);
  }

  // 边缘手势：中部右滑拉出侧栏；侧栏开着时任何位置左滑收起。
  // 起势让开左缘 40px（系统返回手势区）；落在可横向滚动元素上（代码块）不抢。
  let edgeSwipe: { x: number; id: number; close?: boolean } | null = null;
  document.addEventListener('touchstart', (e) => {
    edgeSwipe = null;
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    if (els.app.classList.contains('mobile-open')) {
      edgeSwipe = { x: t.clientX, id: t.identifier, close: true };
      return;
    }
    // 弹层或全屏右侧面板打开时禁止向右滑拉出底层侧栏
    if (state.panel?.open || !els.settingsModal.hidden || (els.usageModal && !els.usageModal.hidden)) return;
    if (t.clientX <= 40 || t.clientX > window.innerWidth * 0.7) return;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest('.composer-pills, .panel-tabbar, pre, .table-wrap')) return;
    for (let p = targetEl; p && p !== document.body; p = p.parentElement) {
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
  let wasNarrow = isNarrowViewport();
  window.addEventListener('resize', () => {
    const narrow = isNarrowViewport();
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
  els.btnTestEmbed?.addEventListener('click', () => void testEmbeddingFromSettings());
  els.btnTestRerank?.addEventListener('click', () => void testRerankFromSettings());
  els.btnReindexSearch?.addEventListener('click', () => void reindexSearchFromSettings());
  els.btnExtractStructNow?.addEventListener('click', () => void extractStructFromSettings());
  els.btnTrainLearner?.addEventListener('click', () => void trainLearnerFromSettings());
  els.btnResetLearner?.addEventListener('click', () => void resetLearnerFromSettings());
  els.embedPresets?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-preset]');
    if (!btn?.dataset.preset) return;
    applyEmbedPreset(btn.dataset.preset);
  });
  /* 全屏媒体灯箱：点击嵌入式图片或 SVG 放大查看（支持 Esc 与安卓返回键关闭） */
  let lightboxEl: HTMLElement | null = null;
  const closeLightbox = () => {
    if (!lightboxEl) return false;
    lightboxEl.remove();
    lightboxEl = null;
    return true;
  };
  const openLightbox = (opts: { imgSrc?: string; svgHtml?: string; caption?: string; linkUrl?: string }) => {
    closeLightbox();
    const mask = document.createElement('div');
    mask.className = 'media-lightbox';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.setAttribute('aria-label', '放大查看图示');
    const stage = document.createElement('div');
    stage.className = 'media-lightbox-stage';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'media-lightbox-close';
    closeBtn.setAttribute('aria-label', '关闭预览');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closeLightbox);

    const body = document.createElement('div');
    body.className = opts.svgHtml ? 'media-lightbox-body is-svg' : 'media-lightbox-body is-img';
    if (opts.svgHtml) {
      body.innerHTML = opts.svgHtml;
    } else if (opts.imgSrc) {
      const im = document.createElement('img');
      im.src = opts.imgSrc;
      im.alt = opts.caption || '参考图示';
      im.referrerPolicy = 'no-referrer';
      body.appendChild(im);
    }

    stage.append(closeBtn, body);
    if (opts.caption || opts.linkUrl) {
      const foot = document.createElement('div');
      foot.className = 'media-lightbox-foot';
      if (opts.caption) {
        const sp = document.createElement('span');
        sp.textContent = opts.caption;
        foot.appendChild(sp);
      }
      if (opts.linkUrl) {
        const a = document.createElement('a');
        a.href = opts.linkUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = '打开原图 ↗';
        foot.appendChild(a);
      }
      stage.appendChild(foot);
    }
    mask.appendChild(stage);
    mask.addEventListener('click', (ev) => {
      if (ev.target === mask) closeLightbox();
    });
    document.body.appendChild(mask);
    lightboxEl = mask;
  };

  /* 安卓壳返回键委派：能关 UI 就关 UI，没事可关才退出 app。
     MainActivity.onBackPressed 只看这个函数的返回值——返回 false 就 finish()。
     顺序按「离用户最近的浮层先关」排，并且必须覆盖所有会盖住聊天流的层级：
     灯箱 > 确认框 > 用量/设置弹层 > 工作台/引用面板 > 浏览器预览 > 手机端抽屉 > 编辑态。 */
  window.__handleBack = function () {
    if (closeLightbox()) return true;
    if (closeConfirmIfOpen()) return true;
    if (els.usageModal && !els.usageModal.hidden) { closeUsageModal(); return true; }
    if (!els.settingsModal.hidden) { closeSettings(); return true; }
    // 面板内的「+」菜单是最轻浮层，按返回先收菜单而不把整个面板关掉
    if (closePlusMenuIfOpen()) return true;
    // 面板展开时聊天流被整块让位——不关它就等于「返回键把 app 退了，工作台/记忆还开着」
    if (state.panel?.open) { closePanel(); return true; }
    if (closeSlashMenu()) return true;
    if (closeModelPopover()) return true;
    // 「+」的附件菜单优先于抽屉与编辑态
    if (attachMenuOpen()) { closeAttach(); return true; }
    if (els.app.classList.contains('mobile-open')) { els.app.classList.remove('mobile-open'); return true; }
    if (ui.editSession) { cancelEdit(); return true; }
    return false;
  };

  /* 壳在 onPause（可能随后被系统杀掉）时调：把所有待写盘状态立刻落地 */
  window.__flushStorage = function () { flushStorage(); };

  /* 版本三元组：客户端 / 服务端各是哪一版，一眼可见。
     用户报「点不动」时，第一句话就能问清他装的是哪个壳、连的是哪次部署；
     部署完也能在这里确认页面真的换成了新文件（前端靠 ?v= 破缓存，光看页面看不出来）。 */
  const showVersion = (sel: string, text: string) => {
    const box = $(sel);
    if (!box || !text) return;
    box.textContent = text;
    box.hidden = false;
  };
  showVersion('#shellVersion', inShell() ? `Android 客户端 ${shellVersion() || '未知版本'}` : '网页版');

  api('/api/health')
    .then((health) => {
      const bits = [health.version ? `服务端 v${health.version}` : '服务端版本未知'];
      if (health.commit) bits.push(health.commit);
      if (health.builtAt) bits.push(new Date(health.builtAt).toLocaleString('zh-CN', { hour12: false }));
      showVersion('#serverVersion', bits.join(' · '));
    })
    .catch(() => { /* 版本信息取不到不影响使用 */ });

  /* 壳内点外链一律交给系统浏览器：WebView 里 setSupportMultipleWindows(false)，
     target=_blank 会在同一个 WebView 里把 app 自己顶掉（或干脆没反应）。 */
  if (inShell()) {
    document.addEventListener('click', (e) => {
      const a = (e.target as Element)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a) return;
      const href = a.getAttribute('href') || '';
      if (!/^https?:/i.test(href)) return;
      // 面板里的引用卡/正文链接都要走系统浏览器，app 自己不进外站
      e.preventDefault();
      openExternal(a.href);
    }, true);
  }

  els.settingsModal.addEventListener('click', (e) => {
    if (e.target === els.settingsModal) closeSettings();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (closeLightbox()) return;
      if (closeConfirmIfOpen()) return;
      if (closeSlashMenu()) return;
      if (closeModelPopover()) return;
      if (ui.editSession) {
        cancelEdit();
        return;
      }
      if (els.usageModal && !els.usageModal.hidden) { closeUsageModal(); return; }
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
    const btn = $<HTMLButtonElement>('#btnTestKey');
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
      toast(errorMessage(err), true);
    } finally {
      setTimeout(() => {
        btn.textContent = old;
        btn.disabled = false;
      }, 1800);
    }
  });

  /* 外链配图加载失败时优雅降级为干净外链卡，避免展示破损图片占位符 */
  els.messages.addEventListener('error', (e) => {
    const img = e.target as HTMLImageElement | null;
    if (!img || img.tagName !== 'IMG' || !img.classList.contains('md-figure-img')) return;
    const fig = img.closest<HTMLElement>('.md-figure');
    if (!fig || fig.classList.contains('is-broken')) return;
    fig.classList.add('is-broken');
    const url = fig.dataset.imgSrc || img.getAttribute('src') || '';
    const alt = img.getAttribute('alt') || '参考配图';
    const frame = fig.querySelector('.md-figure-frame');
    if (frame && url) {
      frame.innerHTML = '';
      const a = document.createElement('a');
      a.className = 'md-figure-fallback';
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      const ico = document.createElement('span');
      ico.className = 'md-fig-fb-ico';
      ico.textContent = '🖼';
      const txt = document.createElement('span');
      txt.className = 'md-fig-fb-txt';
      txt.textContent = `${alt}（站点限制直连预览，点击打开原图 ↗）`;
      a.append(ico, txt);
      frame.appendChild(a);
    }
  }, true);

  /* 消息操作（事件委托） */
  els.messages.addEventListener('click', async (e) => {
    const svgCard = (e.target as Element).closest<HTMLElement>('.svg-card');
    if (svgCard) {
      const toggleSrc = (e.target as Element).closest<HTMLElement>('.svg-toggle-src');
      if (toggleSrc) {
        const pre = svgCard.querySelector<HTMLElement>('.svg-src-pre');
        const stage = svgCard.querySelector<HTMLElement>('.svg-canvas');
        if (pre && stage) {
          const showingSrc = !pre.hidden;
          pre.hidden = showingSrc;
          stage.hidden = !showingSrc;
          toggleSrc.classList.toggle('is-active', !showingSrc);
        }
        return;
      }
      const svgCopy = (e.target as Element).closest<HTMLElement>('.svg-copy');
      if (svgCopy) {
        const tpl = svgCard.querySelector<HTMLTemplateElement>('.svg-raw-tpl');
        const rawSvg = tpl ? (tpl.content.textContent || '') : (svgCard.querySelector('.svg-canvas')?.innerHTML || '');
        if (rawSvg) {
          await nativeCopyText(rawSvg);
          haptic('confirm');
          toast('已复制 SVG 代码');
        }
        return;
      }
      const svgDl = (e.target as Element).closest<HTMLElement>('.svg-download');
      if (svgDl) {
        const tpl = svgCard.querySelector<HTMLTemplateElement>('.svg-raw-tpl');
        const rawSvg = tpl ? (tpl.content.textContent || '') : (svgCard.querySelector('.svg-canvas')?.innerHTML || '');
        if (rawSvg) {
          if (inShell()) {
            await nativeCopyText(rawSvg);
            haptic('confirm');
            toast('已复制 SVG 源码到剪贴板');
          } else {
            const blob = new Blob([rawSvg], { type: 'image/svg+xml;charset=utf-8' });
            const u = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = u;
            a.download = `kova-diagram-${Date.now()}.svg`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(u), 5000);
            toast('已下载 SVG 图示');
          }
        }
        return;
      }
      const svgZoom = (e.target as Element).closest<HTMLElement>('.svg-zoom');
      if (svgZoom) {
        const canvasHtml = svgCard.querySelector('.svg-canvas')?.innerHTML || '';
        const cap = svgCard.querySelector('.md-fig-text')?.textContent || '';
        if (canvasHtml) openLightbox({ svgHtml: canvasHtml, caption: cap });
        return;
      }
    }

    const mdFig = (e.target as Element).closest<HTMLElement>('.md-figure');
    if (mdFig && !mdFig.classList.contains('is-broken')) {
      const clickedZoom = !!(e.target as Element).closest('.md-fig-zoom') || (e.target as Element).classList?.contains('md-figure-img');
      if (clickedZoom) {
        const src = mdFig.dataset.imgSrc || mdFig.querySelector<HTMLImageElement>('.md-figure-img')?.src || '';
        const cap = mdFig.querySelector('.md-fig-text')?.textContent || '';
        if (src) openLightbox({ imgSrc: src, caption: cap, linkUrl: src });
        return;
      }
    }

    const copyBtn = (e.target as Element).closest<HTMLElement>('.copy-code');
    if (copyBtn) {
      const code = copyBtn.closest('pre')?.querySelector('code')?.textContent || '';
      await nativeCopyText(code);
      haptic('confirm');
      copyBtn.textContent = '已复制 ✓';
      copyBtn.classList.add('done');
      setTimeout(() => {
        copyBtn.textContent = '复制';
        copyBtn.classList.remove('done');
      }, 1400);
      return;
    }
    const actCopy = (e.target as Element).closest('.act-copy');
    if (actCopy) {
      const msg = actCopy.closest<HTMLElement>('.msg');
      const text = msg.querySelector<HTMLElement>('.prose')?.innerText || '';
      await nativeCopyText(text);
      haptic('confirm');
      const label = actCopy.querySelector('.act-label');
      if (label) label.textContent = '已复制';
      actCopy.classList.add('done');
      setTimeout(() => {
        if (label) label.textContent = '复制';
        actCopy.classList.remove('done');
      }, 1400);
      return;
    }
    const actRegen = (e.target as Element).closest<HTMLElement>('.act-regen');
    if (actRegen) {
      const msg = actRegen.closest<HTMLElement>('.msg');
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
    const actEdit = (e.target as Element).closest<HTMLElement>('.act-edit');
    if (actEdit) {
      const msg = actEdit.closest<HTMLElement>('.msg');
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
    const bubble = (e.target as Element).closest<HTMLElement>('.msg.user .bubble');
    const id = bubble?.closest<HTMLElement>('.msg')?.dataset.id;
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



/* ============ 启动 ============ */
init();

/* ---------------- 访问令牌输入层 ---------------- */
(function initAuthGate() {
  const gate = document.getElementById('authGate');
  if (!gate) return;
  const input = document.getElementById('authTokenInput') as HTMLInputElement;
  const btn = document.getElementById('authTokenBtn') as HTMLButtonElement;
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
