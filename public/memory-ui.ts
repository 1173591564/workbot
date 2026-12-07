/* 右侧面板「工作记忆」标签页：结构化记忆可视化编辑与手动压缩。 */
import { errorMessage } from './errors.js';
import { state, els, el } from './store.js';
import { api, toast } from './http.js';
import { haptic } from './native.js';
import { fmtTokens, renderContextMeter } from './usage-ui.js';
import type { MemoryCheckpoint, WorkingMemory } from '../lib/types.js';

function emptyMem(): WorkingMemory {
  return {
    goal: '',
    constraints: [],
    verifiedFacts: [],
    exclusions: [],
    openQuestions: [],
    rollingSummary: '',
    pinnedNotes: [],
  };
}

export function memoryItemCount(cp: MemoryCheckpoint | null = state.memoryCheckpoint): number {
  const m = cp?.memory;
  if (!m) return 0;
  return (
    (m.goal ? 1 : 0)
    + (m.pinnedNotes?.length || 0)
    + (m.constraints?.length || 0)
    + (m.verifiedFacts?.length || 0)
    + (m.exclusions?.length || 0)
    + (m.openQuestions?.length || 0)
  );
}

/** 同步顶栏「工作记忆」按钮上的活跃指示点 */
export function syncMemoryBtn() {
  const btn = els.btnMemory;
  if (!btn) return;
  const count = memoryItemCount();
  btn.classList.toggle('has-memory', count > 0);
  const dot = btn.querySelector<HTMLElement>('.mem-dot');
  if (dot) dot.hidden = count === 0;
  btn.title = count > 0
    ? `工作记忆（已记录 ${count} 条要点）`
    : '工作记忆与上下文压缩';
}

let compacting = false;

export async function triggerManualCompact(opts?: {
  focus?: string;
  onUpdated?: () => void;
}): Promise<boolean> {
  if (!state.sessionId) {
    toast('先发送消息建立对话，再压缩记忆');
    return false;
  }
  if (state.streaming) {
    toast('正在生成回答，等它结束后再压缩');
    return false;
  }
  if (compacting) return false;
  compacting = true;
  if (els.hintText) els.hintText.textContent = '正在提炼结构化工作记忆并压缩较早上下文…';
  try {
    const res = await api(`/api/sessions/${state.sessionId}/compact`, {
      method: 'POST',
      body: JSON.stringify({
        ...(opts?.focus ? { focus: opts.focus } : {}),
      }),
    });
    if (res.checkpoint) state.memoryCheckpoint = res.checkpoint;
    if (res.contextBudget) {
      state.contextBudget = res.contextBudget;
      renderContextMeter(res.contextBudget);
    }
    if (typeof res.hermesGen === 'number' && state.deepLocked) {
      state.hermesGen = res.hermesGen;
    }
    syncMemoryBtn();
    const saved = fmtTokens(res.savedTokens || 0);
    const after = fmtTokens(res.afterTokens || 0);
    // 先释放 compacting 态再触发 onUpdated 重绘，避免按钮卡在「压缩中…」
    compacting = false;
    haptic('confirm');
    toast(`记忆已压缩：当前上下文 ~${after}（省 ~${saved} tokens）`);
    opts?.onUpdated?.();
    return true;
  } catch (err) {
    toast(errorMessage(err, '记忆压缩失败'), true);
    return false;
  } finally {
    compacting = false;
    if (els.hintText) els.hintText.textContent = '内容由 AI 生成，请注意核实';
  }
}

async function saveMemoryPatch(
  memory: WorkingMemory,
  rerender: () => void,
): Promise<boolean> {
  if (!state.sessionId) {
    toast('请先发送至少一条消息创建会话后再保存工作记忆');
    return false;
  }
  try {
    const res = await api(`/api/sessions/${state.sessionId}/memory`, {
      method: 'PUT',
      body: JSON.stringify({ memory }),
    });
    if (res.checkpoint) state.memoryCheckpoint = res.checkpoint;
    if (res.contextBudget) {
      state.contextBudget = res.contextBudget;
      renderContextMeter(res.contextBudget);
    }
    syncMemoryBtn();
    rerender();
    haptic('confirm');
    toast('工作记忆已保存');
    return true;
  } catch (err) {
    toast(`保存失败：${errorMessage(err)}`, true);
    return false;
  }
}

const boundMemoryPanes = new WeakSet<HTMLElement>();

export function renderMemoryPane(
  container: HTMLElement,
  opts?: { onAfterCompact?: () => void },
) {
  if (!boundMemoryPanes.has(container)) {
    boundMemoryPanes.add(container);
    // 移动端软键盘弹起时把当前聚焦的输入框滚到可视区中部，避免被键盘遮住
    container.addEventListener('focusin', (e) => {
      if (!matchMedia('(pointer: coarse)').matches) return;
      const t = e.target as HTMLElement | null;
      if (!t || !t.matches('input, textarea')) return;
      setTimeout(() => {
        if (document.activeElement === t) t.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }, 260);
    });
  }
  container.innerHTML = '';
  const rerender = () => renderMemoryPane(container, opts);

  if (!state.sessionId) {
    container.append(el('p', 'panel-refs-empty', '开启一段对话后，这里会展示与编辑本会话的结构化工作记忆（目标、硬约束、已核实事实、排除项与置顶指令）。'));
    return;
  }

  const cp = state.memoryCheckpoint;
  const mem: WorkingMemory = cp?.memory ? {
    goal: cp.memory.goal || '',
    constraints: [...(cp.memory.constraints || [])],
    verifiedFacts: [...(cp.memory.verifiedFacts || [])],
    exclusions: [...(cp.memory.exclusions || [])],
    openQuestions: [...(cp.memory.openQuestions || [])],
    rollingSummary: cp.memory.rollingSummary || '',
    pinnedNotes: [...(cp.memory.pinnedNotes || [])],
  } : emptyMem();

  // 1. 顶部操作与水位卡片
  const hero = el('section', 'mem-hero');
  const heroHead = el('div', 'mem-hero-head');
  const titleWrap = el('div', 'mem-hero-title');
  titleWrap.append(el('strong', '', '结构化工作记忆'));
  const b = state.contextBudget;
  const subParts: string[] = [];
  if (b) subParts.push(`当前上下文 ~${fmtTokens(b.usedTokens)} / ${fmtTokens(b.contextWindow)}`);
  if (cp?.compactedCount) subParts.push(`已压缩 ${cp.compactedCount} 条`);
  if (b?.savedTokens) subParts.push(`省 ~${fmtTokens(b.savedTokens)}`);
  titleWrap.append(el('span', 'mem-hero-sub', subParts.join(' · ') || '随对话演进或手动编辑，实时注入后续轮次'));
  heroHead.append(titleWrap);

  const compactBtn = el('button', 'btn-primary mem-compact-btn', compacting ? '压缩中…' : '立即压缩');
  compactBtn.type = 'button';
  compactBtn.id = 'btnCompactNow';
  compactBtn.disabled = compacting || state.streaming;
  heroHead.append(compactBtn);
  hero.append(heroHead);

  const focusRow = el('div', 'mem-focus-row');
  const focusInput = el('input', 'mem-focus-input');
  focusInput.type = 'text';
  focusInput.placeholder = '可选保留重点，例如：保留全部价格对比与文件路径…';
  focusInput.setAttribute('aria-label', '压缩保留重点');
  focusRow.append(focusInput);
  hero.append(focusRow);

  compactBtn.addEventListener('click', async () => {
    compactBtn.disabled = true;
    compactBtn.textContent = '压缩中…';
    const ok = await triggerManualCompact({
      focus: focusInput.value.trim(),
      onUpdated: () => {
        opts?.onAfterCompact?.();
        rerender();
      },
    });
    if (!ok) {
      compactBtn.disabled = false;
      compactBtn.textContent = '立即压缩';
    }
  });
  container.append(hero);

  // 2. 置顶永久指令（最重要，放在最前面）
  container.append(buildListSection({
    title: '置顶永久指令',
    badge: '压缩绝不删改',
    hint: '写入始终生效的规则（如回答风格、硬性红线），自动压缩与换线时原样保留。',
    placeholder: '添加一条置顶指令，回车保存…',
    items: mem.pinnedNotes,
    tone: 'pinned',
    onSave: (next) => saveMemoryPatch({ ...mem, pinnedNotes: next }, rerender),
  }));

  // 3. 当前核心目标（单段可编辑）
  container.append(buildTextSection({
    title: '当前核心目标',
    placeholder: '一句话概括当前会话要解决的核心问题…',
    value: mem.goal,
    rows: 2,
    onSave: (val) => saveMemoryPatch({ ...mem, goal: val }, rerender),
  }));

  // 4. 硬性约束与偏好
  container.append(buildListSection({
    title: '硬性约束与偏好',
    placeholder: '例如：总预算 ≤ 5000 元、零第三方运行时依赖…',
    items: mem.constraints,
    onSave: (next) => saveMemoryPatch({ ...mem, constraints: next }, rerender),
  }));

  // 5. 已核实事实与结论
  container.append(buildListSection({
    title: '已核实事实与结论',
    placeholder: '例如：生产服务器 SQLite 3.54.1 支持 FTS5…',
    items: mem.verifiedFacts,
    onSave: (next) => saveMemoryPatch({ ...mem, verifiedFacts: next }, rerender),
  }));

  // 6. 已排除方案
  container.append(buildListSection({
    title: '已排除方案',
    placeholder: '例如：不选 trigram 分词、不去人挤人的古城主街…',
    items: mem.exclusions,
    tone: 'exclude',
    onSave: (next) => saveMemoryPatch({ ...mem, exclusions: next }, rerender),
  }));

  // 7. 待决事项
  container.append(buildListSection({
    title: '尚待拍板事项',
    placeholder: '记录尚未做决定的歧义项…',
    items: mem.openQuestions,
    onSave: (next) => saveMemoryPatch({ ...mem, openQuestions: next }, rerender),
  }));

  // 8. 较早对话脉络
  container.append(buildTextSection({
    title: '较早对话脉络',
    placeholder: '点击「立即压缩」自动生成，或手动补充关键背景…',
    value: mem.rollingSummary,
    rows: 3,
    onSave: (val) => saveMemoryPatch({ ...mem, rollingSummary: val }, rerender),
  }));
}

function buildTextSection(cfg: {
  title: string;
  placeholder: string;
  value: string;
  rows: number;
  onSave: (val: string) => Promise<boolean>;
}): HTMLElement {
  const sec = el('section', 'mem-section');
  const head = el('div', 'mem-sec-head');
  head.append(el('h3', '', cfg.title));
  const saveBtn = el('button', 'mem-save-btn', '保存');
  saveBtn.type = 'button';
  saveBtn.hidden = true;
  head.append(saveBtn);
  sec.append(head);

  const ta = el('textarea', 'mem-textarea');
  ta.rows = cfg.rows;
  ta.placeholder = cfg.placeholder;
  ta.value = cfg.value;
  ta.addEventListener('input', () => {
    saveBtn.hidden = ta.value.trim() === cfg.value.trim();
  });
  saveBtn.addEventListener('click', () => {
    saveBtn.disabled = true;
    void cfg.onSave(ta.value.trim());
  });
  sec.append(ta);
  return sec;
}

function buildListSection(cfg: {
  title: string;
  badge?: string;
  hint?: string;
  placeholder: string;
  items: string[];
  tone?: 'pinned' | 'exclude';
  onSave: (next: string[]) => Promise<boolean>;
}): HTMLElement {
  const sec = el('section', `mem-section${cfg.tone ? ` is-${cfg.tone}` : ''}`);
  const head = el('div', 'mem-sec-head');
  head.append(el('h3', '', cfg.title));
  if (cfg.badge) head.append(el('span', 'mem-sec-badge', cfg.badge));
  else if (cfg.items.length) head.append(el('span', 'mem-sec-count', String(cfg.items.length)));
  sec.append(head);
  if (cfg.hint) sec.append(el('p', 'mem-sec-hint', cfg.hint));

  const list = el('ul', 'mem-list');
  if (cfg.items.length) {
    cfg.items.forEach((text, idx) => {
      const li = el('li', 'mem-item');
      li.append(el('span', 'mem-item-text', text));
      const del = el('button', 'mem-item-del', '×');
      del.type = 'button';
      del.title = '移除';
      del.setAttribute('aria-label', `移除 ${text}`);
      del.addEventListener('click', () => {
        const next = cfg.items.filter((_, i) => i !== idx);
        void cfg.onSave(next);
      });
      li.append(del);
      list.append(li);
    });
  } else {
    list.append(el('li', 'mem-item-empty', '暂无记录'));
  }
  sec.append(list);

  const addRow = el('div', 'mem-add-row');
  const inp = el('input', 'mem-add-input');
  inp.type = 'text';
  inp.placeholder = cfg.placeholder;
  const addBtn = el('button', 'mem-add-btn', '+ 添加');
  addBtn.type = 'button';
  const commit = () => {
    const val = inp.value.trim();
    if (!val) return;
    inp.value = '';
    void cfg.onSave([...cfg.items, val]);
  };
  addBtn.addEventListener('click', commit);
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      commit();
    }
  });
  addRow.append(inp, addBtn);
  sec.append(addRow);
  return sec;
}
