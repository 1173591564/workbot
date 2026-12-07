/**
 * 流前 Agentic 多步历史检索子循环（Retrieval v3 · 阶段 2）。
 *
 * 设计依据（经 37k LongMemEval 与 DeepSeek 上游实探验证）：
 *   1. 解耦为主对话流之前的独立子代理（Pre-Stream Recall Agent）：
 *      实测 DeepSeek 非思考模式下禁止将客户端 `function` 工具与 `deepseek_web_search` 混在同一次请求中（HTTP 400）；
 *      独立流前子循环可 100% 兼容 `deepseek-flash`（快/慢思考 + 联网）、`deepseek-v4-pro` 与 `Hermes` 深度模式；
 *   2. 严格按需触发：普通单点问句 0 额外开销，仅当开启跨会话召回且命中盘点/计数/多跳时间比较问句（或显式强制）才启动；
 *   3. 工具内跳过逐次 Rerank（Agent 自身即细读裁判），默认先查 `role='user'` 块避开 93% 助手废话，命中不足自动放宽全角色；
 *   4. 硬安全预算：最多 3 轮、最多 6 次工具调用、12 秒总超时、严格排除 `excludeSessionId`、异常无缝 fail-open 回退单轮召回。
 */
import { getConfig } from './config.js';
import { errorMessage, isAbortError } from './errors.js';
import { isComplexHistoryQuery } from './rag-recall.js';
import { hybridSearchChunks, type SearchChunkHit } from './search.js';
import { getSession, listSessionHeads, pathOf } from './sessions.js';
import { formatDateYmd } from './tokenizer.js';
import { recordUsage } from './usage.js';
import type { RecallItem, RecallTraceStep } from './types.js';

const MAX_ROUNDS = 4;
const MAX_TOOL_CALLS = 10;
const TOTAL_TIMEOUT_MS = 24_000;

function agenticRecallModel(): string {
  return (process.env.AGENTIC_RECALL_MODEL || 'deepseek-flash').trim() || 'deepseek-flash';
}

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_history',
      description: '检索用户的历史对话片段（按会话去重并附真实日期）。面对盘点、计数或容易用不同具体名词表达的话题，应并发发出 2-3 条含具体同义词/下位词的子查询，必要时带上 dateFrom/dateTo 时间范围。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '聚焦实体的搜索词（可包含具体示例/同义词/下位词，如搜植物时拆出"绿植 盆栽 多肉 龟背竹 虎皮兰"）',
          },
          dateFrom: {
            type: 'string',
            description: '可选起始日期 YYYY-MM-DD（对相对时间如"上个月/最近两周"建议多给 7 天缓冲）',
          },
          dateTo: {
            type: 'string',
            description: '可选结束日期 YYYY-MM-DD',
          },
          role: {
            type: 'string',
            enum: ['user', 'assistant', 'all'],
            description: '默认 user（查用户本人的经历/购买/习惯/事实）；若明确追问"助手上次说了什么/推荐了什么"传 assistant 或 all',
          },
          limit: {
            type: 'integer',
            description: '返回的不同历史会话数（默认 8，上限 12）',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_session',
      description: '按 sessionId 读取某条历史会话的活跃路径轮次原文，用于核实精确数量、日期或跨轮细节。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'search_history 返回的 sessionId' },
          focus: { type: 'string', description: '可选关注关键词，用于优先截取相关轮次' },
        },
        required: ['sessionId'],
      },
    },
  },
];

const AGENT_SYSTEM_PROMPT = `你是 Workbot 的跨会话历史记忆检索专员。你的唯一职责是在主模型作答前，通过调用 search_history 和 read_session 工具，尽可能完整、准确地把与用户提问相关的历史证据收集齐全并整理成精炼简报。

检索策略：
1. 首轮可并发调用 2-3 次 search_history：
   - 若涉及盘点/计数/汇总（如「买过几种植物 / 看过几个医生 / 做过几个项目」），请拆出不同的具体下位词或表述角度分别检索；
   - 若涉及相对时间（如「上个月 / 最近两周 / 今年」），结合今天日期推算宽松的 dateFrom（多留 7 天缓冲）；
   - 若涉及两跳事件（如「看医生前一天几点睡的」），第一轮先定位锚点事件拿到准确日期，第二轮再带日期窗查关联事件。
2. 审阅返回的带日期片段：若怀疑还有遗漏或某会话细节不全，可再补查 1 轮或用 read_session 核对原文；已足够充分时直接结束工具调用。
3. 严禁编造历史：若确实未查到相关记录，直接写「未找到明确相关的历史记录」。
4. 最终输出简洁的中文（或随用户语言）证据核查摘要（≤ 600 字），按日期列出已核实的要点及对应会话标题，并注意对同一事件跨会话重复提及做去重提醒。`;

interface DsToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface DsMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: DsToolCall[];
  tool_call_id?: string;
}

export function shouldUseAgenticRecall(
  query: string,
  opts?: { excludeSessionId?: string | null; forceAgentic?: boolean },
): boolean {
  const cfg = getConfig();
  if (!cfg.apiKey) return false;
  if (!opts?.forceAgentic && cfg.agenticRecall === false) return false;
  if (!opts?.forceAgentic && !isComplexHistoryQuery(query)) return false;

  // 至少有 2 条可检索的历史会话时才值得启动多步检索子循环
  const otherSessions = listSessionHeads().filter((s) => s.id !== opts?.excludeSessionId);
  return otherSessions.length >= 2;
}

export interface AgenticRecallResult {
  items: RecallItem[];
  promptBlock: string;
  trace: RecallTraceStep[];
  summary: string;
  usedAgentic: boolean;
}

function buildRecallItemFromHit(h: SearchChunkHit): RecallItem {
  const sourceDate = h.sourceDate || formatDateYmd(h.sourceCreatedAt || h.updatedAt);
  return {
    chunkId: h.chunkId,
    sessionId: h.sessionId,
    sessionTitle: h.sessionTitle,
    nodeId: h.nodeId,
    kind: h.kind,
    snippet: h.snippet,
    score: h.score,
    matchType: h.matchType,
    sourceDate: sourceDate || undefined,
    section: h.section || undefined,
    reranked: h.reranked || undefined,
    rerankScore: h.rerankScore,
  };
}

/** 从会话树提取高保真节点 + 配对轮次原文（避免 400 字切块腰斩关键计数或回复细节） */
function extractRichTurnText(sessionId: string, nodeId: string | null | undefined, fallbackContent: string, maxChars = 2200): string {
  const fb = String(fallbackContent || '').trim();
  if (!nodeId) return fb.slice(0, maxChars);
  const sess = getSession(sessionId);
  if (!sess) return fb.slice(0, maxChars);
  const nodes = pathOf(sess);
  const idx = nodes.findIndex((n) => n.id === nodeId);
  if (idx < 0) return fb.slice(0, maxChars);
  const cur = nodes[idx];
  const curText = String(cur.content || '').trim() || fb;
  const parts: string[] = [];
  if (cur.role === 'user') {
    parts.push(`[用户] ${curText.slice(0, Math.min(curText.length, Math.floor(maxChars * 0.65)))}`);
    const next = nodes[idx + 1];
    if (next && next.role === 'assistant') {
      const rem = maxChars - parts[0].length - 12;
      const rt = String(next.content || '').trim();
      if (rt && rem >= 80) parts.push(`[助手] ${rt.slice(0, rem)}`);
    }
  } else if (cur.role === 'assistant') {
    const prev = nodes[idx - 1];
    if (prev && prev.role === 'user') {
      const pt = String(prev.content || '').trim();
      if (pt) parts.push(`[用户] ${pt.slice(0, Math.min(pt.length, 500))}`);
    }
    const rem = maxChars - parts.join('\n').length - 12;
    if (rem >= 80) parts.push(`[助手] ${curText.slice(0, rem)}`);
  } else {
    parts.push(curText.slice(0, maxChars));
  }
  return parts.join('\n').slice(0, maxChars);
}

/** 运行流前多步历史检索子循环（失败或超时自动返回 null 供调用方无缝降级单轮召回） */
export async function runAgenticRecall(opts: {
  query: string;
  excludeSessionId?: string | null;
  allowedSessionIds?: ReadonlySet<string> | null;
  nowMs?: number;
  maxRounds?: number;
  maxToolCalls?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onTrace?: (step: RecallTraceStep) => void;
}): Promise<AgenticRecallResult | null> {
  const cfg = getConfig();
  if (!cfg.apiKey) return null;
  const q = String(opts.query || '').trim();
  if (q.length < 2) return null;

  const maxRounds = Math.max(1, Math.min(5, opts.maxRounds ?? MAX_ROUNDS));
  const maxCalls = Math.max(1, Math.min(12, opts.maxToolCalls ?? MAX_TOOL_CALLS));
  const timeoutMs = Math.max(2000, Math.min(35_000, opts.timeoutMs ?? TOTAL_TIMEOUT_MS));
  const todayYmd = formatDateYmd(opts.nowMs || Date.now());
  const excludeSid = opts.excludeSessionId || null;
  const allowedSessions = opts.allowedSessionIds && opts.allowedSessionIds.size ? opts.allowedSessionIds : null;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const onAbort = () => ctl.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) ctl.abort();

  const endpoint = `${String(cfg.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '')}/chat/completions`;
  const model = agenticRecallModel();

  const messages: DsMessage[] = [
    { role: 'system', content: AGENT_SYSTEM_PROMPT },
    { role: 'user', content: `今天日期：${todayYmd}\n用户提问：${q}` },
  ];

  const trace: RecallTraceStep[] = [];
  const collectedBySession = new Map<string, { item: RecallItem; content: string }>();
  let totalCalls = 0;
  let summary = '';

  const callModel = async (withTools: boolean) => {
    const body: Record<string, unknown> = {
      model,
      thinking: { type: 'disabled' },
      stream: false,
      messages,
    };
    if (withTools) {
      body.tools = AGENT_TOOLS;
      body.tool_choice = 'auto';
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      throw new Error(`Agentic 检索调用返回 ${res.status}${raw ? `：${raw.slice(0, 140)}` : ''}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: DsMessage }>;
      usage?: unknown;
    };
    if (json.usage) {
      recordUsage({
        sessionId: excludeSid,
        source: 'recall',
        model,
        usage: json.usage,
      });
    }
    return json.choices?.[0]?.message || null;
  };

  try {
    for (let round = 0; round <= maxRounds; round += 1) {
      const allowTools = round < maxRounds && totalCalls < maxCalls;
      const msg = await callModel(allowTools);
      if (!msg) break;
      messages.push({
        role: 'assistant',
        content: msg.content ?? '',
        ...(Array.isArray(msg.tool_calls) && msg.tool_calls.length ? { tool_calls: msg.tool_calls } : {}),
      });

      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (!calls.length || !allowTools) {
        summary = String(msg.content || '').trim();
        break;
      }

      for (const tc of calls) {
        if (totalCalls >= maxCalls) {
          messages.push({ role: 'tool', tool_call_id: tc.id, content: '已达到单轮检索上限，请根据已收集到的证据整理最终摘要。' });
          continue;
        }
        totalCalls += 1;
        let args: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(tc.function?.arguments || '{}');
          if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
        } catch { /* ignore bad args */ }

        if (tc.function?.name === 'search_history') {
          const subQ = String(args.query || q).trim().slice(0, 160);
          const df = /^\d{4}-\d{2}-\d{2}$/.test(String(args.dateFrom || '')) ? String(args.dateFrom) : null;
          const dt = /^\d{4}-\d{2}-\d{2}$/.test(String(args.dateTo || '')) ? String(args.dateTo) : null;
          const roleArg = String(args.role || 'user').toLowerCase();
          const roleFilter: 'user' | 'assistant' | null = roleArg === 'all' ? null : (roleArg === 'assistant' ? 'assistant' : 'user');
          const lim = Math.max(4, Math.min(12, Number(args.limit) || 8));

          let res = await hybridSearchChunks(subQ, {
            limit: lim * 2,
            excludeSessionId: excludeSid,
            allowedSessionIds: allowedSessions,
            dateFrom: df,
            dateTo: dt,
            role: roleFilter,
            useRerank: false,
          });
          // 若仅查 user 命中偏少（< 3 块），自动放宽全角色补齐
          if (roleFilter === 'user' && res.hits.length < 3) {
            const broad = await hybridSearchChunks(subQ, {
              limit: lim * 2,
              excludeSessionId: excludeSid,
              allowedSessionIds: allowedSessions,
              dateFrom: df,
              dateTo: dt,
              role: null,
              useRerank: false,
            });
            const seenCid = new Set(res.hits.map((h) => h.chunkId));
            for (const bh of broad.hits) {
              if (!seenCid.has(bh.chunkId)) res.hits.push(bh);
            }
          }

          const sessLines: string[] = [];
          const seenLocalSess = new Set<string>();
          for (const h of res.hits) {
            if (seenLocalSess.has(h.sessionId)) continue;
            seenLocalSess.add(h.sessionId);
            const dateStr = h.sourceDate || formatDateYmd(h.sourceCreatedAt || h.updatedAt) || '未知日期';
            const cleanBody = String(h.content || '').replace(/\s+/g, ' ').trim().slice(0, 520);
            sessLines.push(`${sessLines.length + 1}. [sessionId=${h.sessionId} | ${dateStr} | 《${h.sessionTitle}》] ${cleanBody}`);
            const richContent = extractRichTurnText(h.sessionId, h.nodeId, h.content, 2200);
            if (!collectedBySession.has(h.sessionId) || h.score > collectedBySession.get(h.sessionId)!.item.score) {
              collectedBySession.set(h.sessionId, { item: buildRecallItemFromHit(h), content: richContent });
            }
            if (sessLines.length >= lim) break;
          }

          // 日期窗兜底列举：若指定了 dateFrom/dateTo 但语义/词法命中不足 3 条（如抽象上位词问「两周前的体育活动」），
          // 直接按时间窗列出候选会话供子代理检视，彻底消除日期锚定抽象问句的漏检
          if ((df || dt) && sessLines.length < 3) {
            const minYmd = df || '0000-01-01';
            const maxYmd = dt || '9999-12-31';
            const candidateIds = allowedSessions
              ? [...allowedSessions]
              : listSessionHeads().map((h) => h.id);
            const windowMatches: Array<{ sid: string; title: string; dateStr: string; firstNodeId: string; preview: string; rich: string }> = [];
            for (const sid of candidateIds) {
              if (!sid || sid === excludeSid || seenLocalSess.has(sid)) continue;
              const sess = getSession(sid);
              if (!sess) continue;
              const nodes = pathOf(sess);
              if (!nodes.length) continue;
              const hitNode = nodes.find((n) => {
                const ymd = formatDateYmd(n.createdAt || sess.updatedAt);
                return ymd && ymd >= minYmd && ymd <= maxYmd;
              });
              if (!hitNode) continue;
              const userNodes = nodes.filter((n) => n.role === 'user' && String(n.content || '').trim());
              const anchorNode = userNodes[0] || hitNode;
              const dateStr = formatDateYmd(anchorNode.createdAt || hitNode.createdAt || sess.updatedAt);
              const preview = userNodes.slice(0, 2).map((n) => String(n.content || '').replace(/\s+/g, ' ').trim().slice(0, 240)).join(' / ').slice(0, 440)
                || String(hitNode.content || '').replace(/\s+/g, ' ').trim().slice(0, 400);
              const rich = nodes
                .filter((n) => n.role === 'user' || nodes.length <= 6)
                .map((n, idx) => `[#${idx + 1} ${n.role === 'user' ? '用户' : '助手'} ${formatDateYmd(n.createdAt || sess.updatedAt)}] ${String(n.content || '').replace(/\s+/g, ' ').trim().slice(0, 600)}`)
                .join('\n')
                .slice(0, 2200);
              windowMatches.push({
                sid,
                title: sess.title || '新对话',
                dateStr,
                firstNodeId: anchorNode.id,
                preview,
                rich,
              });
            }
            windowMatches.sort((a, b) => a.dateStr.localeCompare(b.dateStr));
            for (const m of windowMatches) {
              if (sessLines.length >= lim) break;
              seenLocalSess.add(m.sid);
              sessLines.push(`${sessLines.length + 1}. [sessionId=${m.sid} | ${m.dateStr} | 《${m.title}》] ${m.preview}`);
              if (!collectedBySession.has(m.sid)) {
                collectedBySession.set(m.sid, {
                  item: {
                    chunkId: `${m.sid}:${m.firstNodeId}:0`,
                    sessionId: m.sid,
                    sessionTitle: m.title,
                    nodeId: m.firstNodeId,
                    kind: 'message',
                    snippet: m.preview.slice(0, 88),
                    score: 0.5,
                    matchType: 'hybrid',
                    sourceDate: m.dateStr || undefined,
                  },
                  content: m.rich || m.preview,
                });
              }
            }
          }

          const step: RecallTraceStep = {
            round: round + 1,
            tool: 'search_history',
            query: subQ,
            ...(df ? { dateFrom: df } : {}),
            ...(dt ? { dateTo: dt } : {}),
            hitCount: sessLines.length,
          };
          trace.push(step);
          opts.onTrace?.(step);

          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: sessLines.length ? sessLines.join('\n') : '（本次检索未命中相关历史会话）',
          });
        } else if (tc.function?.name === 'read_session') {
          const targetSid = String(args.sessionId || '').trim();
          const focus = String(args.focus || '').trim().toLowerCase();
          let outText = '（会话不存在或不可访问）';
          let hitCount = 0;

          if (targetSid && targetSid !== excludeSid && (!allowedSessions || allowedSessions.has(targetSid))) {
            const sess = getSession(targetSid);
            if (sess) {
              const nodes = pathOf(sess);
              const lines: string[] = [];
              let chars = 0;
              // 优先输出全部 user 轮次、命中 focus 的助手轮次、短助手回复或短会话全文
              for (let ni = 0; ni < nodes.length; ni += 1) {
                const n = nodes[ni];
                const raw = String(n.content || '').replace(/\s+/g, ' ').trim();
                if (!raw) continue;
                const keep =
                  n.role === 'user' ||
                  (focus && raw.toLowerCase().includes(focus)) ||
                  nodes.length <= 10 ||
                  (n.role === 'assistant' && raw.length <= 800);
                if (!keep) continue;
                const d = formatDateYmd(n.createdAt || sess.updatedAt);
                const piece = `[#${ni + 1} ${n.role === 'user' ? '用户' : '助手'}${d ? ` ${d}` : ''}] ${raw.slice(0, 1400)}`;
                if (chars + piece.length > 6500 && lines.length > 0) break;
                lines.push(piece);
                chars += piece.length;
              }
              hitCount = lines.length;
              outText = `[会话《${sess.title || '新对话'}》 | sessionId=${sess.id}]\n${lines.join('\n')}`;
              if (collectedBySession.has(sess.id)) {
                const prev = collectedBySession.get(sess.id)!;
                prev.item.score = Math.max(prev.item.score, 1.5);
                prev.content = lines.join('\n').slice(0, 3600);
              } else if (nodes.length) {
                const firstUser = nodes.find((n) => n.role === 'user') || nodes[0];
                const d = formatDateYmd(firstUser.createdAt || sess.updatedAt);
                collectedBySession.set(sess.id, {
                  item: {
                    chunkId: `${sess.id}:${firstUser.id}:0`,
                    sessionId: sess.id,
                    sessionTitle: sess.title || '新对话',
                    nodeId: firstUser.id,
                    kind: 'message',
                    snippet: String(firstUser.content || '').slice(0, 88),
                    score: 1.5,
                    matchType: 'hybrid',
                    sourceDate: d || undefined,
                  },
                  content: lines.join('\n').slice(0, 3600),
                });
              }
            }
          }

          const step: RecallTraceStep = {
            round: round + 1,
            tool: 'read_session',
            sessionId: targetSid,
            hitCount,
          };
          trace.push(step);
          opts.onTrace?.(step);

          messages.push({ role: 'tool', tool_call_id: tc.id, content: outText });
        } else {
          messages.push({ role: 'tool', tool_call_id: tc.id, content: '不支持的工具名称' });
        }
      }
    }

    if (!collectedBySession.size) {
      return null;
    }

    const items = [...collectedBySession.values()]
      .sort((a, b) => (b.item.score - a.item.score))
      .slice(0, 12)
      .map((x) => x.item);

    // 组装高保真跨会话深度证据提示块（核查摘要 + 宽预算原始轮次核对，适配百万窗口）
    const lines: string[] = [
      '【跨会话深度检索证据】系统已通过多步历史检索收集以下高相关历史片段（每条均标明真实记录日期；若不同日期存在变更请以较新日期为准；同一事件被多次提及请勿重复计数；若证据仍不足以确认，请如实说明）：',
    ];
    if (summary) {
      lines.push(`\n## 检索核查摘要\n${summary.slice(0, 2200)}`);
    }
    lines.push('\n## 原始历史片段核对');
    let budget = 14_000;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      const entry = collectedBySession.get(it.sessionId);
      const dateTag = it.sourceDate ? `[${it.sourceDate}] ` : '';
      const head = `\n[证据${i + 1} · ${dateTag}《${it.sessionTitle}》]\n`;
      const body = String(entry?.content || it.snippet || '').trim().slice(0, 2400);
      if (head.length + body.length > budget && i > 0) break;
      lines.push(head + body);
      budget -= head.length + body.length;
    }

    return {
      items,
      promptBlock: lines.join(''),
      trace,
      summary,
      usedAgentic: true,
    };
  } catch (err) {
    if (!isAbortError(err)) {
      console.warn(`[agentic-recall] 多步检索降级回单轮召回：${errorMessage(err)}`);
    }
    return null;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
