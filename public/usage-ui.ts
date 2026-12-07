/* Token 用量统计弹窗与输入框底栏上下文水位计。 */
import { errorMessage } from './errors.js';
import { state, els, el } from './store.js';
import { api, toast } from './http.js';
import { openSession } from './chat-ui.js';
import type { ContextBudget, Usage } from '../lib/types.js';

const SOURCE_LABELS: Record<string, string> = {
  fast: '快速对话',
  deep: '深度任务',
  gui: '工作台编译',
  compact: '记忆压缩',
  action: '工作台动作',
};

export function fmtTokens(n: number | null | undefined): string {
  const v = Math.max(0, Math.round(Number(n) || 0));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2).replace(/\.00$/, '')}M`;
  if (v >= 10_000) return `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (v >= 1_000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

export function fmtCostCny(v: number | null | undefined): string {
  const n = Number(v) || 0;
  if (n <= 0) return '¥0.00';
  if (n < 0.01) return `¥${n.toFixed(4)}`;
  return `¥${n.toFixed(2)}`;
}

export function formatMsgUsageText(usage?: Partial<Usage> | null): string {
  if (!usage || (!usage.prompt_tokens && !usage.completion_tokens)) return '';
  const prompt = usage.prompt_tokens || 0;
  const completion = usage.completion_tokens || 0;
  const bits = [`↓${fmtTokens(prompt)}`, `↑${fmtTokens(completion)}`];
  if (usage.reasoning_tokens) bits.push(`思 ${fmtTokens(usage.reasoning_tokens)}`);
  const hit = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
  if (prompt > 0 && hit > 0) {
    const pct = Math.round((hit / prompt) * 100);
    bits.push(`缓存 ${pct}%`);
  }
  return bits.join(' · ');
}

/** 更新底栏上下文水位按钮 */
export function renderContextMeter(budget: ContextBudget | null = state.contextBudget) {
  const btn = els.btnContextMeter;
  if (!btn) return;
  if (!budget || (!budget.usedTokens && !state.sessionId)) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  btn.classList.toggle('is-warn', budget.level === 'warn');
  btn.classList.toggle('is-high', budget.level === 'high');

  const fill = btn.querySelector<HTMLElement>('.ctx-meter-fill');
  const label = btn.querySelector<HTMLElement>('.ctx-meter-label');
  const pctWindow = budget.contextWindow > 0 ? Math.min(100, (budget.usedTokens / budget.contextWindow) * 100) : 0;
  const pctDisplay = pctWindow > 0 && pctWindow < 1 ? '<1%' : `${Math.round(pctWindow)}%`;
  const barPct = budget.autoCompactEnabled && budget.thresholdTokens > 0
    ? Math.min(100, (budget.usedTokens / budget.thresholdTokens) * 100)
    : pctWindow;
  if (fill) fill.style.width = `${Math.max(budget.usedTokens > 0 ? 4 : 0, Math.round(barPct))}%`;
  if (label) {
    label.textContent = `${fmtTokens(budget.usedTokens)} / ${fmtTokens(budget.contextWindow)} · ${pctDisplay}`;
  }
  const threshLine = budget.autoCompactEnabled
    ? `自动压缩阈值：${fmtTokens(budget.thresholdTokens)} tokens`
    : '自动压缩：已关闭';
  const compactLine = budget.compactedCount > 0
    ? `\n已压缩 ${budget.compactedCount} 条较早消息（节省 ~${fmtTokens(budget.savedTokens)}）`
    : '';
  btn.title = `当前分支上下文约 ${budget.usedTokens.toLocaleString()} / ${budget.contextWindow.toLocaleString()} tokens（${budget.measured ? '上游实测锚定' : '本地估算'}）\n${threshLine}${compactLine}\n点击查看完整 Token 用量统计`;
}

let currentRange: 'today' | '7d' | '30d' | 'all' = '7d';

export function openUsageModal() {
  if (!els.usageModal) return;
  els.usageModal.hidden = false;
  void loadUsageStats(currentRange);
}

export function closeUsageModal() {
  if (els.usageModal) els.usageModal.hidden = true;
}

export function bindUsageUi() {
  els.btnUsage?.addEventListener('click', () => {
    els.app?.classList.remove('mobile-open');
    openUsageModal();
  });
  els.btnContextMeter?.addEventListener('click', openUsageModal);
  els.btnCloseUsage?.addEventListener('click', closeUsageModal);
  els.usageModal?.addEventListener('click', (e) => {
    if (e.target === els.usageModal) closeUsageModal();
  });
  els.usageRanges?.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLButtonElement>('[data-range]');
    if (!btn) return;
    const r = btn.dataset.range as 'today' | '7d' | '30d' | 'all';
    if (!r) return;
    currentRange = r;
    els.usageRanges?.querySelectorAll('.usage-range-btn').forEach((b) => {
      b.classList.toggle('is-active', b === btn);
    });
    void loadUsageStats(r);
  });
}

async function loadUsageStats(range: 'today' | '7d' | '30d' | 'all') {
  const body = els.usageModalBody;
  if (!body) return;
  body.innerHTML = '<div class="usage-loading">正在统计 Token 用量…</div>';
  try {
    const qs = new URLSearchParams({ range });
    if (state.sessionId) qs.set('sessionId', state.sessionId);
    const data = await api(`/api/usage/stats?${qs.toString()}`);
    if (data.contextBudget) {
      state.contextBudget = data.contextBudget;
      renderContextMeter(data.contextBudget);
    }
    renderUsageDashboard(body, data);
  } catch (err) {
    body.innerHTML = `<div class="usage-empty">加载用量统计失败：${errorMessage(err)}</div>`;
    toast(`读取用量失败：${errorMessage(err)}`, true);
  }
}

function renderUsageDashboard(container: HTMLElement, data: any) {
  container.innerHTML = '';
  const totals = data.totals || {};

  // 1. 4 个核心 KPI 卡
  const kpis = el('div', 'usage-kpis');
  const cards: [string, string, string][] = [
    ['总消耗 Tokens', fmtTokens(totals.totalTokens), `${totals.calls || 0} 次调用`],
    ['输入 / 输出', `${fmtTokens(totals.promptTokens)} / ${fmtTokens(totals.completionTokens)}`, totals.reasoningTokens ? `含思考 ${fmtTokens(totals.reasoningTokens)}` : '含系统与历史上下文'],
    ['前缀缓存命中率', `${Math.round((totals.cacheHitRate || 0) * 100)}%`, `命中 ${fmtTokens(totals.cacheHitTokens)} · 未命中 ${fmtTokens(totals.cacheMissTokens)}`],
    ['参考估算费用', fmtCostCny(totals.estimatedCostCny), '按公开单价估算，仅供参考'],
  ];
  for (const [label, value, sub] of cards) {
    const card = el('div', 'usage-kpi');
    card.append(el('div', 'usage-kpi-label', label));
    card.append(el('div', 'usage-kpi-val', value));
    card.append(el('div', 'usage-kpi-sub', sub));
    kpis.append(card);
  }
  container.append(kpis);

  // 2. 当前会话上下文水位卡（仅在打开会话时显示）
  if (data.contextBudget && state.sessionId) {
    const b: ContextBudget = data.contextBudget;
    const sessSec = el('section', 'usage-section');
    const head = el('div', 'usage-section-head');
    head.append(el('h3', '', '当前对话上下文水位'));
    const pct = b.contextWindow > 0 ? ((b.usedTokens / b.contextWindow) * 100).toFixed(b.usedTokens < 10_000 ? 2 : 1) : '0';
    head.append(el('span', 'usage-section-meta', `${fmtTokens(b.usedTokens)} / ${fmtTokens(b.contextWindow)}（${pct}%）`));
    sessSec.append(head);

    const track = el('div', 'usage-bar-track');
    const fill = el('div', `usage-bar-fill${b.level === 'high' ? ' is-high' : b.level === 'warn' ? ' is-warn' : ''}`);
    const fillPct = b.contextWindow > 0 ? Math.min(100, Math.max(b.usedTokens > 0 ? 2 : 0, (b.usedTokens / b.contextWindow) * 100)) : 0;
    fill.style.width = `${fillPct}%`;
    track.append(fill);
    if (b.autoCompactEnabled && b.thresholdTokens > 0 && b.contextWindow > 0) {
      const marker = el('span', 'usage-bar-marker');
      marker.style.left = `${Math.min(98, (b.thresholdTokens / b.contextWindow) * 100)}%`;
      marker.title = `自动压缩阈值：${fmtTokens(b.thresholdTokens)}`;
      track.append(marker);
    }
    sessSec.append(track);

    const sessSum = data.sessionSummary;
    const metaBits = [
      b.autoCompactEnabled ? `自动压缩阈值 ${fmtTokens(b.thresholdTokens)}` : '自动压缩已关闭',
      `当前未压缩消息 ${b.uncompactedMessages} 条`,
    ];
    if (sessSum && sessSum.totalTokens > 0) {
      metaBits.push(`本会话累计 ${fmtTokens(sessSum.totalTokens)} tokens（${fmtCostCny(sessSum.estimatedCostCny)}）`);
    }
    sessSec.append(el('div', 'usage-note', metaBits.join(' · ')));
    container.append(sessSec);
  }

  // 3. 每日趋势 SVG 柱状图
  const series: { day: string; promptTokens: number; completionTokens: number; totalTokens: number; calls: number }[] = data.dailySeries || [];
  if (series.length) {
    const sec = el('section', 'usage-section');
    const head = el('div', 'usage-section-head');
    head.append(el('h3', '', '每日 Token 趋势'));
    head.append(el('span', 'usage-section-meta', `${series.length} 天`));
    sec.append(head);
    sec.append(buildDailySvg(series));
    container.append(sec);
  }

  // 4. 按调用通道与按模型拆分
  const split = el('div', 'usage-split');
  split.append(buildBreakdownSection('按调用通道', (data.bySource || []).map((x: any) => ({
    label: SOURCE_LABELS[x.source] || x.source,
    total: x.totalTokens,
    sub: `${x.calls} 次 · ${fmtCostCny(x.estimatedCostCny)}`,
  }))));
  split.append(buildBreakdownSection('按模型分布', (data.byModel || []).map((x: any) => ({
    label: x.model,
    total: x.totalTokens,
    sub: `缓存 ${Math.round((x.cacheHitRate || 0) * 100)}% · ${fmtCostCny(x.estimatedCostCny)}`,
  }))));
  container.append(split);

  // 5. 消耗排行对话
  const top: any[] = data.topSessions || [];
  if (top.length) {
    const sec = el('section', 'usage-section');
    sec.append(el('h3', 'usage-section-title', '消耗最高对话'));
    const list = el('div', 'usage-top-list');
    for (const s of top) {
      const row = el('button', `usage-top-row${s.alive ? '' : ' is-dead'}`);
      row.type = 'button';
      row.disabled = !s.alive;
      row.append(el('span', 'usage-top-title', s.title));
      row.append(el('span', 'usage-top-val', `${fmtTokens(s.totalTokens)} · ${fmtCostCny(s.estimatedCostCny)}`));
      if (s.alive) {
        row.addEventListener('click', () => {
          closeUsageModal();
          void openSession(s.sessionId);
        });
      }
      list.append(row);
    }
    sec.append(list);
    container.append(sec);
  }

  if (!totals.calls) {
    container.append(el('div', 'usage-empty', '该时间范围内还没有记录到 Token 用量。发送任意消息后会自动开始累计。'));
  }
}

function buildDailySvg(series: { day: string; promptTokens: number; completionTokens: number; totalTokens: number; calls: number }[]): HTMLElement {
  const wrap = el('div', 'usage-chart-wrap');
  const maxVal = Math.max(1, ...series.map((d) => d.totalTokens));
  const W = 480;
  const H = 112;
  const padB = 20;
  const plotH = H - padB - 6;
  const step = W / Math.max(1, series.length);
  const barW = Math.max(6, Math.min(28, step * 0.62));
  const labelStride = series.length > 12 ? Math.ceil(series.length / 6) : 1;

  const rects: string[] = [];
  const labels: string[] = [];
  series.forEach((d, idx) => {
    const cx = idx * step + step / 2;
    const x = cx - barW / 2;
    const totalH = d.totalTokens > 0 ? Math.max(3, (d.totalTokens / maxVal) * plotH) : 0;
    const compH = d.totalTokens > 0 ? Math.round((d.completionTokens / d.totalTokens) * totalH) : 0;
    const promptH = Math.max(0, totalH - compH);
    const yPrompt = 6 + plotH - totalH;
    const yComp = yPrompt + promptH;
    const tip = `${d.day}: ${fmtTokens(d.totalTokens)} tokens（输入 ${fmtTokens(d.promptTokens)} / 输出 ${fmtTokens(d.completionTokens)} · ${d.calls} 次）`;
    if (totalH > 0) {
      rects.push(
        `<g><title>${tip}</title>`
        + `<rect class="chart-bar-prompt" x="${x.toFixed(1)}" y="${yPrompt.toFixed(1)}" width="${barW.toFixed(1)}" height="${promptH.toFixed(1)}" rx="2"/>`
        + `<rect class="chart-bar-comp" x="${x.toFixed(1)}" y="${yComp.toFixed(1)}" width="${barW.toFixed(1)}" height="${compH.toFixed(1)}" rx="2"/>`
        + `</g>`,
      );
    } else {
      rects.push(`<rect class="chart-bar-empty" x="${x.toFixed(1)}" y="${(6 + plotH - 2).toFixed(1)}" width="${barW.toFixed(1)}" height="2" rx="1"><title>${tip}</title></rect>`);
    }
    if (idx % labelStride === 0 || idx === series.length - 1) {
      labels.push(`<text class="chart-axis-lbl" x="${cx.toFixed(1)}" y="${H - 4}" text-anchor="middle">${d.day.slice(5)}</text>`);
    }
  });

  wrap.innerHTML = `<svg class="usage-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="每日 Token 消耗趋势">${rects.join('')}${labels.join('')}</svg>`
    + `<div class="usage-chart-legend"><span><i class="lg-dot is-prompt"></i>输入</span><span><i class="lg-dot is-comp"></i>输出</span><span class="spacer"></span><span>峰值 ${fmtTokens(maxVal)}</span></div>`;
  return wrap;
}

function buildBreakdownSection(title: string, items: { label: string; total: number; sub: string }[]): HTMLElement {
  const sec = el('section', 'usage-section');
  sec.append(el('h3', 'usage-section-title', title));
  if (!items.length) {
    sec.append(el('div', 'usage-note', '暂无记录'));
    return sec;
  }
  const max = Math.max(1, ...items.map((i) => i.total));
  for (const it of items) {
    const row = el('div', 'usage-bd-row');
    const top = el('div', 'usage-bd-head');
    top.append(el('span', 'usage-bd-lbl', it.label));
    top.append(el('span', 'usage-bd-val', fmtTokens(it.total)));
    const track = el('div', 'usage-bd-track');
    const fill = el('div', 'usage-bd-fill');
    fill.style.width = `${Math.max(3, Math.round((it.total / max) * 100))}%`;
    track.append(fill);
    row.append(top, track, el('div', 'usage-bd-sub', it.sub));
    sec.append(row);
  }
  return sec;
}
