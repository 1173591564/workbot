/* 前端共享状态。els 在模块加载时取 DOM，依赖 app.js 作为 body 末尾的入口。 */

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T | null;
export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
export const uid = () => Math.random().toString(36).slice(2, 10);
export const fmtTime = (ts: number | string) => {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    : `${d.getMonth() + 1}/${d.getDate()}`;
};
export const fmtNum = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** 聊天页填进来的回调，避免模块之间循环依赖 */
export const hooks: {
  applyAccurateCV: () => void;
  refreshSession: (opts?: object) => Promise<any>;
  send: (...args: any[]) => Promise<any>;
  retrySend: () => void;
  stopStreaming: () => void;
  trackDeepRun: (sessionId: string) => void;
  untrackDeepRun: () => void;
  syncDeepUI: () => void;
  surfaceExpanded: null | ((surfaceId: string, opts?: { restored?: boolean }) => void);
  /** 会话列表刷新后重设「已看过」的基线（多设备提示用，见 session-watch.ts） */
  sessionBaseline: () => void;
  renderMessages: () => void;
  renderWelcome: () => void;
} = {
  applyAccurateCV: () => {},
  refreshSession: async () => {},
  send: async () => {},
  retrySend: () => {},
  stopStreaming: () => {},
  trackDeepRun: () => {},
  untrackDeepRun: () => {},
  syncDeepUI: () => {},
  surfaceExpanded: null,   // panel.js 装配：工作台展开/收回驱动面板开合
  sessionBaseline: () => {},
  renderMessages: () => {},
  renderWelcome: () => {},
};

/** 纯 UI 瞬时状态（不进 localStorage） */
export const ui = {
  editSession: null as null | { nodeId: string; parentId: string | null; files: Attachment[]; text: string; msgEl: HTMLElement },
  streamAnchor: null as null | { top: number },
  autoRetryCount: 0,
};

/** 待发送/已发送的附件（已上传到官方 Files API）；isImage / image 表示走图片通道 */
export interface Attachment {
  name?: string;
  fileId?: string;
  /** 图片通道：是否图片附件（user_data 原生视觉或历史图片） */
  isImage?: boolean;
  /** 图片 data URL（深度模式原生视觉 / 非常规格式兜底） */
  image?: string | boolean;
  /** 深度模式内联文本附件内容（仅内存，不落盘） */
  textContent?: string;
  /** 深度模式内联附件标记（落盘芯片展示用） */
  deepInline?: boolean;
  /** 原始 File 对象（仅内存，用于发送前临时切模式时按需转换） */
  rawFile?: File;
  imageDropped?: boolean;
  imageTooBig?: boolean;
  uploading?: boolean;
  error?: string;
  size?: number;
  purpose?: string;
}

export interface NodeRecallPayload {
  userNodeId?: string;
  learnerModel?: 'baseline' | 'linear_bayes' | 'residual_mlp';
  items: import('../lib/types.js').RecallItem[];
  blocks?: import('../lib/types.js').InjectedMemoryBlock[];
}

export const state = {
  config: null as any,
  sessions: [] as any[],
  sessionQuery: '',   // 侧栏搜索词；空串=不搜，列表是全部
  sessionId: null as string | null,
  messages: [] as any[],
  model: 'deepseek-flash',
  streaming: false,
  streamToken: 0,      // 每发起/放弃一条流就 +1，用来判定「这条流是否还属于当前视图」
  abortCtrl: null as AbortController | null,
  useSearch: true,
  thinking: false,
  recallMode: localStorage.getItem('ds.recall') !== '0',   // 跨会话主动 RAG 召回：默认常开自动工作，可按需点击关闭
  branches: {} as Record<string, { index: number; count: number; ids: string[] }>,   // nodeId → { index, count, ids }
  editing: null as null | { nodeId: string; parentId: string | null },   // 正在编辑的旧提问
  attachments: [] as Attachment[],   // 待发送的附件（已上传到官方 Files API）
  deepMode: false,     // 下一条消息是否走深度（hermes agent 后端）
  scriptsMode: localStorage.getItem('ds.scripts') !== '0',  // 深度任务是否允许生成交互应用（脚本岛）
  deepLocked: false,   // 当前会话已绑定 hermes——永久线性深度,不可切回
  hermesGen: 0,        // 当前深度会话的代际（回退后递增）
  deepPoll: null as number | null,   // 断连恢复轮询的 timer
  browserPreview: null as null | { assistantId: string; image: string },
  surfaces: new Map<string, any>(),   // surfaceId → 服务端快照（权威状态）
  pendingBriefs: new Map<string, { nodeId: string; title: string; error?: string }>(), // GUI 编译失败待独立重试的 ui-brief
  contextBudget: null as import('../lib/types.js').ContextBudget | null,
  sessionUsage: null as any,
  memoryCheckpoint: null as import('../lib/types.js').MemoryCheckpoint | null,
  recallByNode: new Map<string, NodeRecallPayload>(),
  surfaceViews: new Map(),  // surfaceId → 当前挂载的视图
  surfacePolls: new Map(),  // surfaceId → 动作轮询 timer
  surfaceRuns: new Set(),   // 正在流式执行动作的 surfaceId
  surfaceFlashes: new Map(), // surfaceId → { text, err }：动作结果提示，要活过重画
  panel: null as null | {
    open: boolean;
    tab: string | null;      // 'references' | 'wb:<surfaceId>'
    focus: any;
    openWbs: Set<string>;
    /** 打开面板时焦点在哪个元素上——关面板要还回去（键盘用户的来路） */
    opener: HTMLElement | null;
  },                         // panel.js 装配时初始化（模块加载即赋真值）
};

export const LS = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(`ds.${k}`);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem(`ds.${k}`, JSON.stringify(v));
    } catch {
      /* 忽略 */
    }
  },
};

export const els = {
  app: $('#app'),
  sidebar: $('#sidebar'),
  scrim: $('#scrim'),
  sessionList: $('#sessionList'),
  sessionSearch: $<HTMLInputElement>('#sessionSearch'),
  sessionSearchClear: $('#sessionSearchClear'),
  remoteNotice: $('#remoteNotice'),
  remoteNoticeText: $('#remoteNoticeText'),
  remoteNoticeApply: $<HTMLButtonElement>('#remoteNoticeApply'),
  remoteNoticeClose: $<HTMLButtonElement>('#remoteNoticeClose'),
  attachMenu: $('#attachMenu'),
  attachMenuCamera: $<HTMLButtonElement>('#attachMenuCamera'),
  attachMenuFile: $<HTMLButtonElement>('#attachMenuFile'),
  cameraPicker: $<HTMLInputElement>('#cameraPicker'),
  btnExport: $<HTMLButtonElement>('#btnExport'),
  btnImport: $<HTMLButtonElement>('#btnImport'),
  importFile: $<HTMLInputElement>('#importFile'),
  messages: $('#messages'),
  scroll: $('#scroll'),
  input: $<HTMLTextAreaElement>('#input'),
  btnSend: $('#btnSend'),
  modelSelect: $<HTMLSelectElement>('#modelSelect'),
  btnSearch: $('#btnSearch'),
  btnRecall: $<HTMLButtonElement>('#btnRecall'),
  chatTitle: $('#chatTitle'),
  composer: $('#composer'),
  usageText: $('#usageText'),
  btnContextMeter: $<HTMLButtonElement>('#btnContextMeter'),
  btnUsage: $<HTMLButtonElement>('#btnUsage'),
  btnMemory: $<HTMLButtonElement>('#btnMemory'),
  usageModal: $('#usageModal'),
  usageRanges: $('#usageRanges'),
  usageModalBody: $('#usageModalBody'),
  btnCloseUsage: $<HTMLButtonElement>('#btnCloseUsage'),
  autoCompactSelect: $<HTMLSelectElement>('#autoCompactSelect'),
  embedBaseUrlInput: $<HTMLInputElement>('#embedBaseUrlInput'),
  embedApiKeyInput: $<HTMLInputElement>('#embedApiKeyInput'),
  embedModelInput: $<HTMLInputElement>('#embedModelInput'),
  embedDimSelect: $<HTMLSelectElement>('#embedDimSelect'),
  embedPresets: $('#embedPresets'),
  embedStatusPill: $('#embedStatusPill'),
  btnTestEmbed: $<HTMLButtonElement>('#btnTestEmbed'),
  btnReindexSearch: $<HTMLButtonElement>('#btnReindexSearch'),
  rerankBaseUrlInput: $<HTMLInputElement>('#rerankBaseUrlInput'),
  rerankApiKeyInput: $<HTMLInputElement>('#rerankApiKeyInput'),
  rerankModelInput: $<HTMLInputElement>('#rerankModelInput'),
  rerankStatusPill: $('#rerankStatusPill'),
  btnTestRerank: $<HTMLButtonElement>('#btnTestRerank'),
  structAutoExtractCheck: $<HTMLInputElement>('#structAutoExtractCheck'),
  structIndexPill: $('#structIndexPill'),
  btnExtractStructNow: $<HTMLButtonElement>('#btnExtractStructNow'),
  learnerModelPill: $('#learnerModelPill'),
  learnerStudioBody: $('#learnerStudioBody'),
  btnTrainLearner: $<HTMLButtonElement>('#btnTrainLearner'),
  btnResetLearner: $<HTMLButtonElement>('#btnResetLearner'),
  hintText: $('#hintText'),
  settingsModal: $('#settingsModal'),
  apiKeyInput: $<HTMLInputElement>('#apiKeyInput'),
  baseUrlInput: $<HTMLInputElement>('#baseUrlInput'),
  sysPromptInput: $<HTMLTextAreaElement>('#sysPromptInput'),
  searchCheck: $<HTMLInputElement>('#searchCheck'),
  searchStatus: $('#searchStatus'),
  readUrlCheck: $<HTMLInputElement>('#readUrlCheck'),
  thinkingCheck: $<HTMLInputElement>('#thinkingCheck'),
  safetyCheck: $<HTMLInputElement>('#safetyCheck'),
  titleCheck: $<HTMLInputElement>('#titleCheck'),
  attachStrip: $('#attachStrip'),
  filePicker: $<HTMLInputElement>('#filePicker'),
  btnAttach: $('#btnAttach'),
  keyDot: $('#keyDot'),
  toast: $('#toast'),
  btnThink: $('#btnThink'),
  modeSwitch: $('#modeSwitch'),
  btnChatMode: $('#btnChatMode'),
  btnDeep: $('#btnDeep'),
  btnScripts: $('#btnScripts'),
  btnBrowserPreview: $('#btnBrowserPreview'),
  btnJumpLatest: $('#btnJumpLatest'),
};
