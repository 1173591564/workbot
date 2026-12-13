/** 共享契约类型。纯类型零运行时代码，前后端共享。
 *  发射点集中在 lib/http-chat.ts（快速/深度轮）与 lib/workbench.ts（动作执行），
 *  消费点在 public/composer.ts（聊天流）与 public/surfaces-client.ts（动作流）。 */

/* ---------- SSE 事件：服务端 → 客户端 ---------- */

export interface SseSessionEvt { type: 'session'; sessionId: string; model: string }
export interface SseUserEvt { type: 'user'; id: string | null; parentId: string | null }
export interface SseContentEvt { type: 'content'; text: string }
export interface SseReasoningEvt { type: 'reasoning'; text: string }

/** DeepSeek 服务端搜索的引用标注：把正文的 [start,end) 区间归因到 url */
export interface UrlCitation {
  type: 'url_citation';
  url_citation: { url: string; title?: string; start_index: number; end_index: number };
}

export interface SseAnnotationsEvt { type: 'annotations'; list: UrlCitation[] }
export interface SseToolStartEvt { type: 'tool_start'; key: string; tool: string; label: string }

export interface ToolResultItem {
  title?: string;
  url?: string;
  snippet?: string;
}

export interface SseToolResultEvt {
  type: 'tool_result';
  key: string;
  ok: boolean;
  ms: number;
  items?: ToolResultItem[];
  page?: { url?: string; title?: string; chars: number; truncated: boolean };
  error?: string;
}

export interface SseNoticeEvt { type: 'notice'; text: string }

/** token 用量。含 DeepSeek 官方缓存命中与推理细分字段。 */
export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  reasoning_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

export type UsageSource = 'fast' | 'deep' | 'gui' | 'compact' | 'action' | 'profile' | 'recall';

export interface UsageLogRecord {
  id: string;
  sessionId: string | null;
  nodeId: string | null;
  source: UsageSource;
  model: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  totalTokens: number;
  createdAt: number;
}

export interface ContextBudget {
  usedTokens: number;
  contextWindow: number;
  ratio: number;
  level: 'ok' | 'warn' | 'high';
  thresholdTokens: number;
  autoCompactEnabled: boolean;
  measured: boolean;
  uncompactedMessages: number;
  watermarkNodeId: string | null;
  compactedCount: number;
  savedTokens: number;
}

export interface WorkingMemory {
  goal: string;
  constraints: string[];
  verifiedFacts: string[];
  exclusions: string[];
  openQuestions: string[];
  rollingSummary: string;
  pinnedNotes: string[];
}

export interface MemoryCheckpoint {
  id: string;
  sessionId: string;
  watermarkNodeId: string | null;
  memory: WorkingMemory;
  trigger: 'auto' | 'manual' | 'rewind' | 'handoff' | 'edit';
  beforeTokens: number;
  afterTokens: number;
  compactedCount: number;
  createdAt: number;
  updatedAt: number;
}

export type BlockTruncatedPart = false | 'q' | 'a' | 'qa';

export type AttachmentKind = 'tool_output' | 'mcp_output' | 'web_search' | 'file' | 'surface';

export interface InjectedAttachmentRef {
  attachmentId: string;
  kind: AttachmentKind;
  title: string;
}

export interface InjectedMemoryBlock {
  blockId: string;
  date: string;
  status: string;
  q: string;
  a: string;
  truncated: BlockTruncatedPart;
  attachments: InjectedAttachmentRef[];
}

export interface TurnMemoryContextPayload {
  fetch: {
    truncatedBlock: 'memory_read_block(blockId)';
    attachment: 'memory_read_attachment(attachmentId)';
  };
  blocks: InjectedMemoryBlock[];
}

export type FeedbackLabel = 1 | -1 | 2;
export type FeedbackReason = '' | 'irrelevant' | 'outdated' | 'tool_rescue';

export interface RecallItem {
  blockId: string;
  sessionId: string;
  sessionTitle: string;
  nodeId: string | null;
  snippet: string;
  score: number;
  matchType: 'trigger' | 'fts' | 'vector' | 'hybrid' | 'entity' | 'timeline';
  sourceDate?: string;
  sourceCreatedAt?: number;
  reranked?: boolean;
  rerankScore?: number;
  supersededBy?: string | null;
  baseScore?: number;
  learnedScore?: number;
  calibrated?: boolean;
  utilityQ?: number;
  wasMissed?: boolean;
  hasImage?: boolean;
  attachmentsCount?: number;
  feedback?: FeedbackLabel | null;
  feedbackReason?: FeedbackReason;
}

export interface ConfusionMatrixMetrics {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  tpr: number;
  fpr: number;
  precision: number;
  f15: number;
  mcc: number;
  auc: number;
  pairwiseAcc: number | null;
}

export type LearnerTier = 0 | 1 | 2;

export interface LearnerStatus {
  tier: LearnerTier;
  activeModel: 'baseline' | 'linear_bayes' | 'residual_mlp';
  alpha: number;
  gateThreshold: number;
  labeledCount: number;
  posCount: number;
  negCount: number;
  outdatedCount: number;
  toolRescueCount: number;
  totalExposures: number;
  toolRescueRate: number;
  lastTrainedAt: number;
  promoted: boolean;
  rejectReason?: string;
  baselineMetrics: ConfusionMatrixMetrics | null;
  learnedMetrics: ConfusionMatrixMetrics | null;
  nextTierThreshold: number;
}

export interface BlockRecord {
  id: string;
  sessionId: string;
  userNodeId: string | null;
  assistantNodeId: string | null;
  isActive: boolean;
  supersededBy: string | null;
  indexed: 0 | 1 | 2;
  createdAt: number;
}

export interface BlockAttachmentMeta {
  id: string;
  sessionId: string;
  blockId: string;
  kind: AttachmentKind;
  title: string;
  filePath: string;
  bytes: number;
  createdAt: number;
}

export interface SseMemoryCompactStartEvt {
  type: 'memory_compact_start';
  trigger: 'auto' | 'manual';
  beforeTokens: number;
}

export interface SseMemoryCompactEndEvt {
  type: 'memory_compact_end';
  ok: boolean;
  trigger: 'auto' | 'manual';
  beforeTokens?: number;
  afterTokens?: number;
  savedTokens?: number;
  compactedCount?: number;
  watermarkNodeId?: string | null;
  memory?: WorkingMemory;
  error?: string;
}

export interface SseRecallEvt {
  type: 'recall';
  userNodeId?: string;
  learnerModel?: 'baseline' | 'linear_bayes' | 'residual_mlp';
  items: RecallItem[];
  blocks?: InjectedMemoryBlock[];
}

export interface SseRecallRescueEvt {
  type: 'recall_rescue';
  userNodeId: string;
  item: RecallItem;
}

export interface SseDoneEvt { type: 'done'; usage?: Usage; finishReason?: string }
export interface SseErrorEvt { type: 'error'; message: string; aborted: boolean; /** 6 位请求编号：用户截图里能对上服务端日志 */ requestId?: string }

/**
 * 回合终结。成功时带 assistantId 与可见正文；有工作台产物时带 surfaceId+快照；
 * 中止/失败时 assistantId 为 null 且无 content。
 */
export interface SseEndEvt {
  type: 'end';
  assistantId: string | null;
  content?: string;
  artifactHtml?: string;
  surfaceId?: string;
  surface?: Surface;
  usage?: Usage | null;
  contextBudget?: ContextBudget;
}

export interface SseTitleEvt { type: 'title'; title: string }

/* hermes 原生事件经 workbench.ts 的 send(evt) 透传通道直达客户端，不走显式发射点 */
export interface SseStepDoneEvt { type: 'step_done' }
export interface SseBrowserPreviewEvt { type: 'browser_preview'; image: string }

/** 工作台动作进度。state: running → done/failed（action_end） */
export interface SseActionEvt { type: 'action'; actionId: string; state: 'running'; userNodeId: string | null }

export interface SseActionEndEvt {
  type: 'action_end';
  actionId: string;
  state: 'done' | 'failed';
  error?: string | null;
  assistantId: string | null;
  changedPaths: string[];
  surface: Surface;
}

export interface SurfaceTraceItem {
  id: string;
  label: string;
  status: 'running' | 'done' | 'warn';
  detail?: string;
  ms?: number;
}

export type SurfaceStreamOp =
  | { op: 'meta'; title: string; ambiguities?: string[] }
  | { op: 'step'; label: string; detail?: string }
  | { op: 'data'; path: string; value: unknown }
  | { op: 'data_append'; path: string; items: unknown[] }
  | { op: 'component'; value: Record<string, any> }
  | { op: 'compute'; path: string; expr: Record<string, any> }
  | { op: 'remove'; id: string };

export interface SseSurfaceStartEvt {
  type: 'surface_start';
  streamId: string;
  mode: 'create' | 'patch';
  surfaceId?: string;
  title?: string;
}

export interface SseSurfaceOpEvt {
  type: 'surface_op';
  streamId: string;
  seq: number;
  op: SurfaceStreamOp;
}

export interface SseSurfaceTraceEvt {
  type: 'surface_trace';
  streamId: string;
  item: SurfaceTraceItem;
}

export interface UiBrief {
  title: string;
  goal: string;
  ambiguities?: string[];
  data: Record<string, unknown>;
  preferredActions?: { action: string; label: string; scope?: 'ui_only' | 'research' }[];
  patchMode?: boolean;
}

export interface SseSurfaceEndEvt {
  type: 'surface_end';
  streamId: string;
  ok: boolean;
  surfaceId?: string;
  surface?: any;
  changedComponentIds?: string[];
  changedPaths?: string[];
  trace?: SurfaceTraceItem[];
  error?: string;
  /** GUI Synthesizer 失败时保留的锚点消息 id，前端可一键重试而不重跑 Hermes */
  retryNodeId?: string;
}

export type ServerEvent =
  | SseSessionEvt | SseUserEvt | SseContentEvt | SseReasoningEvt | SseAnnotationsEvt
  | SseToolStartEvt | SseToolResultEvt | SseNoticeEvt | SseDoneEvt | SseErrorEvt
  | SseEndEvt | SseTitleEvt | SseActionEvt | SseActionEndEvt | SseStepDoneEvt | SseBrowserPreviewEvt
  | SseSurfaceStartEvt | SseSurfaceOpEvt | SseSurfaceTraceEvt | SseSurfaceEndEvt
  | SseMemoryCompactStartEvt | SseMemoryCompactEndEvt | SseRecallEvt | SseRecallRescueEvt;

/* ---------- 领域对象（内存形态，orm/rows.ts 负责与表行互转） ---------- */

/**
 * 会话树节点。tools/files/annotations/serverCalls 是 JSON 列，内存里是对象。
 */
export interface ChatNode {
  id: string;
  parentId: string | null;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string | null;
  model?: string | null;
  createdAt: number;
  deep?: boolean | null;
  artifactHtml?: string | null;
  tools?: object[] | null;
  files?: object[] | null;
  annotations?: UrlCitation[] | null;
  serverCalls?: object[] | null;
  usage?: Usage | null;
}

export interface ChatSession {
  id: string;
  title: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  leafId: string | null;
  hermesId?: string | null;
  hermesGen?: number | null;
  deepSeedPending?: boolean | null;
}

/** 内存中的会话树：持久化字段 + 节点数组（节点间以 parentId 成链） */
export interface SessionTree extends ChatSession {
  nodes: ChatNode[];
}

/**
 * 工作台。components/data/fieldRev 是 JSON 文档列；status: active|archived。
 */
export interface Surface {
  id: string;
  sessionId: string;
  anchorNodeId: string;
  hermesGen?: number | null;
  title: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  status: 'active' | 'archived';
  archivedReason?: string | null;
  archivedAt?: string | null;
  components: { id: string; type?: string; bind?: string; props?: Record<string, any>; [k: string]: any }[];
  data: Record<string, unknown>;
  computed?: Record<string, any> | null;
  buildTrace?: SurfaceTraceItem[] | null;
  fieldRev: Record<string, number>;
}

export interface SurfaceAction {
  id: string;
  eventId: string;
  name: string;
  sourceComponentId?: string | null;
  context?: object | null;
  payloadPreview?: string | null;
  payload?: unknown;   // 脚本岛提交的自由形状输入（服务端不校验形状）
  drafts?: object | null;
  baseRevision?: number | null;
  state: 'queued' | 'running' | 'done' | 'failed' | 'interrupted';
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
  userNodeId?: string | null;
  assistantNodeId?: string | null;
  resultingRevision?: number | null;
  patchSummary?: { changedPaths?: string[]; warnings?: string[] } | null;
}
