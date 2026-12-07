/* 设置弹层、深度模式开关、断连恢复轮询。 */
import { errorMessage } from './errors.js';
import { state, els, LS } from './store.js';
import { api, toast } from './http.js';
import { notifyDeepComplete } from './notify.js';
import { pollSurface, stopAllSurfacePolls, syncSessionSurfaces } from './surfaces-client.js';
import { getDrafts } from './surface-drafts.js';
import { scrollToBottom } from './layout.js';
import { loadSessions, renderWelcome, renderMessages } from './chat-ui.js';
import { refreshSession, stopStreaming } from './composer.js';

export function fillSettingsForm() {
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
  if (els.autoCompactSelect) {
    const t = state.config.autoCompact ? Number(state.config.autoCompactThreshold || 256000) : 0;
    const valid = ['0', '128000', '256000', '512000'];
    els.autoCompactSelect.value = valid.includes(String(t)) ? String(t) : '256000';
  }
  if (els.embedBaseUrlInput) els.embedBaseUrlInput.value = state.config.embeddingBaseUrl || '';
  if (els.embedModelInput) els.embedModelInput.value = state.config.embeddingModel || '';
  if (els.embedApiKeyInput) {
    els.embedApiKeyInput.value = '';
    els.embedApiKeyInput.placeholder = state.config.hasEmbeddingKey
      ? `已保存 ${state.config.embeddingKeyHint}（留空则不修改）`
      : 'Embedding API Key（本机 Ollama 可留空）';
  }
  if (els.rerankBaseUrlInput) els.rerankBaseUrlInput.value = state.config.rerankBaseUrl || '';
  if (els.rerankModelInput) els.rerankModelInput.value = state.config.rerankModel || '';
  if (els.rerankApiKeyInput) {
    els.rerankApiKeyInput.value = '';
    els.rerankApiKeyInput.placeholder = state.config.hasRerankKey
      ? `已保存 ${state.config.rerankKeyHint}（留空则不修改）`
      : (state.config.rerankKeyReused
        ? '同域名自动复用 Embedding Key（留空即可）'
        : 'Rerank API Key（同域名留空自动复用）');
  }
  if (els.profileAutoExtractCheck) els.profileAutoExtractCheck.checked = state.config.profileAutoExtract !== false;
  if (els.agenticRecallCheck) els.agenticRecallCheck.checked = state.config.agenticRecall !== false;
  void refreshSearchStatusBadge();
  void loadProfileFactsForSettings();
  els.searchStatus.innerHTML =
    '联网搜索 / 阅读链接 / 文件解析都由 <code>api.deepseek.com</code> 服务端完成，' +
    '只支持 <code>deepseek-flash</code>；切到 <code>deepseek-v4-pro</code> 时自动停用。';
}

export async function refreshSearchStatusBadge() {
  const pill = els.embedStatusPill;
  const rrPill = els.rerankStatusPill;
  if (!pill && !rrPill) return;
  try {
    const st = await api('/api/search/status');
    const eng = st.engine === 'sqlite-fts5' ? 'SQLite FTS5' : 'File BM25';
    if (pill) {
      if (st.embeddingConfigured) {
        pill.textContent = `混合 Int8 · ${st.vectorizedChunks}/${st.totalChunks} 块`;
        pill.classList.add('is-hybrid');
      } else {
        pill.textContent = `${eng} · ${st.totalChunks} 块`;
        pill.classList.remove('is-hybrid');
      }
    }
    if (rrPill) {
      if (st.rerankConfigured) {
        rrPill.textContent = st.rerankKeyReused ? '精排已启用 · 复用 Key' : '精排已启用';
        rrPill.classList.add('is-hybrid');
      } else {
        rrPill.textContent = '未启用';
        rrPill.classList.remove('is-hybrid');
      }
    }
  } catch {
    if (pill) pill.textContent = '零配置 FTS5';
    if (rrPill) rrPill.textContent = '未启用';
  }
}

const PROFILE_CAT_NAMES: Record<string, string> = {
  preference: '偏好',
  equipment: '设备',
  habit: '习惯',
  constraint: '约束',
  identity: '身份',
  project: '项目',
};

function renderProfileFactsList(facts: import('../lib/types.js').UserProfileFact[]) {
  const listEl = els.profileFactsList;
  const pill = els.profileCountPill;
  if (pill) {
    pill.textContent = `${facts.length} 条画像`;
    pill.classList.toggle('is-hybrid', facts.length > 0);
  }
  if (!listEl) return;
  listEl.innerHTML = '';
  if (!facts.length) {
    const empty = document.createElement('div');
    empty.className = 'profile-empty';
    empty.textContent = '暂无长期画像。可手动添加偏好/设备/约束，或点上方按钮从近期对话提炼。';
    listEl.append(empty);
    return;
  }
  for (const f of facts) {
    const row = document.createElement('div');
    row.className = `profile-fact-row${f.pinned ? ' is-pinned' : ''}`;
    row.dataset.id = f.id;

    const tag = document.createElement('span');
    tag.className = 'profile-cat-tag';
    tag.textContent = PROFILE_CAT_NAMES[f.category] || '偏好';

    const txt = document.createElement('span');
    txt.className = 'profile-fact-text';
    txt.textContent = f.fact;

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = `profile-act-btn${f.pinned ? ' is-on' : ''}`;
    pinBtn.title = f.pinned ? '取消置顶' : '置顶（永远保送且不被自动覆盖）';
    pinBtn.textContent = f.pinned ? '★' : '☆';
    pinBtn.addEventListener('click', async () => {
      try {
        await api(`/api/profile/${encodeURIComponent(f.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ pinned: !f.pinned }),
        });
        await loadProfileFactsForSettings();
      } catch (err) {
        toast(errorMessage(err, '更新置顶状态失败'), true);
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'profile-act-btn is-del';
    delBtn.title = '删除这条画像';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async () => {
      try {
        await api(`/api/profile/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
        await loadProfileFactsForSettings();
        toast('已删除画像');
      } catch (err) {
        toast(errorMessage(err, '删除画像失败'), true);
      }
    });

    row.append(tag, txt, pinBtn, delBtn);
    listEl.append(row);
  }
}

export async function loadProfileFactsForSettings() {
  if (!els.profileFactsList && !els.profileCountPill) return;
  try {
    const res = await api('/api/profile');
    renderProfileFactsList(Array.isArray(res.facts) ? res.facts : []);
  } catch {
    renderProfileFactsList([]);
  }
}

export async function addProfileFactFromSettings() {
  const input = els.profileFactInput;
  const catSel = els.profileCatSelect;
  const btn = els.btnAddProfileFact;
  const text = input?.value.trim() || '';
  if (text.length < 2) {
    toast('请先输入至少 2 个字的画像内容', true);
    return;
  }
  if (btn) btn.disabled = true;
  try {
    await api('/api/profile', {
      method: 'POST',
      body: JSON.stringify({
        category: catSel?.value || 'preference',
        fact: text,
        pinned: true,
      }),
    });
    if (input) input.value = '';
    await loadProfileFactsForSettings();
    toast('已添加到长期画像并置顶');
  } catch (err) {
    toast(errorMessage(err, '添加画像失败'), true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

export async function extractProfileFromSettings() {
  const btn = els.btnExtractProfileRecent;
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '提炼中…';
  try {
    const payload = state.sessionId ? { sessionId: state.sessionId } : { limit: 5 };
    const r = await api('/api/profile/extract', { method: 'POST', body: JSON.stringify(payload) });
    await loadProfileFactsForSettings();
    toast(`画像提炼完成：新增 ${r.added || 0}、更新 ${r.updated || 0}（共 ${r.totalFacts || 0} 条）`);
  } catch (err) {
    toast(errorMessage(err, '提炼画像失败'), true);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

export async function testRerankFromSettings() {
  const btn = els.btnTestRerank;
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '测试中…';
  try {
    const payload: Record<string, string> = {};
    const baseUrl = els.rerankBaseUrlInput?.value.trim() || '';
    const apiKey = els.rerankApiKeyInput?.value.trim() || '';
    const model = els.rerankModelInput?.value.trim() || '';
    const embBaseUrl = els.embedBaseUrlInput?.value.trim() || '';
    const embApiKey = els.embedApiKeyInput?.value.trim() || '';
    if (baseUrl) payload.rerankBaseUrl = baseUrl;
    if (apiKey) payload.rerankApiKey = apiKey;
    if (model) payload.rerankModel = model;
    if (embBaseUrl) payload.embeddingBaseUrl = embBaseUrl;
    if (embApiKey) payload.embeddingApiKey = embApiKey;
    const r = await api('/api/test-rerank', { method: 'POST', body: JSON.stringify(payload) });
    toast(`Reranker 连通正常：${r.model}（${r.ms}ms${r.keyReused ? '，已复用 Embedding Key' : ''}）`);
  } catch (err) {
    toast(errorMessage(err, 'Reranker 测试失败'), true);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

export async function testEmbeddingFromSettings() {
  const btn = els.btnTestEmbed;
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '测试中…';
  try {
    const payload: Record<string, string> = {};
    const baseUrl = els.embedBaseUrlInput?.value.trim() || '';
    const apiKey = els.embedApiKeyInput?.value.trim() || '';
    const model = els.embedModelInput?.value.trim() || '';
    if (baseUrl) payload.embeddingBaseUrl = baseUrl;
    if (apiKey) payload.embeddingApiKey = apiKey;
    if (model) payload.embeddingModel = model;
    const r = await api('/api/test-embedding', { method: 'POST', body: JSON.stringify(payload) });
    toast(`Embedding 连通正常：${r.model}（${r.dim} 维，${r.ms}ms）`);
  } catch (err) {
    toast(errorMessage(err, 'Embedding 测试失败'), true);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

export async function reindexSearchFromSettings() {
  const btn = els.btnReindexSearch;
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '重建中…';
  try {
    const st = await api('/api/search/reindex', { method: 'POST', body: JSON.stringify({ force: true }) });
    toast(`搜索索引已重建（共 ${st.totalChunks} 块${st.embeddingConfigured ? '，向量后台补全中' : ''}）`);
    await refreshSearchStatusBadge();
  } catch (err) {
    toast(errorMessage(err, '索引重建失败'), true);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

export function openSettings() {
  els.app?.classList.remove('mobile-open');
  fillSettingsForm();
  // 提示词框按内容自适应，避免内容被裁掉
  requestAnimationFrame(() => {
    const ta = els.sysPromptInput;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight + 2, 340)}px`;
  });
  els.settingsModal.hidden = false;
  // 手机端不自动聚焦密码框，避免一进设置就弹软键盘把整页开关挡住
  if (!matchMedia('(pointer: coarse)').matches) {
    setTimeout(() => els.apiKeyInput.focus(), 60);
  }
}

export function closeSettings() {
  els.settingsModal.hidden = true;
}

export async function saveSettings() {
  const patch: {
    baseUrl?: string; webSearch: boolean; readUrl: boolean; thinking: boolean;
    safety: boolean; title: boolean; systemPrompt: string; apiKey?: string;
    autoCompact?: boolean; autoCompactThreshold?: number;
    embeddingBaseUrl?: string; embeddingApiKey?: string; embeddingModel?: string;
    rerankBaseUrl?: string; rerankApiKey?: string; rerankModel?: string;
    profileAutoExtract?: boolean; agenticRecall?: boolean;
  } = {
    baseUrl: els.baseUrlInput.value.trim() || undefined,
    webSearch: els.searchCheck.checked,
    readUrl: els.readUrlCheck.checked,
    thinking: els.thinkingCheck.checked,
    safety: els.safetyCheck.checked,
    title: els.titleCheck.checked,
    // 传空字符串表示清空系统提示词（不再用 || undefined 把空值吞掉）
    systemPrompt: els.sysPromptInput.value.trim(),
  };
  if (els.autoCompactSelect) {
    const threshold = Number(els.autoCompactSelect.value || 0);
    patch.autoCompact = threshold > 0;
    patch.autoCompactThreshold = threshold;
  }
  if (els.embedBaseUrlInput) patch.embeddingBaseUrl = els.embedBaseUrlInput.value.trim();
  if (els.embedModelInput) patch.embeddingModel = els.embedModelInput.value.trim();
  const embKey = els.embedApiKeyInput?.value.trim() || '';
  if (embKey) patch.embeddingApiKey = embKey;
  if (els.rerankBaseUrlInput) patch.rerankBaseUrl = els.rerankBaseUrlInput.value.trim();
  if (els.rerankModelInput) patch.rerankModel = els.rerankModelInput.value.trim();
  const rrKey = els.rerankApiKeyInput?.value.trim() || '';
  if (rrKey) patch.rerankApiKey = rrKey;
  if (els.profileAutoExtractCheck) patch.profileAutoExtract = els.profileAutoExtractCheck.checked;
  if (els.agenticRecallCheck) patch.agenticRecall = els.agenticRecallCheck.checked;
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
    toast(`保存失败：${errorMessage(err)}`, true);
  }
}

export function syncSearchBtn() {
  els.btnSearch.setAttribute('aria-pressed', String(!!state.useSearch));
  els.btnSearch.title = `联网搜索：${state.useSearch ? '开启' : '关闭'}`;
}

export function syncThinkBtn() {
  els.btnThink.setAttribute('aria-pressed', String(!!state.thinking));
  els.btnThink.title = `深度思考：${state.thinking ? '开启' : '关闭'}`;
}

/* 深度模式 UI: 开关态 + 互斥控件的显隐。
   深度=agent 自主执行,思考/联网/附件这些快速模式的旋钮都不适用。 */
export function syncDeepUI() {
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
export function trackDeepRun(sessionId: string) {
  untrackDeepRun();
  const t0 = Date.now();
  state.deepPoll = window.setInterval(async () => {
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
          const prevCount = state.messages.length;
          state.messages = session.messages || [];
          state.branches = session.branches || {};
          syncSessionSurfaces(surfaces);
          renderMessages();
          scrollToBottom(true);
          loadSessions();
          const last = state.messages[state.messages.length - 1];
          if (state.messages.length > prevCount && last?.role === 'assistant') {
            notifyDeepComplete({
              title: session.title,
              body: last.content,
              sessionId,
              fromPoll: true,
            });
          }
        }
        return;
      }
      // 进行中: hint 区报告进度
      const secs = Math.floor((Date.now() - (session.deepRunning.startedAt || t0)) / 1000);
      const tools = session.deepRunning.tools?.length || 0;
      const mm = String(Math.floor(secs / 60));
      const ss = String(secs % 60).padStart(2, '0');
      els.hintText.textContent = session.deepRunning.recovering
        ? `服务重启后正在从 Hermes 找回结果 ${mm}:${ss}…`
        : `深度任务执行中 ${mm}:${ss}${tools ? ` · 已用工具×${tools}` : ''}（可锁屏等待）`;
    } catch {
      /* 网络抖动时下一轮再试 */
    }
  }, 4000);
}

export function untrackDeepRun() {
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
  const reconcileSid = state.sessionId;   // await 期间可能切会话——返回后必须重新校验
  // 工作台动作：回到前台立刻对账一次（排队/执行中的动作不靠后台 timer）
  for (const surfaceId of [...state.surfacePolls.keys()]) pollSurface(surfaceId);
  if (!state.deepLocked) return;
  try {
    const { session, surfaces } = await api(`/api/sessions/${state.sessionId}`);
    // await 期间用户切了会话——这份旧会话数据不得覆盖当前视图
    if (state.sessionId !== reconcileSid) return;
    state.hermesGen = session.hermesGen || 0;
    if (session.deepRunning) {
      if (!state.deepPoll) {
        if (state.streaming) stopStreaming(); // 僵尸流→abort 路径自动转追踪;活流也可弃,无损失
        else trackDeepRun(state.sessionId);
      }
      return;
    }
    // 服务器已完工: streaming 卡死说明完工事件在锁屏期间错过了,以服务器真相重渲染
    untrackDeepRun();
    // 先把僵尸流作废再 abort——否则它的 finally 会在覆盖之后把半截残影
    // 重新 push 进服务器真相,消息树多出一条不存在的回答
    state.streamToken += 1;
    if (state.streaming) stopStreaming();
    const next = session.messages || [];
    // 回前台不等于用户想回到最新：正在往上翻的时候整树重画 + 强制滚底
    // 等于把阅读位置抢走。先判「内容真的变了没有」，再判「刚才在不在底部」。
    const changed = JSON.stringify(next) !== JSON.stringify(state.messages);
    const wasAtBottom = els.scroll.scrollTop + els.scroll.clientHeight >= els.scroll.scrollHeight - 8;
    const keepY = els.scroll.scrollTop;
    const ownerStream = state.streamToken;
    state.messages = next;
    state.branches = session.branches || {};
    syncSessionSurfaces(surfaces);
    if (changed) {
      renderMessages();
      if (wasAtBottom) scrollToBottom(true);
      else els.scroll.scrollTop = keepY;
      const last = next[next.length - 1];
      if (last?.role === 'assistant') toast('深度任务已完成，已加载最新结果');
    } else {
      // 消息没变、工作台快照可能变了：只把新快照灌进已经挂着的视图
      for (const [surfaceId, view] of state.surfaceViews) {
        const snap = state.surfaces.get(surfaceId);
        if (snap && state.streamToken === ownerStream) view.update(snap, getDrafts(surfaceId));
      }
    }
    els.hintText.textContent = '内容由 AI 生成，请注意核实';
    loadSessions();
  } catch { /* 网络还没恢复,下次进前台再对账 */ }
});
