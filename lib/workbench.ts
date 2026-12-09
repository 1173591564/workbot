/**
 * 工作台运行时：深度锁、Hermes 回合、动作队列。
 * HTTP 路由仍在 server.js。
 */
import { errorMessage, isAbortError } from './errors.js';
import type { ServerResponse } from 'node:http';
import type { ChatSession, ChatNode, ServerEvent, SessionTree, Surface, SurfaceAction, UiBrief } from './types.js';
import { evictionProtected, addNode, setLeaf, getSession, updateSession, updateNodeContent, flush, findNode, pathOf } from './sessions.js';
import { chatDeep, fetchHermesMessages, hermesConfigured, type HermesStoredMessage } from './hermes.js';
import { SurfaceStore } from './surfaces.js';
import { paths } from './config.js';
import { getDb } from './orm/index.js';
import { splitArtifact } from '../public/artifact-contract.js';
import { getPath, splitSurface } from '../public/surface-contract.js';
import { GENUI_V2_ENABLED, SURFACE_HINT_PATCH, SURFACE_HINT_PATCH_V2 } from './surface-hints.js';
import { StreamingFenceSplitter, SurfaceStreamCompiler } from './surface-compiler.js';
import { extractUiBrief, guiAgentModel, synthesizeSurfaceStream } from './gui-agent.js';
import { computeSessionContextBudget, normalizeUsage } from './token-budget.js';
import { recordUsage } from './usage.js';
import { activeCheckpointForPath, formatWorkingMemoryForPrompt, hasMemoryContent, toBudgetCheckpointHint } from './memory.js';
import { rebindPendingUserDetails, saveBlockDetail } from './block-store.js';
import { indexDetailMetaSlice } from './search-index.js';

// 深度任务运行登记表: sessionId -> { startedAt, surfaceId?, actionId? }
// 关键语义: 深度执行与客户端连接解耦——手机锁屏/断网只是观众离席,
// server 作为 hermes 的客户端继续把流吃完并落库,用户回来能追上进度。
// 聊天轮与工作台动作轮共用这把锁: 同一会话同一时刻只有一个 hermes 回合。
/** 一把深度锁：占锁时记下是谁、在跑什么，断线恢复靠它镜像进度 */
export interface DeepRun {
  startedAt: number;
  sessionId?: string;
  surfaceId?: string;
  actionId?: string;
  recovering?: boolean;
  content?: string;
  reasoning?: string;
  tools?: { tool: string; label: string; status: string }[];
  [k: string]: any;
}
/** 排队中的工作台动作 */
export interface QueuedAction {
  surfaceId: string;
  actionId: string;
  drafts?: { path: string; value: unknown }[];
  [k: string]: any;
}
/** 随动作提交的草稿（路径 + 值） */
type DraftEntry = { path: string; value: unknown };
/** 流事件（hermes 转发 + 我们的收尾标记） */
interface TurnEvent {
  type: string;
  text?: string;
  key?: string;
  tool?: string;
  label?: string;
  ok?: boolean;
  [k: string]: any;
}

export const deepRuns = new Map<string, DeepRun>();
// 工作台动作排队表: sessionId -> [{ surfaceId, actionId, drafts }]（锁被占用时先落库再排队）
export const surfaceQueue = new Map<string, QueuedAction[]>();

/** 占锁。同一会话同时只能有一个 run；返回这把锁的引用，释放时必须对上。 */
export function beginDeepRun(sessionId: string, extra: Partial<DeepRun> = {}): DeepRun {
  evictionProtected.add(sessionId);
  const lock: DeepRun = { startedAt: Date.now(), ...extra };
  deepRuns.set(sessionId, lock);
  return lock;
}

/** 沿用调用方已经占的锁，没有则新建。 */
export function attachDeepRun(sessionId: string, extra: Partial<DeepRun> = {}): DeepRun {
  const existing = deepRuns.get(sessionId);
  if (existing) {
    Object.assign(existing, extra);
    return existing;
  }
  return beginDeepRun(sessionId, extra);
}

/** 只释放自己占的那把锁。队列接手后会换成新对象，旧引用对不上——绝不能误删。 */
export function releaseDeepRun(sessionId: string, lock: DeepRun | null): boolean {
  if (!lock || deepRuns.get(sessionId) !== lock) return false;
  deepRuns.delete(sessionId);
  evictionProtected.delete(sessionId);
  return true;
}

export function finishDeepRun(sessionId: string, lock: DeepRun | null): void {
  if (releaseDeepRun(sessionId, lock)) void pumpSurfaceQueue(sessionId);
}

export const surfaces = new SurfaceStore(paths.DATA_DIR);

export function shortUrl(u = ''): string {
  try {
    const x = new URL(u);
    return x.hostname + (x.pathname.length > 1 ? x.pathname.slice(0, 28) : '');
  } catch {
    return String(u).slice(0, 40);
  }
}

/**
 * 深度模式首轮提示词：若会话里已有快速模式的问答历史，
 * 压缩成背景块置顶——hermes 线程只看得到深度消息,不带背景它会失忆。
 */
export function buildDeepPrompt(session: SessionTree, userNode: ChatNode | null, text: string, firstDeep: boolean): string {
  const cp = activeCheckpointForPath(session, userNode?.parentId || null);
  const hasStructured = cp && hasMemoryContent(cp.memory);
  if (!firstDeep && !session.deepSeedPending) {
    // 非换线轮：若用户有手动置顶的永久约束，轻量附在消息前确保 Hermes 始终遵守
    if (hasStructured && cp.memory.pinnedNotes.length) {
      return [
        '（置顶约束提醒：请严格遵守以下永久要求，无需复述）',
        ...cp.memory.pinnedNotes.map((x) => `- ${x}`),
        '',
        text,
      ].join('\n');
    }
    return text;
  }

  const path: ChatNode[] = [];
  // Set 环检测：导入可带入环链 parentId——无保护回走会永久循环卡死事件循环
  const seen = new Set();
  let cur = userNode?.parentId ? findNode(session, userNode.parentId) : null;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    path.unshift(cur);
    cur = cur.parentId ? findNode(session, cur.parentId) : null;
  }
  if (!path.length && !hasStructured) return text;

  const sections: string[] = [];
  let recentSource = path;
  if (hasStructured) {
    sections.push(formatWorkingMemoryForPrompt(cp.memory, {
      title: '（背景：以下是本次对话已提炼的结构化工作记忆，仅供你掌握目标、硬约束与已核实事实，不需要回应）',
    }));
    if (cp.watermarkNodeId) {
      const wmIdx = path.findIndex((n) => n.id === cp.watermarkNodeId);
      if (wmIdx >= 0) recentSource = path.slice(wmIdx + 1);
    }
  }

  const recentLimit = hasStructured ? 6 : 10;
  const charCap = hasStructured ? 1800 : 1200;
  const SEED_TOTAL_CAP = 12_000;
  const recentLines: string[] = [];
  let seedChars = 0;
  for (const n of recentSource.slice(-recentLimit)) {
    const who = n.role === 'user' ? '用户' : '助手';
    const rawBody = String(n.content || '').replace(/\s+/g, ' ').trim();
    let bodyText = rawBody;
    if (rawBody.length > charCap) {
      const headLen = Math.floor(charCap * 0.6);
      const tailLen = Math.max(80, Math.floor(charCap * 0.35));
      bodyText = `${rawBody.slice(0, headLen)} … ${rawBody.slice(-tailLen)}`;
    }
    const fileNames = Array.isArray(n.files)
      ? (n.files as { name?: string }[]).map((f) => f?.name).filter(Boolean)
      : [];
    const suffix = fileNames.length ? `（附：${fileNames.slice(0, 4).join('、')}）` : '';
    const line = `${who}: ${bodyText}${suffix}`;
    if (seedChars + line.length > SEED_TOTAL_CAP && recentLines.length > 0) break;
    recentLines.push(line);
    seedChars += line.length + 1;
  }
  if (recentLines.length) {
    sections.push(
      hasStructured
        ? '（以下为工作记忆之后的最近几轮原始对话：）'
        : '（背景：以下是这次对话此前在快速模式下的问答摘要，仅供你了解上下文，不需要回应）',
      ...recentLines,
    );
  }
  sections.push('（背景结束。以下是用户现在要说的话：）', '', text);
  return sections.join('\n');
}

export function describeCall(call: { action?: { type?: string; queries?: string[]; url?: string; pattern?: string; [k: string]: unknown }; kind?: string; status?: string; sources?: { title?: string; url?: string; snippet?: string }[]; page?: unknown; error?: { code?: string }; index?: number } = {}) {
  const a = call.action || {};
  const kind = call.kind || '';
  if (a.type === 'search') {
    const q = (a.queries || []).join('、');
    return {
      tool: kind === 'image_search' || kind === 'deep_image_search' ? 'image_search' : 'search_web',
      label: q ? `搜索「${q}」` : '搜索',
    };
  }
  if (a.type === 'open_page') {
    return { tool: 'fetch_url', label: `打开 ${shortUrl(a.url)}` };
  }
  if (a.type === 'read_link') {
    return { tool: 'fetch_url', label: `阅读 ${shortUrl(a.url)}` };
  }
  if (a.type === 'find_in_page') {
    return { tool: 'fetch_url', label: `页内查找「${a.pattern || ''}」` };
  }
  return { tool: 'search_web', label: '联网' };
}

/* ---------------- 工作台动作：提示词与执行 ---------------- */

/** 窄化到「普通对象」，调用点拿到的是可索引的 Record，不用每处再 as 一次 */
const isPlainObject = (v: unknown): v is Record<string, any> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** 给模型看的当前状态：长字符串只留开头，避免每轮动作都把整份数据塞进提示词 */
function stateView(data: unknown, limit = 800): string {
  const shrink = (v: unknown): unknown => {
    if (typeof v === 'string') return v.length > limit ? `${v.slice(0, limit)}…（共 ${v.length} 字）` : v;
    if (Array.isArray(v)) return v.map(shrink);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shrink(x)]));
    return v;
  };
  let view = shrink(data);
  if (JSON.stringify(view).length > 16_000) {
    limit = 120;
    view = shrink(data);
  }
  return JSON.stringify(view);
}

/** 组件清单：模型靠它知道有哪些路径可以打补丁 */
function componentOutline(components: any[]): string {
  return components.map((c: any) => {
    const bits = [c.id, c.type];
    if (c.label) bits.push(`「${c.label}」`);
    if (c.bind) bits.push(`bind=${c.bind}`);
    if (c.text !== undefined) bits.push(typeof c.text === 'string' ? `text=${JSON.stringify(c.text.slice(0, 40))}` : `text=${c.text.path}`);
    if (c.rows) bits.push(`rows=${c.rows.path}`);
    if (c.action) bits.push(`action=${c.action}`);
    if (c.type === 'Script') {
      bits.push(`edits=[${c.edits.join(',')}]`);
      // reads 一并给模型看：它打补丁时要判断「这条路径岛读不读得到」
      if (Array.isArray(c.reads) && c.reads.length) bits.push(`reads=[${c.reads.join(',')}]`);
      if (c.actions) bits.push(`actions=[${Object.keys(c.actions).join(',')}]`);
    }
    if (c.children) bits.push(`children=[${c.children.join(',')}]`);
    return `- ${bits.join(' ')}`;
  }).join('\n');
}

const clipText = (v: unknown, max: number): string => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…（共 ${s.length} 字）` : s;
};

/** 动作轮发给 hermes 的完整提示词：动作 + 参数 + 草稿 + 当前状态 + 组件清单 + 补丁规则 */
/** 动作来源可能是按钮，也可能是脚本岛——标签的取法不一样 */
function actionLabel(surface: Surface, action: SurfaceAction): string {
  const c = surface.components.find((x: { id: string }) => x.id === action.sourceComponentId);
  if (!c) return action.name;
  if (c.type === 'Button') return c.label;
  if (c.type === 'Script' && c.actions?.[action.name]) return c.actions[action.name].label;
  return action.name;
}

export function buildActionPrompt(surface: Surface, action: SurfaceAction, drafts: DraftEntry[] = []): string {
  const head = [
    `[工作台动作] 工作台 ${surface.id}（版本 r${surface.revision}，标题「${surface.title || '未命名'}」）`,
    `动作：${action.name}（「${actionLabel(surface, action)}」）`,
    `参数与派生摘要：${clipText(action.context, 12_000)}`,
  ];
  if (action.payload !== undefined) {
    // 脚本岛的自由输入：形状服务端校验不了，原样转述，语义由模型自己判断
    head.push(`用户输入（脚本界面收集，自由形状）：${clipText(action.payload, 6_000)}`);
  }
  if (drafts.length) {
    head.push('用户偏好变动与草稿（用户在工作台里调过、尚未写回的字段）：');
    for (const d of drafts) {
      const prev = getPath(surface.data, d.path);
      const diffSuffix = prev !== undefined && JSON.stringify(prev) !== JSON.stringify(d.value)
        ? `（原值：${clipText(prev, 200)}）`
        : '';
      head.push(`- ${d.path}：${clipText(d.value, 6_000)}${diffSuffix}`);
    }
  }
  head.push('', '请执行这个动作，并按下面的规则把更新结果写回工作台。',
    '如果这个动作的语义是把草稿写回（例如「保存」），就把上面草稿里的路径原样放进 patch.data。');
  const patchHint = GENUI_V2_ENABLED ? SURFACE_HINT_PATCH_V2 : SURFACE_HINT_PATCH;
  const outline = `组件：\n${componentOutline(surface.components)}`;
  const withState = `${head.join('\n')}\n当前状态（JSON，长文本只显示开头）：\n${stateView(surface.data)}\n${outline}${patchHint}`;
  if (withState.length <= 60_000) return withState;
  return `${head.join('\n')}\n（当前状态过长已省略，字段以参数、草稿和组件清单为准）\n${outline}${patchHint}`;
}

/* ---------------- 挂起的 ui-brief（GUI Synthesizer 独立重试） ---------------- */

const PENDING_BRIEF_PREFIX = 'ui_brief:';

export interface PendingBriefRecord {
  sessionId: string;
  anchorNodeId: string;
  hermesGen: number;
  brief: UiBrief;
  userPrompt: string;
  proseSummary: string;
  allowScripts: boolean;
  createdAt: number;
  lastError?: string;
}

export function savePendingBrief(rec: PendingBriefRecord): void {
  try {
    getDb().upsert('meta', { key: `${PENDING_BRIEF_PREFIX}${rec.anchorNodeId}`, value: JSON.stringify(rec) });
  } catch (err) {
    console.warn('[genui-v2] 写入待重试 ui-brief 失败：', errorMessage(err));
  }
}

export function markPendingBriefError(nodeId: string, error: string): void {
  const rec = getPendingBrief(nodeId);
  if (!rec) return;
  savePendingBrief({ ...rec, lastError: error });
}

export function listPendingBriefsForSession(
  sessionId: string,
  onPath: Set<string>,
  hermesGen: number,
): { nodeId: string; title: string; error?: string }[] {
  const out: { nodeId: string; title: string; error?: string }[] = [];
  try {
    for (const row of getDb().all('meta')) {
      const key = typeof row.key === 'string' ? row.key : '';
      if (!key.startsWith(PENDING_BRIEF_PREFIX)) continue;
      const parsed = parseJson(typeof row.value === 'string' ? row.value : '');
      if (
        isPlainObject(parsed)
        && parsed.sessionId === sessionId
        && typeof parsed.anchorNodeId === 'string'
        && onPath.has(parsed.anchorNodeId)
        && (parsed.hermesGen || 0) === hermesGen
        && isPlainObject(parsed.brief)
      ) {
        out.push({
          nodeId: parsed.anchorNodeId,
          title: typeof parsed.brief.title === 'string' ? parsed.brief.title : '交互工作台',
          ...(typeof parsed.lastError === 'string' && parsed.lastError ? { error: parsed.lastError } : {}),
        });
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

export function getPendingBrief(nodeId: string): PendingBriefRecord | null {
  try {
    const row = getDb().get('meta', { key: `${PENDING_BRIEF_PREFIX}${nodeId}` });
    if (!row || typeof row.value !== 'string') return null;
    const parsed = parseJson(row.value);
    if (
      isPlainObject(parsed)
      && typeof parsed.sessionId === 'string'
      && typeof parsed.anchorNodeId === 'string'
      && isPlainObject(parsed.brief)
    ) {
      return parsed as PendingBriefRecord;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function clearPendingBrief(nodeId: string): void {
  try {
    getDb().delete('meta', { key: `${PENDING_BRIEF_PREFIX}${nodeId}` });
  } catch {
    /* ignore */
  }
}

/** 独立重试 GUI Synthesizer：复用已落盘的 ui-brief，绝不重跑 Hermes */
export async function retrySurfaceFromBrief(nodeId: string, send: (payload: ServerEvent) => void): Promise<{
  ok: boolean;
  surfaceId?: string;
  error?: string;
}> {
  const rec = getPendingBrief(nodeId);
  if (!rec) return { ok: false, error: '找不到可重试的工作台简报（可能已生成或已过期）' };
  const session = getSession(rec.sessionId);
  if (!session) {
    clearPendingBrief(nodeId);
    return { ok: false, error: '工作台所属会话已不存在' };
  }
  const onPath = new Set(pathOf(session).map((n) => n.id));
  if (!onPath.has(rec.anchorNodeId) || (session.hermesGen || 0) !== rec.hermesGen) {
    clearPendingBrief(nodeId);
    return { ok: false, error: '该条回复已随回退或分支切换失效，无法再生成工作台' };
  }
  const existing = surfaces.bySession(session.id).find((s) => s.anchorNodeId === rec.anchorNodeId && s.status === 'active');
  if (existing) {
    clearPendingBrief(nodeId);
    const snap = surfaces.snapshot(existing.id);
    send({ type: 'surface_end', streamId: `retry-${nodeId}`, ok: true, surfaceId: existing.id, surface: snap, trace: existing.buildTrace || [] });
    return { ok: true, surfaceId: existing.id };
  }

  const compiled = await synthesizeSurfaceStream({
    mode: 'create',
    brief: rec.brief,
    userPrompt: rec.userPrompt,
    proseSummary: rec.proseSummary,
    allowScripts: rec.allowScripts,
    emit: (se) => send(se),
  });
  if (compiled.usage) {
    recordUsage({
      sessionId: session.id,
      nodeId: rec.anchorNodeId,
      source: 'gui',
      model: compiled.model || guiAgentModel(),
      usage: compiled.usage,
    });
  }
  if (compiled.mode !== 'create' || !compiled.ok || !compiled.surface) {
    const why = compiled.errors.join('；') || '工作台编译未通过校验';
    markPendingBriefError(nodeId, why);
    send({
      type: 'surface_end',
      streamId: compiled.streamId,
      ok: false,
      error: why,
      trace: compiled.trace,
      retryNodeId: nodeId,
    });
    return { ok: false, error: why };
  }
  try {
    flush();
    const created = await surfaces.create({
      sessionId: session.id,
      anchorNodeId: rec.anchorNodeId,
      surface: compiled.surface,
      hermesGen: session.hermesGen || 0,
      buildTrace: compiled.trace,
    });
    clearPendingBrief(nodeId);
    const snap = surfaces.snapshot(created.surface.id);
    send({
      type: 'surface_end',
      streamId: compiled.streamId,
      ok: true,
      surfaceId: created.surface.id,
      surface: snap,
      trace: compiled.trace,
    });
    return { ok: true, surfaceId: created.surface.id };
  } catch (err) {
    const why = errorMessage(err);
    markPendingBriefError(nodeId, why);
    send({
      type: 'surface_end',
      streamId: compiled.streamId,
      ok: false,
      error: why,
      trace: compiled.trace,
      retryNodeId: nodeId,
    });
    return { ok: false, error: why };
  }
}

/** 写进消息树的动作节点：给人看的简版，完整参数在工作台的动作记录里 */
export function describeAction(surface: Surface, action: SurfaceAction): string {
  // 聊天树里只留一句人话：参数与草稿摘要已经持久化在工作台的动作记录里，
  // 这里再塞原始 JSON 对用户只是噪音。前缀是前端识别「操作痕迹」的标记。
  return `[工作台动作] ${actionLabel(surface, action)}`;
}

/** 工作台当前有没有正在跑的动作（断线恢复用：进度镜像在 deepRuns 里） */
export function surfaceRunning(surfaceId: string): {
  actionId?: string;
  startedAt?: number;
  content: string;
  reasoning: string;
  tools: { tool: string; label: string; status: string }[];
} | null {
  const surface = surfaces.get(surfaceId);
  const run = deepRuns.get(surface.sessionId);
  if (!run || run.surfaceId !== surfaceId) return null;
  return {
    actionId: run.actionId,
    startedAt: run.startedAt,
    content: run.content || '',
    reasoning: run.reasoning || '',
    tools: run.tools || [],
  };
}

export function openSse(res: ServerResponse) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try { res.write(': ping\n\n'); } catch { /* 客户端已断开 */ }
  }, 15000);
  // 客户端断开=观众离席：任务继续执行,但心跳没理由再写几分钟死 socket
  res.on('close', () => clearInterval(heartbeat));
  const send = (payload: ServerEvent) => {
    if (res.writableEnded) return;
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      /* 客户端已断开：执行不受影响 */
    }
  };
  return { send, close: () => clearInterval(heartbeat) };
}

/**
 * 跑一轮 hermes 深度对话并落库。聊天轮与工作台动作轮共用。
 *   - 锁：deepRuns（调用方先占位，这里兜底）；结束时释放并踢一次动作队列
 *   - 客户端断开只影响 send，执行与落库照常
 *   - surface 给定时是动作轮：只接受补丁；否则是聊天轮：可以新开一个工作台
 */
export async function runDeepTurn({ session, userNode, prompt, rawUserPrompt, images, textFiles, browserPreview = false, allowScripts = true, send = () => {}, signal, surface = null }: {
  session: SessionTree;
  userNode: ChatNode | null;
  prompt: string;
  rawUserPrompt?: string;
  images?: string[];
  textFiles?: { name: string; text: string }[];
  browserPreview?: boolean;
  allowScripts?: boolean;
  send?: (payload: ServerEvent) => void;
  signal?: AbortSignal;
  surface?: Surface | null;
}) {
  const sessionId = session.id;
  const lock = attachDeepRun(sessionId);
  const run = lock;
  if (surface) run.surfaceId = surface.id;
  try {

  // 回退后的第一轮要把压缩摘要播种进新线程——必须在清掉 deepSeedPending 之前判断
  const startGen = session.hermesGen || 0;
  const firstDeep = !session.hermesId;
  const attachmentText = textFiles?.length
    ? '\n\n' + textFiles.map((f) => `<attachment name=${JSON.stringify(f.name)}>\n${f.text}\n</attachment>`).join('\n\n')
    : '';
  const seeded = buildDeepPrompt(session, userNode, prompt + attachmentText, firstDeep || !!session.deepSeedPending);
  const hermesIdForRun = session.hermesId || `cb-${sessionId}`;
  // 绑定/播种标记只在流真正启动后落库——连接级失败时 hermes 线程根本不存在,
  // 提前落库会让重试不再播种：新线程从零上下文开局,播种设计在恰恰最需要
  // 重试的场景失效。流启动=hermes 已接受请求,此时落库才是事实陈述
  let bindingPersisted = false;
  const persistBinding = () => {
    if (bindingPersisted) return;
    bindingPersisted = true;
    if (firstDeep) updateSession(sessionId, { hermesId: hermesIdForRun });
    if (session.deepSeedPending) updateSession(sessionId, { deepSeedPending: false });
  };

  let content = '';
  let proseContent = '';
  let reasoning = '';
  let streamError: { message?: string; aborted?: boolean; patch?: any } | null = null;
  let result = null;
  const toolLog: { key: string; tool: string; label: string; status: string; ts: number; ms?: number }[] = [];   // 前端工具卡的持久化摘要

  let streamCompiler: SurfaceStreamCompiler | null = null;
  let sawBriefFence = false;
  let briefBuf = '';
  const fenceSplitter = new StreamingFenceSplitter({
    onProse: (piece) => {
      proseContent += piece;
      run.content = proseContent;
      send({ type: 'content', text: piece });
    },
    onFenceStart: () => {
      streamCompiler = new SurfaceStreamCompiler({
        mode: surface ? 'patch' : 'create',
        baseSurface: surface,
        surfaceId: surface?.id,
        emit: (se) => send(se),
      });
      streamCompiler.start();
    },
    onFenceChunk: (chunk) => {
      streamCompiler?.feed(chunk);
    },
    onFenceEnd: () => {
      /* 终态落库后统一发 surface_end，确保携带持久化后的真实 surfaceId */
    },
    onBriefStart: () => {
      sawBriefFence = true;
      briefBuf = '';
    },
    onBriefChunk: (chunk) => {
      briefBuf += chunk;
    },
    onBriefEnd: () => {},
  });

  const emitFn = (evt: any) => {
    persistBinding();   // 任何流事件都证明 hermes 已接受请求
    if (evt.type === 'content') {
      content += evt.text;
      fenceSplitter.feed(evt.text);
    } else if (evt.type === 'reasoning') {
      reasoning += evt.text;
      run.reasoning = reasoning;
      send({ type: 'reasoning', text: evt.text });
    } else if (evt.type === 'tool_start') {
      const item = {
        key: evt.key || evt.tool,
        tool: evt.tool || 'tool',
        label: evt.label || evt.tool || 'tool',
        status: 'running',
        ts: Date.now(),
      };
      toolLog.push(item);
      run.tools = toolLog.map((x) => ({ tool: x.tool, label: x.label, status: x.status }));
      send({ type: 'tool_start', key: item.key, tool: item.tool, label: item.label });
    } else if (evt.type === 'tool_result') {
      const item = toolLog.find((x) => x.key === evt.key) || toolLog[toolLog.length - 1];
      const ok = evt.ok !== false;
      if (item) {
        item.status = ok ? 'ok' : 'fail';
        item.ms = Date.now() - item.ts;
        run.tools = toolLog.map((x) => ({ tool: x.tool, label: x.label, status: x.status }));
      }
      send({ type: 'tool_result', key: evt.key, ok, ms: item ? item.ms : 0 });
    } else if (evt.type !== 'done') {
      send(evt);
    }
  };

  // 普通深度聊天轮（非工作台动作）在 meta 表落一条在途登记：
  // 进程意外重启时启动期可按 hermesId 从 Hermes 拉回已完成的回答，不再留下孤儿。
  const trackInflight = !surface && !!userNode;
  if (trackInflight && userNode) {
    saveInflightDeep({
      sessionId,
      hermesId: hermesIdForRun,
      hermesGen: startGen,
      userNodeId: userNode.id,
      startedAt: run.startedAt,
    });
  }

  try {
    result = await chatDeep({
      text: seeded,
      images,
      hermesSessionId: hermesIdForRun,
      browserPreview,
      signal,
      emit: emitFn,
    });
    fenceSplitter.flush();
    persistBinding();   // 空流边缘：成功完成本身也证明线程存在
    const deepUsage = normalizeUsage(result.usage);
    if (deepUsage) result.usage = deepUsage;
    send({ type: 'done', usage: deepUsage || undefined, finishReason: result.finishReason });
  } catch (err) {
    fenceSplitter.flush();
    streamError = err;
    if (streamCompiler) {
      send({
        type: 'surface_end',
        streamId: streamCompiler.streamId,
        ok: false,
        error: errorMessage(err, '流式工作台构建中断'),
        trace: streamCompiler.getTrace(),
      });
    }
    send({ type: 'error', message: errorMessage(err), aborted: isAbortError(err) });
  }

  const out = {
    content,
    reasoning,
    toolLog,
    streamError,
    assistantNode: null as ChatNode | null,
    visible: '',
    artifactHtml: undefined as string | undefined,
    surfaceId: undefined as string | undefined,
    snapshot: undefined as any,   // 客户端形状的快照（surfaces.snapshot()），不是库里的 Surface
    surfaceResult: null as any,   // 动作轮：{ ok, changedPaths, warnings } 或 { ok:false, error }
  };

  // 若在异步执行期间会话被删除或被回退换代，禁止把旧代际结果落库
  const liveSession = getSession(sessionId);
  if (!liveSession || (liveSession.hermesGen || 0) !== startGen) {
    if (streamCompiler && !streamError) {
      send({ type: 'surface_end', streamId: streamCompiler.streamId, ok: false, error: '会话已变更' });
    }
    send({ type: 'end', assistantId: null });
    return out;
  }

  // 助手回答挂到刚才那条提问下面，并把「当前分支」移到新回答。
  // setLeaf 必须在 send 之前完成——客户端中途断开时 send 会抛，
  // 一旦跳过 setLeaf，会话就会停在「有节点但 leafId 为空」的坏状态。
  // 中止时 content 里已经有部分文字，也要落库（aborted 只表示没说完）。
  const hasStreamSurface = !streamError && !!streamCompiler;
  const hasBriefFence = !streamError && !hasStreamSurface && sawBriefFence;
  const abortedWithText = !!streamError?.aborted && proseContent.trim().length > 0;
  if (((!streamError || abortedWithText) && (proseContent.trim() || content.trim())) && userNode) {
    const rawVisible = (hasStreamSurface || hasBriefFence) ? proseContent.trim() : (streamError ? proseContent : content);
    const briefExtracted = hasBriefFence
      ? extractUiBrief(`\`\`\`ui-brief\n${briefBuf}\n\`\`\``)
      : (!streamError && !hasStreamSurface ? extractUiBrief(rawVisible) : null);
    const proseAfterBrief = !hasBriefFence && briefExtracted ? briefExtracted.content : rawVisible;
    const artifact = !streamError && !hasStreamSurface && !briefExtracted ? splitArtifact(proseAfterBrief) : null;
    let visible = artifact?.content ?? proseAfterBrief;
    let artifactHtml = artifact?.html;
    const split = !streamError && !hasStreamSurface && !briefExtracted ? splitSurface(visible) : null;
    const parsed = split && !split.error ? parseJson(split.json) : undefined;
    if (split) {
      visible = split.content;
      if (parsed === undefined) {
        const why = split.error || '工作台 JSON 解析失败';
        if (surface) out.surfaceResult = { ok: false, error: why };
        else send({ type: 'notice', text: `${why}，已忽略` });
      } else {
        // 工作台优先：同一轮里若还带了 html-form 围栏，丢掉
        const leftover = splitArtifact(visible);
        if (leftover) {
          visible = leftover.content;
          artifactHtml = undefined;
        }
      }
    }

    const deepUsage = normalizeUsage(result?.usage);
    // 阶段 1：先落库 Hermes 的调研正文——即使下游 GUI Synthesizer 失败或超时，调研结论也绝不丢失
    const assistantNode = addNode(sessionId, {
      parentId: userNode.id,
      role: 'assistant',
      deep: true,
      content: visible,
      artifactHtml,
      reasoning: reasoning || undefined,
      model: session.model,
      usage: deepUsage || undefined,
      tools: toolLog.length
        ? toolLog.map((t) => ({ tool: t.tool, label: t.label, status: t.status, ms: t.ms }))
        : undefined,
    });
    setLeaf(sessionId, assistantNode?.id || userNode.id);
    if (assistantNode) {
      // 1. 将 t0 阶段挂在 userNode 上的深度文本附件等冷细节确定性重绑至新落盘的 assistant Block
      try {
        rebindPendingUserDetails(sessionId, userNode.id, assistantNode.id);
      } catch { /* ignore */ }
      // 2. 异步归档 Hermes 服务端本轮 MCP/Shell/Browser 工具原始输出到 Tier 3 冷库（+0ms 主回复延迟；无工具调用的纯问答轮跳过网络往返）
      if (hermesIdForRun && (toolLog.length > 0 || browserPreview)) {
        void archiveHermesTurnDetails({
          sessionId,
          sessionTitle: liveSession.title || session.title || '新对话',
          hermesSessionId: hermesIdForRun,
          blockId: assistantNode.id,
          nodeId: assistantNode.id,
          toolLog: toolLog.map((t) => ({ tool: t.tool, label: t.label, status: t.status, ms: t.ms })),
          sourceCreatedAt: assistantNode.createdAt,
        });
      }
    }
    if (deepUsage) {
      recordUsage({
        sessionId,
        nodeId: assistantNode?.id || null,
        source: surface ? 'action' : 'deep',
        model: 'hermes-agent',
        usage: deepUsage,
      });
    }
    out.assistantNode = assistantNode;
    out.visible = visible;
    out.artifactHtml = artifactHtml;

    let surfaceHandled = false;   // 这一轮真的开出/更新了工作台（围栏里是补丁时不算）
    let surfaceAttempted = parsed !== undefined || !!briefExtracted;
    if (briefExtracted && assistantNode) {
      flush();
      if (!briefExtracted.brief) {
        const why = briefExtracted.error || 'ui-brief 解析失败';
        if (surface) out.surfaceResult = { ok: false, error: why };
        else send({ type: 'notice', text: `工作台简报无效，已忽略：${why}` });
      } else if (surface) {
        // 动作轮的 ui-brief：交给 GUI Synthesizer 做增量补丁编译
        const compiled = await synthesizeSurfaceStream({
          mode: 'patch',
          baseSurface: surface,
          brief: briefExtracted.brief,
          proseSummary: visible,
          allowScripts,
          emit: (se) => send(se),
        });
        if (compiled.usage) {
          recordUsage({
            sessionId,
            nodeId: assistantNode.id,
            source: 'gui',
            model: compiled.model || guiAgentModel(),
            usage: compiled.usage,
          });
        }
        if (compiled.mode !== 'patch' || !compiled.ok || !compiled.patch) {
          const why = compiled.errors.join('；') || 'GUI 子代理补丁编译失败';
          out.surfaceResult = { ok: false, error: why };
          send({ type: 'surface_end', streamId: compiled.streamId, ok: false, error: why, trace: compiled.trace });
        } else {
          try {
            const { changedPaths, warnings } = await surfaces.applyModelPatch(surface.id, { patch: compiled.patch });
            out.surfaceResult = { ok: true, changedPaths, warnings: [...compiled.warnings, ...warnings] };
            out.surfaceId = surface.id;
            out.snapshot = surfaces.snapshot(surface.id);
            surfaceHandled = true;
            send({
              type: 'surface_end',
              streamId: compiled.streamId,
              ok: true,
              surfaceId: surface.id,
              surface: out.snapshot,
              changedComponentIds: compiled.changedComponentIds,
              changedPaths,
              trace: compiled.trace,
            });
          } catch (err) {
            const why = errorMessage(err);
            out.surfaceResult = { ok: false, error: why };
            send({ type: 'surface_end', streamId: compiled.streamId, ok: false, error: why, trace: compiled.trace });
          }
        }
      } else {
        // 阶段 2（双 Agent 分工）：先落盘 ui-brief 供失败独立重试，再由 GUI Synthesizer 流式装配工作台
        savePendingBrief({
          sessionId,
          anchorNodeId: assistantNode.id,
          hermesGen: session.hermesGen || 0,
          brief: briefExtracted.brief,
          userPrompt: rawUserPrompt || prompt.slice(0, 800),
          proseSummary: visible.slice(0, 1200),
          allowScripts,
          createdAt: Date.now(),
        });
        const compiled = await synthesizeSurfaceStream({
          mode: 'create',
          brief: briefExtracted.brief,
          userPrompt: rawUserPrompt || prompt.slice(0, 800),
          proseSummary: visible,
          allowScripts,
          emit: (se) => send(se),
        });
        if (compiled.usage) {
          recordUsage({
            sessionId,
            nodeId: assistantNode.id,
            source: 'gui',
            model: compiled.model || guiAgentModel(),
            usage: compiled.usage,
          });
        }
        if (compiled.mode !== 'create' || !compiled.ok || !compiled.surface) {
          const why = compiled.errors.join('；') || '工作台编译未通过校验';
          markPendingBriefError(assistantNode.id, why);
          send({
            type: 'surface_end',
            streamId: compiled.streamId,
            ok: false,
            error: why,
            trace: compiled.trace,
            retryNodeId: assistantNode.id,
          });
        } else {
          try {
            const created = await surfaces.create({
              sessionId,
              anchorNodeId: assistantNode.id,
              surface: compiled.surface,
              hermesGen: session.hermesGen || 0,
              buildTrace: compiled.trace,
            });
            clearPendingBrief(assistantNode.id);
            out.surfaceId = created.surface.id;
            out.snapshot = surfaces.snapshot(created.surface.id);
            surfaceHandled = true;
            send({
              type: 'surface_end',
              streamId: compiled.streamId,
              ok: true,
              surfaceId: created.surface.id,
              surface: out.snapshot,
              trace: compiled.trace,
            });
          } catch (err) {
            const why = errorMessage(err);
            markPendingBriefError(assistantNode.id, why);
            send({
              type: 'surface_end',
              streamId: compiled.streamId,
              ok: false,
              error: why,
              trace: compiled.trace,
              retryNodeId: assistantNode.id,
            });
          }
        }
      }
    } else if (hasStreamSurface && streamCompiler && assistantNode) {
      surfaceAttempted = true;
      flush();
      const compiled = streamCompiler.finalize();
      if (compiled.mode === 'patch' && surface) {
        if (!compiled.ok || !compiled.patch) {
          const why = compiled.errors.join('；') || '流式工作台补丁无效';
          out.surfaceResult = { ok: false, error: why };
          send({ type: 'surface_end', streamId: streamCompiler.streamId, ok: false, error: why, trace: compiled.trace });
        } else {
          try {
            const { changedPaths, warnings } = await surfaces.applyModelPatch(surface.id, { patch: compiled.patch });
            out.surfaceResult = { ok: true, changedPaths, warnings: [...compiled.warnings, ...warnings] };
            out.surfaceId = surface.id;
            out.snapshot = surfaces.snapshot(surface.id);
            surfaceHandled = true;
            send({
              type: 'surface_end',
              streamId: streamCompiler.streamId,
              ok: true,
              surfaceId: surface.id,
              surface: out.snapshot,
              changedComponentIds: compiled.changedComponentIds,
              changedPaths,
              trace: compiled.trace,
            });
          } catch (err) {
            const why = errorMessage(err);
            out.surfaceResult = { ok: false, error: why };
            send({ type: 'surface_end', streamId: streamCompiler.streamId, ok: false, error: why, trace: compiled.trace });
          }
        }
      } else if (compiled.mode === 'create') {
        if (!compiled.ok || !compiled.surface) {
          const why = compiled.errors.join('；') || '流式工作台未通过校验';
          send({ type: 'surface_end', streamId: streamCompiler.streamId, ok: false, error: why, trace: compiled.trace });
          send({ type: 'notice', text: `工作台未通过校验，已忽略：${why}` });
        } else {
          try {
            const created = await surfaces.create({
              sessionId,
              anchorNodeId: assistantNode.id,
              surface: compiled.surface,
              hermesGen: session.hermesGen || 0,
              buildTrace: compiled.trace,
            });
            out.surfaceId = created.surface.id;
            out.snapshot = surfaces.snapshot(created.surface.id);
            surfaceHandled = true;
            send({
              type: 'surface_end',
              streamId: streamCompiler.streamId,
              ok: true,
              surfaceId: created.surface.id,
              surface: out.snapshot,
              trace: compiled.trace,
            });
          } catch (err) {
            const why = errorMessage(err);
            send({ type: 'surface_end', streamId: streamCompiler.streamId, ok: false, error: why, trace: compiled.trace });
            send({ type: 'notice', text: `工作台未通过校验，已忽略：${why}` });
          }
        }
      }
    } else if (parsed !== undefined) {
      // 工作台是独立文件：先把会话树落盘，避免「有工作台、没有锚点消息」的孤儿
      flush();
      if (surface) {
        // 动作轮只接受补丁：整份重画会绕过版本与冲突规则
        if (!isPlainObject(parsed) || !isPlainObject(parsed.patch)) {
          out.surfaceResult = { ok: false, error: '动作轮只接受补丁（{"patch": {...}}）' };
        } else {
          try {
            const { changedPaths, warnings } = await surfaces.applyModelPatch(surface.id, parsed);
            out.surfaceResult = { ok: true, changedPaths, warnings };
            surfaceHandled = true;
            // 自动修正是协议合规性的最好反馈：落日志，别只留在动作记录里
            if (warnings.length) console.warn(`[surface] ${surface.id} 补丁自动修正 ${warnings.length} 处：`, warnings.join('；'));
          } catch (err) {
            out.surfaceResult = { ok: false, error: errorMessage(err) };
          }
        }
      } else if (isPlainObject(parsed) && isPlainObject(parsed.patch)) {
        // 普通对话里混进来的补丁：工作台只能被动作轮更新，忽略并明说
        send({ type: 'notice', text: '普通对话里的补丁已忽略：更新工作台请点面板里的按钮' });
      } else {
        // 工作台锚在这条回答上：回退/切分支后它跟着这条消息一起失效
        try {
          const created = await surfaces.create({ sessionId, anchorNodeId: assistantNode.id, surface: parsed, hermesGen: session.hermesGen || 0 });
          out.surfaceId = created.surface.id;
          out.snapshot = surfaces.snapshot(created.surface.id);
          surfaceHandled = true;
          if (created.warnings.length) {
            // 同补丁路径：修正是协议反馈，用户 notice 之外还要留服务端日志
            console.warn(`[surface] ${created.surface.id} 创建自动修正 ${created.warnings.length} 处：`, created.warnings.join('；'));
            send({ type: 'notice', text: `工作台已生成（自动修正 ${created.warnings.length} 处）` });
          }
        } catch (err) {
          send({ type: 'notice', text: `工作台未通过校验，已忽略：${errorMessage(err)}` });
        }
      }
    }

    // 只有围栏、没有正文的回合：给消息树留一句可读的痕迹。
    // 成败要等工作台处理完才知道，所以痕迹在这里补写——节点已经落库，改完要再落一次。
    if (!visible.trim() && surfaceAttempted) {
      const ignoredPatch = !surface && isPlainObject(parsed) && isPlainObject(parsed.patch);
      visible = surfaceHandled ? (surface ? '（已更新工作台）' : '（已生成工作台）')
        : surface ? '（工作台更新失败）' : ignoredPatch ? '（补丁已忽略）' : '（工作台未生成）';
      if (assistantNode) updateNodeContent(sessionId, assistantNode.id, visible);
      out.visible = visible;
    }

    const freshForBudget = getSession(sessionId);
    const budgetHint = freshForBudget ? toBudgetCheckpointHint(activeCheckpointForPath(freshForBudget)) : null;
    send({
      type: 'end',
      assistantId: assistantNode?.id || null,
      content: visible,
      ...(deepUsage ? { usage: deepUsage } : {}),
      ...(freshForBudget ? { contextBudget: computeSessionContextBudget(freshForBudget, budgetHint) } : {}),
      ...(artifactHtml ? { artifactHtml } : {}),
      ...(out.surfaceId ? { surfaceId: out.surfaceId, surface: out.snapshot } : {}),
    });
    send({ type: 'title', title: getSession(sessionId)?.title || '新对话' });
  } else {
    // 中止/失败：提问已经落库了，分支停在这条提问上，重试时可以复用它
    if (userNode) setLeaf(sessionId, userNode.id);
    send({ type: 'end', assistantId: null });
  }

  return out;
  } finally {
    if (!surface) clearInflightDeep(sessionId);
    // 按引用释放：如果队列已经取走并换成新锁，这里对不上，绝不能误删
    finishDeepRun(sessionId, lock);
  }
}

/** 执行一个已落库的工作台动作：动作节点 → hermes 回合 → 补丁 → 动作状态 */
export async function runSurfaceAction(
  session: SessionTree,
  surface: Surface,
  action: SurfaceAction,
  drafts: DraftEntry[],
  send: (event: any) => void,
  payload: unknown,
) {
  const userNode = addNode(session.id, {
    parentId: session.leafId || null,
    role: 'user',
    content: describeAction(surface, action),
    deep: true,
  });
  if (userNode) setLeaf(session.id, userNode.id);
  // 动作记录马上要落盘：先把会话树（含这条动作节点）写盘，重启后两边的痕迹对得上
  flush();
  await surfaces.markActionRunning(surface.id, action.id, userNode?.id || null);
  send({ type: 'action', actionId: action.id, state: 'running', userNodeId: userNode?.id || null });

  // L1 纯视图重构（Button.scope === 'ui_only'）：直达 GUI Synthesizer 局部打补丁，无需唤醒 Hermes
  const sourceComp = surface.components.find((c: { id: string }) => c.id === action.sourceComponentId);
  if (sourceComp?.type === 'Button' && sourceComp.scope === 'ui_only') {
    let error: string | null = null;
    let changedPaths: string[] = [];
    let assistantNodeId: string | null = null;
    try {
      const compiled = await synthesizeSurfaceStream({
        mode: 'patch',
        baseSurface: surface,
        actionRequest: { action, drafts, payload },
        allowScripts: true,
        emit: (se) => send(se),
      });
      if (compiled.usage) {
        recordUsage({
          sessionId: session.id,
          nodeId: userNode?.id || null,
          source: 'gui',
          model: compiled.model || guiAgentModel(),
          usage: compiled.usage,
        });
      }
      if (compiled.mode !== 'patch' || !compiled.ok || !compiled.patch) {
        error = compiled.errors.join('；') || '视图调整未通过校验';
        send({ type: 'surface_end', streamId: compiled.streamId, ok: false, error, trace: compiled.trace });
      } else {
        const applied = await surfaces.applyModelPatch(surface.id, { patch: compiled.patch });
        changedPaths = applied.changedPaths;
        const assistantNode = userNode
          ? addNode(session.id, {
              parentId: userNode.id,
              role: 'assistant',
              deep: true,
              content: `已直接调整工作台视图（${actionLabel(surface, action)}）。`,
              model: session.model,
            })
          : null;
        if (assistantNode) {
          setLeaf(session.id, assistantNode.id);
          assistantNodeId = assistantNode.id;
        }
        const snap = surfaces.snapshot(surface.id);
        send({
          type: 'surface_end',
          streamId: compiled.streamId,
          ok: true,
          surfaceId: surface.id,
          surface: snap,
          changedComponentIds: compiled.changedComponentIds,
          changedPaths,
          trace: compiled.trace,
        });
        await surfaces.markActionDone(surface.id, action.id, {
          assistantNodeId,
          resultingRevision: surfaces.get(surface.id).revision,
          patchSummary: { changedPaths, warnings: [...compiled.warnings, ...applied.warnings] },
        });
      }
    } catch (err) {
      error = errorMessage(err, '视图调整失败');
    }
    if (error) {
      try {
        await surfaces.markActionFailed(surface.id, action.id, error);
      } catch { /* 会话可能已删 */ }
    }
    send({
      type: 'action_end',
      actionId: action.id,
      state: error ? 'failed' : 'done',
      error,
      assistantId: assistantNodeId,
      changedPaths,
      surface: surfaces.snapshot(surface.id),
    });
    return;
  }

  let turn;
  try {
    turn = await runDeepTurn({
      session,
      userNode,
      prompt: buildActionPrompt(surface, payload !== undefined ? { ...action, payload } : action, drafts),
      send,
      surface,
    });
  } catch (err) {
    // runDeepTurn 已经兜住 hermes 的错误；走到这里说明服务端自身出错。
    // 锁由 runDeepTurn 的 finally 按引用释放，这里不要再 delete——会误伤队列刚占的下一把锁。
    console.error('[surface] 动作执行异常：', err);
    const message = errorMessage(err, '服务端错误');
    await surfaces.markActionFailed(surface.id, action.id, message);
    send({ type: 'action_end', actionId: action.id, state: 'failed', error: message, surface: surfaces.snapshot(surface.id) });
    return;
  }

  const patch = turn.surfaceResult;
  const error = turn.streamError
    ? turn.streamError.message || '执行失败'
    : patch && !patch.ok ? patch.error : null;
  try {
    if (error) {
      await surfaces.markActionFailed(surface.id, action.id, error);
    } else {
      await surfaces.markActionDone(surface.id, action.id, {
        assistantNodeId: turn.assistantNode?.id || null,
        resultingRevision: patch ? surfaces.get(surface.id).revision : null,
        patchSummary: patch ? { changedPaths: patch.changedPaths, warnings: patch.warnings } : null,
      });
    }
  } catch (err) {
    // 执行期间会话被删了：工作台和动作记录都已经不在，收尾直接跳过
    console.error('[surface] 动作收尾失败：', errorMessage(err));
    return;
  }
  send({
    type: 'action_end',
    actionId: action.id,
    state: error ? 'failed' : 'done',
    error,
    assistantId: turn.assistantNode?.id || null,
    changedPaths: patch?.changedPaths || [],
    surface: surfaces.snapshot(surface.id),
  });
}

/** 锁空出来之后接着跑排队的动作（没人盯着也跑：客户端靠轮询对账） */
export async function pumpSurfaceQueue(sessionId: string): Promise<void> {
  const queue = surfaceQueue.get(sessionId);
  if (!queue?.length || deepRuns.has(sessionId)) return;
  const next = queue.shift();
  if (!queue.length) surfaceQueue.delete(sessionId);
  const session = getSession(sessionId);
  if (!session) return;
  let surface;
  let action;
  try {
    ({ surface, action } = surfaces.action(next.surfaceId, next.actionId));
  } catch {
    return;   // 工作台没了（会话被删）：队列已空
  }
  if (surface.status !== 'active') {
    // 排队期间工作台被归档（切分支）：动作不能执行，但要留痕，别让它永远停在「排队中」
    if (action.state === 'queued') {
      await surfaces.markActionFailed(surface.id, action.id, '工作台已归档，排队中的动作已取消');
    }
    void pumpSurfaceQueue(sessionId);
    return;
  }
  if (action.state !== 'queued') {
    void pumpSurfaceQueue(sessionId);
    return;
  }
  const lock = beginDeepRun(sessionId, { surfaceId: surface.id, actionId: action.id });
  try {
    await runSurfaceAction(session, surface, action, next.drafts, () => {}, next.payload);
  } catch (err) {
    console.error('[surface] 队列执行失败：', err);
  } finally {
    // runDeepTurn 正常结束已经按同一引用释放并 kick 队列；没跑到才由这里兜底
    if (releaseDeepRun(sessionId, lock)) void pumpSurfaceQueue(sessionId);
  }
}

/* ---------------- 服务重启 mid-run 孤儿深度任务恢复 ---------------- */

const INFLIGHT_PREFIX = 'inflight_deep:';

export interface InflightDeepRecord {
  sessionId: string;
  hermesId: string;
  hermesGen: number;
  userNodeId: string;
  startedAt: number;
}

function saveInflightDeep(rec: InflightDeepRecord): void {
  try {
    getDb().upsert('meta', { key: `${INFLIGHT_PREFIX}${rec.sessionId}`, value: JSON.stringify(rec) });
  } catch (err) {
    console.warn('[deep-recover] 写入在途记录失败：', errorMessage(err));
  }
}

export function clearInflightDeep(sessionId: string): void {
  try {
    getDb().delete('meta', { key: `${INFLIGHT_PREFIX}${sessionId}` });
  } catch {
    /* ignore */
  }
}

function listInflightDeep(): InflightDeepRecord[] {
  const out: InflightDeepRecord[] = [];
  try {
    for (const row of getDb().all('meta')) {
      const key = typeof row.key === 'string' ? row.key : '';
      if (!key.startsWith(INFLIGHT_PREFIX)) continue;
      const parsed = parseJson(typeof row.value === 'string' ? row.value : '');
      if (
        isPlainObject(parsed)
        && typeof parsed.sessionId === 'string'
        && typeof parsed.hermesId === 'string'
        && typeof parsed.userNodeId === 'string'
        && typeof parsed.startedAt === 'number'
      ) {
        out.push({
          sessionId: parsed.sessionId,
          hermesId: parsed.hermesId,
          hermesGen: typeof parsed.hermesGen === 'number' ? parsed.hermesGen : 0,
          userNodeId: parsed.userNodeId,
          startedAt: parsed.startedAt,
        });
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

/**
 * 从 Hermes `/api/sessions/:id/messages` 列表里识别「本轮已结束的最终助手回复」。
 * Hermes 末尾常附带 `role: "session_meta"` 元数据行且 `timestamp` 为浮点秒，需一并兼容。
 */
export function extractRecoveredReply(
  messages: HermesStoredMessage[],
  startedAt: number,
): { done: false } | { done: true; content: string; reasoning: string } {
  const visible = messages.filter((m) => m && m.role && m.role !== 'session_meta' && m.role !== 'system');
  let lastUserIdx = -1;
  for (let i = visible.length - 1; i >= 0; i--) {
    if (visible[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return { done: false };
  const tail = visible.slice(lastUserIdx + 1);
  if (!tail.length) return { done: false };
  const last = tail[tail.length - 1];
  if (last.role !== 'assistant') return { done: false };
  if (Array.isArray(last.tool_calls) && last.tool_calls.length > 0) return { done: false };
  if (last.finish_reason === 'tool_calls') return { done: false };

  const rawTs = typeof last.timestamp === 'number'
    ? last.timestamp
    : typeof last.timestamp === 'string'
      ? Number(last.timestamp)
      : NaN;
  const tsMs = Number.isFinite(rawTs) && rawTs > 0 ? (rawTs < 1e12 ? rawTs * 1000 : rawTs) : 0;
  // 防止把上一轮历史回答误判成本轮：留 15 秒时钟漂移缓冲
  if (tsMs > 0 && tsMs < startedAt - 15_000) return { done: false };

  const content = typeof last.content === 'string' ? last.content : '';
  if (!content.trim()) return { done: false };
  const reasoning = typeof last.reasoning_content === 'string'
    ? last.reasoning_content
    : typeof last.reasoning === 'string'
      ? last.reasoning
      : '';
  return { done: true, content, reasoning };
}

async function persistRecoveredAssistant(
  rec: InflightDeepRecord,
  content: string,
  reasoning: string,
  fetchedMessages?: HermesStoredMessage[],
): Promise<boolean> {
  const session = getSession(rec.sessionId);
  if (!session || (session.hermesGen || 0) !== rec.hermesGen || session.leafId !== rec.userNodeId) {
    return false;
  }
  const userNode = findNode(session, rec.userNodeId);
  if (!userNode) return false;

  if (!session.hermesId) updateSession(rec.sessionId, { hermesId: rec.hermesId });
  if (session.deepSeedPending) updateSession(rec.sessionId, { deepSeedPending: false });

  let streamCompiler: SurfaceStreamCompiler | null = null;
  let streamProse = '';
  const splitter = new StreamingFenceSplitter({
    onProse: (piece) => { streamProse += piece; },
    onFenceStart: () => {
      streamCompiler = new SurfaceStreamCompiler({ mode: 'create' });
      streamCompiler.start();
    },
    onFenceChunk: (chunk) => { streamCompiler?.feed(chunk); },
    onFenceEnd: () => {},
  });
  splitter.feed(content);
  splitter.flush();

  const hasStreamOps = !!streamCompiler;
  const rawVisible = hasStreamOps ? streamProse.trim() : content;
  const briefExtracted = hasStreamOps ? null : extractUiBrief(rawVisible);
  const proseAfterBrief = briefExtracted ? briefExtracted.content : rawVisible;
  const artifact = (hasStreamOps || briefExtracted) ? null : splitArtifact(proseAfterBrief);
  let visible = artifact?.content ?? proseAfterBrief;
  let artifactHtml = artifact?.html;
  const split = (hasStreamOps || briefExtracted) ? null : splitSurface(visible);
  const parsed = split && !split.error ? parseJson(split.json) : undefined;
  if (split) {
    visible = split.content;
    if (parsed !== undefined) {
      const leftover = splitArtifact(visible);
      if (leftover) {
        visible = leftover.content;
        artifactHtml = undefined;
      }
    }
  }

  const assistantNode = addNode(rec.sessionId, {
    parentId: userNode.id,
    role: 'assistant',
    deep: true,
    content: visible,
    artifactHtml,
    reasoning: reasoning || undefined,
    model: session.model,
  });
  setLeaf(rec.sessionId, assistantNode?.id || userNode.id);
  if (assistantNode && fetchedMessages?.length) {
    try {
      archiveHermesMessagesToDetails({
        sessionId: rec.sessionId,
        sessionTitle: session.title || '新对话',
        blockId: assistantNode.id,
        nodeId: assistantNode.id,
        messages: fetchedMessages,
        sourceCreatedAt: assistantNode.createdAt,
      });
    } catch (err) {
      console.warn(`[deep-recover] 归档恢复轮次工具细节跳过（${rec.sessionId}）：`, errorMessage(err));
    }
  }

  let surfaceHandled = false;
  let surfaceAttempted = parsed !== undefined || !!briefExtracted;
  if (briefExtracted?.brief && assistantNode) {
    savePendingBrief({
      sessionId: rec.sessionId,
      anchorNodeId: assistantNode.id,
      hermesGen: session.hermesGen || 0,
      brief: briefExtracted.brief,
      userPrompt: userNode.content || '',
      proseSummary: visible.slice(0, 1200),
      allowScripts: true,
      createdAt: Date.now(),
    });
  } else if (hasStreamOps && streamCompiler && assistantNode) {
    surfaceAttempted = true;
    const compiled = (streamCompiler as SurfaceStreamCompiler).finalize();
    if (compiled.ok && compiled.mode === 'create' && compiled.surface) {
      flush();
      try {
        await surfaces.create({
          sessionId: rec.sessionId,
          anchorNodeId: assistantNode.id,
          surface: compiled.surface,
          hermesGen: session.hermesGen || 0,
          buildTrace: compiled.trace,
        });
        surfaceHandled = true;
      } catch (err) {
        console.warn(`[deep-recover] 恢复的流式工作台未通过校验（${rec.sessionId}）：`, errorMessage(err));
      }
    }
  } else if (parsed !== undefined && assistantNode && !(isPlainObject(parsed) && isPlainObject(parsed.patch))) {
    flush();
    try {
      await surfaces.create({
        sessionId: rec.sessionId,
        anchorNodeId: assistantNode.id,
        surface: parsed,
        hermesGen: session.hermesGen || 0,
      });
      surfaceHandled = true;
    } catch (err) {
      console.warn(`[deep-recover] 恢复的工作台未通过校验（${rec.sessionId}）：`, errorMessage(err));
    }
  }

  if (!visible.trim() && surfaceAttempted && assistantNode) {
    visible = surfaceHandled ? '（已生成工作台）' : '（工作台未生成）';
    updateNodeContent(rec.sessionId, assistantNode.id, visible);
  }
  return true;
}

/**
 * 服务启动时扫描中断前遗留的在途深度对话，挂起后台只读轮询（绝不重发提问），
 * 等 Hermes 侧跑完后把完整结果（含工作台/表单）补回落库。
 */
export function recoverOrphanDeepRuns(): number {
  const pending = listInflightDeep();
  if (!pending.length) return 0;

  const pollMs = Math.max(50, Number(process.env.DEEP_RECOVER_POLL_MS) || 3000);
  const maxMs = Math.max(500, Number(process.env.DEEP_RECOVER_MAX_MS) || 300_000);
  let started = 0;

  for (const rec of pending) {
    const session = getSession(rec.sessionId);
    if (
      !hermesConfigured()
      || !session
      || (session.hermesGen || 0) !== rec.hermesGen
      || session.leafId !== rec.userNodeId
      || deepRuns.has(rec.sessionId)
    ) {
      clearInflightDeep(rec.sessionId);
      continue;
    }

    const lock = beginDeepRun(rec.sessionId, { startedAt: rec.startedAt, recovering: true });
    started += 1;

    void (async () => {
      const startAt = Date.now();
      let miss404 = 0;
      try {
        while (Date.now() - startAt <= maxMs) {
          const live = getSession(rec.sessionId);
          if (!live || (live.hermesGen || 0) !== rec.hermesGen || live.leafId !== rec.userNodeId) {
            return;
          }
          const fetched = await fetchHermesMessages(rec.hermesId);
          if (fetched.status === 404) {
            miss404 += 1;
            if (miss404 >= 3) {
              console.warn(`[deep-recover] Hermes 中无会话 ${rec.hermesId}，结束恢复`);
              return;
            }
          } else if (fetched.ok) {
            miss404 = 0;
            const reply = extractRecoveredReply(fetched.messages, rec.startedAt);
            if (reply.done) {
              const saved = await persistRecoveredAssistant(rec, reply.content, reply.reasoning, fetched.messages);
              if (saved) console.log(`[deep-recover] 已从 Hermes 补回会话 ${rec.sessionId} 的中断回答`);
              return;
            }
          }
          await new Promise((r) => setTimeout(r, pollMs));
        }
        console.warn(`[deep-recover] 会话 ${rec.sessionId} 恢复超时，释放锁`);
      } catch (err) {
        console.warn(`[deep-recover] 恢复异常（${rec.sessionId}）：`, errorMessage(err));
      } finally {
        clearInflightDeep(rec.sessionId);
        finishDeepRun(rec.sessionId, lock);
      }
    })();
  }
  return started;
}

/**
 * 将已拉回的 Hermes 消息数组中的本轮工具调用（MCP / Shell / Browser）归档至 Tier 3 冷库。
 * 聊天主链路与崩溃恢复链路共用此实现，避免双份解析逻辑分叉。
 */
function archiveHermesMessagesToDetails(opts: {
  sessionId: string;
  sessionTitle: string;
  blockId: string;
  nodeId: string;
  messages: HermesStoredMessage[];
  toolLog?: Array<{ tool: string; label: string; status: string; ms?: number }>;
  sourceCreatedAt: number;
}): number {
  if (!getSession(opts.sessionId)) return 0;
  const archivedTitles: string[] = [];

  if (opts.messages.length) {
    // 截取本轮（最近一条 user 消息之后）产生的工具调用与工具原始输出
    let lastUserIdx = -1;
    for (let i = opts.messages.length - 1; i >= 0; i -= 1) {
      if (opts.messages[i]?.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const turnMsgs = lastUserIdx >= 0 ? opts.messages.slice(lastUserIdx + 1) : opts.messages.slice(-16);
    const argsByCallId = new Map<string, { name: string; args: unknown }>();
    for (const m of turnMsgs) {
      const tcs = Array.isArray(m?.tool_calls) ? m.tool_calls : [];
      for (const rawTc of tcs) {
        if (!rawTc || typeof rawTc !== 'object') continue;
        const tc = rawTc as Record<string, unknown>;
        const fn = tc.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : null;
        const callId = String(tc.id || '').trim();
        const name = String(fn?.name || tc.name || '').trim();
        const args = fn?.arguments ?? tc.arguments ?? null;
        if (callId) argsByCallId.set(callId, { name, args });
      }
    }

    let toolSeq = 0;
    for (const m of turnMsgs) {
      if (m?.role !== 'tool') continue;
      const output = String(m.content || '').trim();
      if (!output) continue;
      const callId = String(m.tool_call_id || '').trim();
      const metaCall = callId ? argsByCallId.get(callId) : undefined;
      const toolName = String(m.tool_name || metaCall?.name || 'tool').trim() || 'tool';
      // 跳过只读记忆逃生工具，避免把历史 Block/细节二次归档进 Tier 3 造成递归膨胀
      if (
        toolName === 'memory_read_block'
        || toolName === 'memory_read_detail'
        || toolName === 'memory_list_session_blocks'
        || toolName === 'memory_search_details'
      ) continue;
      toolSeq += 1;
      const isMcp = /^mcp[_:-]/i.test(toolName) || toolName.includes('__');
      const preview = output.replace(/\s+/g, ' ').slice(0, 80);
      const title = `${toolName}：${preview}`.slice(0, 140);
      saveBlockDetail({
        id: `dt-ht-${opts.blockId.slice(0, 12)}-${toolSeq}`,
        sessionId: opts.sessionId,
        blockId: opts.blockId,
        nodeId: opts.nodeId,
        kind: isMcp ? 'mcp_tool' : 'tool_call',
        toolName,
        title,
        payload: {
          toolName,
          toolCallId: callId || null,
          args: metaCall?.args ?? null,
          output,
        },
        sourceCreatedAt: opts.sourceCreatedAt,
      });
      archivedTitles.push(`${toolName}(${preview.slice(0, 36)})`);
      if (toolSeq >= 12) break;
    }
  }

  if (!archivedTitles.length && opts.toolLog?.length) {
    const summary = opts.toolLog.map((t) => `${t.tool}:${t.label}`).slice(0, 6).join('；');
    saveBlockDetail({
      id: `dt-tl-${opts.blockId.slice(0, 14)}`,
      sessionId: opts.sessionId,
      blockId: opts.blockId,
      nodeId: opts.nodeId,
      kind: 'tool_call',
      toolName: opts.toolLog[0]?.tool || 'deep_tool',
      title: summary.slice(0, 140) || '深度工具调用日志',
      payload: { tools: opts.toolLog },
      sourceCreatedAt: opts.sourceCreatedAt,
    });
    archivedTitles.push(summary.slice(0, 120));
  }

  if (archivedTitles.length && getSession(opts.sessionId)) {
    indexDetailMetaSlice({
      sessionId: opts.sessionId,
      blockId: opts.blockId,
      nodeId: opts.nodeId,
      title: opts.sessionTitle,
      sourceCreatedAt: opts.sourceCreatedAt,
      content: `[深度工具回执] ${archivedTitles.join('；')}`,
    });
  }
  return archivedTitles.length;
}

/**
 * 异步归档 Hermes 深度轮次的 MCP / Shell / Browser 原始工具输出至 Tier 3 外部细节冷库。
 * 绝不阻塞主对话完成，绝不将原始工具输出塞进 sessions 内存或 searchChunks 向量池（只落 1 条 ≤320 字回执切片）。
 */
async function archiveHermesTurnDetails(opts: {
  sessionId: string;
  sessionTitle: string;
  hermesSessionId: string;
  blockId: string;
  nodeId: string;
  toolLog: Array<{ tool: string; label: string; status: string; ms?: number }>;
  sourceCreatedAt: number;
}): Promise<void> {
  try {
    if (!getSession(opts.sessionId)) return;
    const fetched = await fetchHermesMessages(opts.hermesSessionId, 40);
    archiveHermesMessagesToDetails({
      sessionId: opts.sessionId,
      sessionTitle: opts.sessionTitle,
      blockId: opts.blockId,
      nodeId: opts.nodeId,
      messages: fetched.ok ? fetched.messages : [],
      toolLog: opts.toolLog,
      sourceCreatedAt: opts.sourceCreatedAt,
    });
  } catch (err) {
    console.warn(`[block-store] Hermes 工具细节归档跳过（${opts.sessionId}）：`, errorMessage(err));
  }
}

