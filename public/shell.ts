/* 设置弹层、深度模式开关、断连恢复轮询。 */
import { errorMessage } from './errors.js';
import { state, els, LS } from './store.js';
import { api, toast } from './http.js';
import { confirmDialog } from './confirm-ui.js';
import { escapeHtml } from './markdown.js';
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
  if (els.embedDimSelect) {
    const dim = Number(state.config.embeddingDimension || 0);
    const validDims = ['0', '512', '1024', '2048', '2560'];
    els.embedDimSelect.value = validDims.includes(String(dim)) ? String(dim) : '0';
  }
  syncPresetHighlight();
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
  if (els.structAutoExtractCheck) els.structAutoExtractCheck.checked = state.config.structAutoExtract !== false;
  void refreshSearchStatusBadge();
  void refreshLearnerStudio();
  els.searchStatus.innerHTML =
    '联网搜索 / 阅读链接 / 文件解析都由 <code>api.deepseek.com</code> 服务端完成，' +
    '只支持 <code>deepseek-flash</code>；切到 <code>deepseek-v4-pro</code> 时自动停用。';
}

function syncPresetHighlight() {
  if (!els.embedPresets) return;
  const u = (els.embedBaseUrlInput?.value || '').trim().toLowerCase();
  const m = (els.embedModelInput?.value || '').trim().toLowerCase();
  const active = u.includes('siliconflow') && m.includes('qwen3-vl')
    ? 'sf-qwen3-vl'
    : (u.includes('dashscope') && m.includes('qwen3-vl')
      ? 'ds-qwen3-vl'
      : (u.includes('11434') ? 'ollama' : ''));
  for (const btn of els.embedPresets.querySelectorAll<HTMLButtonElement>('[data-preset]')) {
    btn.classList.toggle('is-active', btn.dataset.preset === active);
  }
}

export function applyEmbedPreset(presetId: string) {
  if (presetId === 'sf-qwen3-vl') {
    if (els.embedBaseUrlInput) els.embedBaseUrlInput.value = 'https://api.siliconflow.cn/v1';
    if (els.embedModelInput) els.embedModelInput.value = 'Qwen/Qwen3-VL-Embedding-8B';
    if (els.embedDimSelect) els.embedDimSelect.value = '1024';
    if (els.rerankBaseUrlInput) els.rerankBaseUrlInput.value = 'https://api.siliconflow.cn/v1';
    if (els.rerankModelInput) els.rerankModelInput.value = 'Qwen/Qwen3-VL-Reranker-8B';
    toast('已填入硅基流动 Qwen3-VL 多模态基座（可直接复用原有 Key，记得点保存）');
  } else if (presetId === 'ds-qwen3-vl') {
    if (els.embedBaseUrlInput) els.embedBaseUrlInput.value = 'https://dashscope.aliyuncs.com';
    if (els.embedModelInput) els.embedModelInput.value = 'qwen3-vl-embedding';
    if (els.embedDimSelect) els.embedDimSelect.value = '1024';
    if (els.rerankBaseUrlInput) els.rerankBaseUrlInput.value = 'https://dashscope.aliyuncs.com';
    if (els.rerankModelInput) els.rerankModelInput.value = 'qwen3-vl-rerank';
    toast('已填入阿里云百炼 Qwen3-VL 原生多模态基座（填好百炼 Key 后点保存）');
  } else if (presetId === 'ollama') {
    if (els.embedBaseUrlInput) els.embedBaseUrlInput.value = 'http://127.0.0.1:11434/v1';
    if (els.embedModelInput) els.embedModelInput.value = 'bge-m3';
    if (els.embedDimSelect) els.embedDimSelect.value = '0';
    toast('已填入本机 Ollama 地址（免 Key，记得点保存）');
  }
  syncPresetHighlight();
}

export async function refreshSearchStatusBadge() {
  const pill = els.embedStatusPill;
  const rrPill = els.rerankStatusPill;
  const stPill = els.structIndexPill;
  if (!pill && !rrPill && !stPill) return;
  try {
    const st = await api('/api/search/status');
    if (pill) {
      if (st.embeddingConfigured) {
        const prefix = st.multimodalEmbedding ? '多模态视觉 Int8' : '混合 Int8';
        pill.textContent = `${prefix} · ${st.embeddedChunks ?? 0}/${st.totalChunks ?? 0} 块`;
        pill.classList.add('is-hybrid');
      } else {
        pill.textContent = `SQLite FTS5 · ${st.totalChunks ?? 0} 块`;
        pill.classList.remove('is-hybrid');
      }
    }
    if (rrPill) {
      if (st.rerankConfigured) {
        const prefix = st.multimodalRerank ? '多模态精排已启用' : '精排已启用';
        rrPill.textContent = (st.rerankKeyReused || state.config?.rerankKeyReused)
          ? `${prefix} · 复用 Key`
          : prefix;
        rrPill.classList.add('is-hybrid');
      } else {
        rrPill.textContent = '未启用';
        rrPill.classList.remove('is-hybrid');
      }
    }
    if (stPill) {
      const trig = Number(st.triggerRows || 0);
      const ent = Number(st.entityRows || 0);
      const pend = Number(st.pendingExtractBlocks || 0);
      stPill.textContent = pend > 0
        ? `${trig} 触发 · ${ent} 实体（待提 ${pend}）`
        : `${trig} 触发 · ${ent} 实体`;
      stPill.classList.toggle('is-hybrid', trig > 0 || ent > 0);
    }
  } catch {
    if (pill) pill.textContent = '零配置 FTS5';
    if (rrPill) rrPill.textContent = '未启用';
  }
}

function renderLearnerStudioHtml(st: import('../lib/types.js').LearnerStatus): string {
  const n = st.labeledCount || 0;
  const tier = st.tier || 0;
  const pctL1 = Math.min(100, Math.round((n / 20) * 100));
  const pctL2 = n <= 20 ? 0 : Math.min(100, Math.round(((n - 20) / 280) * 100));
  const progressText = n < 20
    ? `再评 ${20 - n} 条解锁 L1 贝叶斯线性头（当前第 0 层效用与正负原型即时生效）`
    : (n < 300
      ? `已达 L1 样本量（再评 ${300 - n} 条解锁 L2 残差 MLP 擂台）`
      : '已解锁全部三阶持续学习与擂台晋级机制');

  const bm = st.baselineMetrics;
  const lm = st.learnedMetrics;
  const fmtMetric = (v: number | null | undefined) => (typeof v === 'number' ? v.toFixed(3) : '—');
  const fmtDelta = (a?: number | null, b?: number | null) => {
    if (typeof a !== 'number' || typeof b !== 'number') return '';
    const d = b - a;
    const sign = d >= 0 ? '+' : '';
    const cls = d > 0.005 ? 'is-up' : (d < -0.005 ? 'is-down' : '');
    return `<span class="lr-delta ${cls}">${sign}${d.toFixed(3)}</span>`;
  };
  const activeMetrics = st.promoted && lm ? lm : (lm || bm);
  const cmTotal = activeMetrics ? Math.max(1, activeMetrics.tp + activeMetrics.fp + activeMetrics.fn + activeMetrics.tn) : 1;
  const alphaCell = (v: number) => Math.max(0.08, Math.min(0.42, 0.08 + (v / cmTotal) * 0.65)).toFixed(2);
  const tprText = activeMetrics ? `${Math.round(activeMetrics.tpr * 100)}%` : '—';
  const rescuePct = `${Math.round((st.toolRescueRate || 0) * 100)}%`;

  const gateNote = st.promoted
    ? `门禁已通过 · 残差权重 α=${st.alpha.toFixed(2)} · 注入门限 τ=${st.gateThreshold.toFixed(2)}`
    : (st.rejectReason
      ? escapeHtml(st.rejectReason)
      : (n < 20
        ? '冷启动保护中：满 20 条标注后自动切分时序留出集并执行首次评估'
        : '等待下一次双类样本评估（可点击下方「立即重训评估」）'));

  return `
    <div class="learner-stepper" aria-label="三阶持续学习进度">
      <div class="ls-step ${tier >= 0 ? 'is-reached' : ''} ${tier === 0 ? 'is-current' : ''}">
        <span class="ls-dot"></span>
        <span class="ls-name">L0 效用原型</span>
        <span class="ls-req">1+</span>
      </div>
      <div class="ls-bar"><span style="width:${pctL1}%"></span></div>
      <div class="ls-step ${tier >= 1 ? 'is-reached' : ''} ${tier === 1 ? 'is-current' : ''}">
        <span class="ls-dot"></span>
        <span class="ls-name">L1 贝叶斯线性</span>
        <span class="ls-req">20+</span>
      </div>
      <div class="ls-bar"><span style="width:${pctL2}%"></span></div>
      <div class="ls-step ${tier >= 2 ? 'is-reached' : ''} ${tier === 2 ? 'is-current' : ''}">
        <span class="ls-dot"></span>
        <span class="ls-name">L2 残差 MLP</span>
        <span class="ls-req">300+</span>
      </div>
    </div>
    <div class="learner-progress-note">${escapeHtml(progressText)}</div>
    <div class="learner-kpis">
      <div class="lr-kpi">
        <span class="lr-kpi-lbl">已标注样本</span>
        <strong class="lr-kpi-val">${n}</strong>
        <span class="lr-kpi-sub">👍 ${st.posCount} · 👎 ${st.negCount}${st.toolRescueCount ? ` · 补捞 ${st.toolRescueCount}` : ''}${st.outdatedCount ? ` · 过时 ${st.outdatedCount}` : ''}</span>
      </div>
      <div class="lr-kpi">
        <span class="lr-kpi-lbl">排序 AUC</span>
        <strong class="lr-kpi-val">${fmtMetric(lm?.auc ?? bm?.auc)} ${fmtDelta(bm?.auc, lm?.auc)}</strong>
        <span class="lr-kpi-sub">基线 ${fmtMetric(bm?.auc)}</span>
      </div>
      <div class="lr-kpi">
        <span class="lr-kpi-lbl">对角矩阵 MCC</span>
        <strong class="lr-kpi-val">${fmtMetric(lm?.mcc ?? bm?.mcc)} ${fmtDelta(bm?.mcc, lm?.mcc)}</strong>
        <span class="lr-kpi-sub">基线 ${fmtMetric(bm?.mcc)}</span>
      </div>
      <div class="lr-kpi">
        <span class="lr-kpi-lbl">召回保底 TPR</span>
        <strong class="lr-kpi-val">${tprText}</strong>
        <span class="lr-kpi-sub">工具救场率 ${rescuePct}</span>
      </div>
    </div>
    ${activeMetrics ? `
    <div class="learner-cm-wrap">
      <div class="learner-cm-head">
        <span>留出集 2×2 混淆矩阵</span>
        <span class="learner-cm-sub">理想状态收敛为左上/右下对角矩阵</span>
      </div>
      <div class="learner-cm">
        <div class="cm-cell is-diag" style="--cell-a:${alphaCell(activeMetrics.tp)}">
          <span class="cm-tag">TP · 召回且有用</span>
          <strong>${activeMetrics.tp}</strong>
        </div>
        <div class="cm-cell is-off" style="--cell-a:${alphaCell(activeMetrics.fp)}">
          <span class="cm-tag">FP · 召回但无用</span>
          <strong>${activeMetrics.fp}</strong>
        </div>
        <div class="cm-cell is-off" style="--cell-a:${alphaCell(activeMetrics.fn)}">
          <span class="cm-tag">FN · 漏召回</span>
          <strong>${activeMetrics.fn}</strong>
        </div>
        <div class="cm-cell is-diag" style="--cell-a:${alphaCell(activeMetrics.tn)}">
          <span class="cm-tag">TN · 正确拦截</span>
          <strong>${activeMetrics.tn}</strong>
        </div>
      </div>
    </div>` : ''}
    <div class="learner-gate-note ${st.promoted ? 'is-ok' : ''}">${gateNote}</div>
  `;
}

export async function refreshLearnerStudio() {
  const pill = els.learnerModelPill;
  const body = els.learnerStudioBody;
  if (!pill && !body) return;
  try {
    const st = (await api('/api/memory/learner')) as import('../lib/types.js').LearnerStatus;
    if (pill) {
      const label = st.activeModel === 'residual_mlp'
        ? 'L2 残差 MLP · 已生效'
        : (st.activeModel === 'linear_bayes'
          ? 'L1 贝叶斯线性 · 已生效'
          : `L0 效用原型 · ${st.labeledCount} 条`);
      pill.textContent = label;
      pill.classList.toggle('is-hybrid', st.promoted);
    }
    if (body) body.innerHTML = renderLearnerStudioHtml(st);
  } catch {
    if (pill) pill.textContent = 'L0 效用原型';
  }
}

export async function trainLearnerFromSettings() {
  const btn = els.btnTrainLearner;
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '训练评估中…';
  try {
    const st = (await api('/api/memory/learner/train', { method: 'POST', body: '{}' })) as import('../lib/types.js').LearnerStatus;
    await refreshLearnerStudio();
    if (st.labeledCount < 20) {
      toast(`当前仅 ${st.labeledCount} 条有效标注，满 20 条后可训练 L1 贝叶斯线性头`);
    } else if (st.promoted) {
      const name = st.activeModel === 'residual_mlp' ? 'L2 残差 MLP' : 'L1 贝叶斯线性头';
      toast(`${name} 已通过双门禁上线（AUC ${st.learnedMetrics?.auc.toFixed(3)} · MCC ${st.learnedMetrics?.mcc.toFixed(3)}）`);
    } else {
      toast(st.rejectReason || '验证集未超过基线，已保持原权重');
    }
  } catch (err) {
    toast(errorMessage(err, '训练评估失败'), true);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

export async function resetLearnerFromSettings() {
  const ok = await confirmDialog({
    title: '重置旁路学习权重？',
    message: '仅清空已训练的线性/神经网络旁路权重并退回纯 v2 基线；你之前点过的全部 👍/👎 历史标注都会完整保留，随时可重新训练。',
    confirmLabel: '重置权重',
  });
  if (!ok) return;
  try {
    await api('/api/memory/learner/reset', { method: 'POST', body: '{}' });
    await refreshLearnerStudio();
    toast('已重置为纯 v2 基线（历史标注已保留）');
  } catch (err) {
    toast(errorMessage(err, '重置失败'), true);
  }
}

export async function extractStructFromSettings() {
  const btn = els.btnExtractStructNow;
  if (!btn) return;
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '提取中…';
  try {
    const payload = state.sessionId ? { sessionId: state.sessionId, limit: 12 } : { limit: 12 };
    const r = await api('/api/memory/extract', { method: 'POST', body: JSON.stringify(payload) });
    await refreshSearchStatusBadge();
    toast(`提取完成：处理 ${r.processed || 0} 块（跳过 ${r.skipped || 0}），新增 ${r.triggersAdded || 0} 触发 / ${r.entitiesAdded || 0} 实体`);
  } catch (err) {
    toast(errorMessage(err, '结构化提取失败'), true);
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
    toast(`Reranker 连通正常：${r.model}（${r.ms}ms${r.multimodal ? ' · 支持视觉' : ''}${r.keyReused ? '，已复用 Embedding Key' : ''}）`);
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
    const payload: Record<string, string | number> = {};
    const baseUrl = els.embedBaseUrlInput?.value.trim() || '';
    const apiKey = els.embedApiKeyInput?.value.trim() || '';
    const model = els.embedModelInput?.value.trim() || '';
    const dim = Number(els.embedDimSelect?.value || 0);
    if (baseUrl) payload.embeddingBaseUrl = baseUrl;
    if (apiKey) payload.embeddingApiKey = apiKey;
    if (model) payload.embeddingModel = model;
    if (dim > 0) payload.embeddingDimension = dim;
    const r = await api('/api/test-embedding', { method: 'POST', body: JSON.stringify(payload) });
    toast(`Embedding 连通正常：${r.model}（${r.dim} 维${r.multimodal ? ' · 支持视觉' : ''}，${r.ms}ms）`);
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

let settingsTabsBound = false;
function ensureSettingsTabs() {
  if (settingsTabsBound) return;
  const nav = document.getElementById('settingsNav');
  if (!nav) return;
  settingsTabsBound = true;
  nav.addEventListener('click', (e) => {
    const btn = (e.target as Element | null)?.closest<HTMLButtonElement>('[data-settings-tab]');
    if (!btn) return;
    const target = btn.dataset.settingsTab;
    if (!target) return;
    for (const tab of nav.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')) {
      const on = tab.dataset.settingsTab === target;
      tab.classList.toggle('is-active', on);
      tab.setAttribute('aria-selected', String(on));
    }
    btn.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    const modal = els.settingsModal;
    for (const pane of modal.querySelectorAll<HTMLElement>('[data-settings-pane]')) {
      const on = pane.dataset.settingsPane === target;
      pane.hidden = !on;
      pane.classList.toggle('is-active', on);
    }
  });
}

export function openSettings() {
  ensureSettingsTabs();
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
    embeddingBaseUrl?: string; embeddingApiKey?: string; embeddingModel?: string; embeddingDimension?: number;
    rerankBaseUrl?: string; rerankApiKey?: string; rerankModel?: string;
    structAutoExtract?: boolean;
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
  if (els.embedDimSelect) patch.embeddingDimension = Number(els.embedDimSelect.value || 0);
  const embKey = els.embedApiKeyInput?.value.trim() || '';
  if (embKey) patch.embeddingApiKey = embKey;
  if (els.rerankBaseUrlInput) patch.rerankBaseUrl = els.rerankBaseUrlInput.value.trim();
  if (els.rerankModelInput) patch.rerankModel = els.rerankModelInput.value.trim();
  const rrKey = els.rerankApiKeyInput?.value.trim() || '';
  if (rrKey) patch.rerankApiKey = rrKey;
  if (els.structAutoExtractCheck) patch.structAutoExtract = els.structAutoExtractCheck.checked;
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

/* 对话 / 任务双模式 UI：分段切换器状态 + 互斥控件显隐 + 欢迎页联动。
   任务模式=agent 在服务端自主执行，思考/联网/附件这些快速对话旋钮均隐藏。 */
export function syncDeepUI() {
  const on = state.deepLocked || state.deepMode;
  document.body.classList.toggle('is-task-mode', on);
  els.modeSwitch?.classList.toggle('is-task', on);
  els.modeSwitch?.classList.toggle('is-locked', state.deepLocked);

  els.btnChatMode?.setAttribute('aria-pressed', String(!on));
  els.btnChatMode?.classList.toggle('is-active', !on);
  els.btnChatMode?.classList.toggle('is-locked', state.deepLocked);
  if (els.btnChatMode) {
    els.btnChatMode.title = state.deepLocked
      ? '当前会话已锁定为任务线程，新建对话可切回对话模式'
      : '对话模式：日常问答、联网查证与深度思考';
  }

  els.btnDeep?.setAttribute('aria-pressed', String(on));
  els.btnDeep?.classList.toggle('is-active', on);
  if (els.btnDeep) {
    els.btnDeep.classList.toggle('locked', state.deepLocked);
    els.btnDeep.title = state.deepLocked
      ? '当前会话已锁定为任务模式（线性执行，新建对话可切回对话模式）'
      : '任务模式：交给 agent 在服务器端自主执行（写代码/跑命令/操作浏览器/生成工作台），分钟级，可锁屏等待';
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
    els.input.placeholder = on ? '描述一个复杂任务，Kova 会在后台自主执行到底…' : '给 Kova 发消息…';
  }

  // 空会话停留在欢迎页时，切换对话 / 任务同步刷新欢迎语与专属建议卡片
  const welcome = els.messages?.querySelector<HTMLElement>('.welcome');
  if (welcome && !state.messages.length) {
    const prevMode = welcome.dataset.mode === 'task';
    if (prevMode !== on) renderWelcome();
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
