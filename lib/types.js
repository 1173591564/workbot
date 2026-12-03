/** 共享契约类型。纯 JSDoc typedef——零运行时代码，前后端都以 import() 类型引用。
 *  浏览器文件引用这里的类型不产生运行时依赖（类型在擦除后什么都不剩）。 */

/* ---------- SSE 事件：服务端 → 客户端 ----------
 * 发射点集中在 lib/http-chat.js（快速/深度轮）与 lib/workbench.js（动作执行），
 * 消费点在 public/composer.js（聊天流）与 public/surfaces-client.js（动作流）。 */

/** @typedef {object} SseSessionEvt @property {'session'} type @property {string} sessionId @property {string} model */
/** @typedef {object} SseUserEvt @property {'user'} type @property {string|null} id @property {string|null} parentId */
/** @typedef {object} SseContentEvt @property {'content'} type @property {string} text */
/** @typedef {object} SseReasoningEvt @property {'reasoning'} type @property {string} text */

/** DeepSeek 服务端搜索的引用标注：把正文的 [start,end) 区间归因到 url */
/**
 * @typedef {object} UrlCitation
 * @property {'url_citation'} type
 * @property {{url: string, title?: string, start_index: number, end_index: number}} url_citation
 */

/** @typedef {object} SseAnnotationsEvt @property {'annotations'} type @property {UrlCitation[]} list */
/** @typedef {object} SseToolStartEvt @property {'tool_start'} type @property {string} key @property {string} tool @property {string} label */

/**
 * @typedef {object} ToolResultItem
 * @property {string} [title]
 * @property {string} [url]
 * @property {string} [snippet]
 */
/**
 * @typedef {object} SseToolResultEvt
 * @property {'tool_result'} type
 * @property {string} key
 * @property {boolean} ok
 * @property {number} ms
 * @property {ToolResultItem[]} [items]
 * @property {{url?: string, title?: string, chars: number, truncated: boolean}} [page]
 * @property {string} [error]
 */

/** @typedef {object} SseNoticeEvt @property {'notice'} type @property {string} text */
/**
 * token 用量。reasoning_tokens 仅推理模型有。
 * @typedef {object} Usage
 * @property {number} prompt_tokens
 * @property {number} completion_tokens
 * @property {number} [reasoning_tokens]
 */
/** @typedef {object} SseDoneEvt @property {'done'} type @property {Usage} [usage] @property {string} [finishReason] */
/** @typedef {object} SseErrorEvt @property {'error'} type @property {string} message @property {boolean} aborted */

/**
 * 回合终结。成功时带 assistantId 与可见正文；有工作台产物时带 surfaceId+快照；
 * 中止/失败时 assistantId 为 null 且无 content。
 * @typedef {object} SseEndEvt
 * @property {'end'} type
 * @property {string|null} assistantId
 * @property {string} [content]
 * @property {string} [artifactHtml]
 * @property {string} [surfaceId]
 * @property {Surface} [surface]
 */

/** @typedef {object} SseTitleEvt @property {'title'} type @property {string} title */

/* hermes 原生事件经 workbench.js 的 send(evt) 透传通道直达客户端，不走显式发射点 */
/** @typedef {object} SseStepDoneEvt @property {'step_done'} type */
/** @typedef {object} SseBrowserPreviewEvt @property {'browser_preview'} type @property {string} image */

/** 工作台动作进度。state: running → done/failed（action_end） */
/** @typedef {object} SseActionEvt @property {'action'} type @property {string} actionId @property {'running'} state @property {string|null} userNodeId */
/**
 * @typedef {object} SseActionEndEvt
 * @property {'action_end'} type
 * @property {string} actionId
 * @property {'done'|'failed'} state
 * @property {string|null} [error]
 * @property {string|null} assistantId
 * @property {string[]} changedPaths
 * @property {Surface} surface
 */

/**
 * @typedef {SseSessionEvt|SseUserEvt|SseContentEvt|SseReasoningEvt|SseAnnotationsEvt
 *   |SseToolStartEvt|SseToolResultEvt|SseNoticeEvt|SseDoneEvt|SseErrorEvt
 *   |SseEndEvt|SseTitleEvt|SseActionEvt|SseActionEndEvt|SseStepDoneEvt|SseBrowserPreviewEvt} ServerEvent
 */

/* ---------- 领域对象（内存形态，orm/rows.js 负责与表行互转） ---------- */

/**
 * 会话树节点。tools/files/annotations/serverCalls 是 JSON 列，内存里是对象。
 * @typedef {object} ChatNode
 * @property {string} id
 * @property {string|null} parentId
 * @property {'user'|'assistant'} role
 * @property {string} content
 * @property {string|null} [reasoning]
 * @property {string|null} [model]
 * @property {number} createdAt
 * @property {boolean|null} [deep]
 * @property {string|null} [artifactHtml]
 * @property {object[]|null} [tools]
 * @property {object[]|null} [files]
 * @property {UrlCitation[]|null} [annotations]
 * @property {object[]|null} [serverCalls]
 */

/**
 * @typedef {object} ChatSession
 * @property {string} id
 * @property {string} title
 * @property {string} model
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {string|null} leafId
 * @property {string|null} [hermesId]
 * @property {number|null} [hermesGen]
 * @property {boolean|null} [deepSeedPending]
 */

/**
 * 工作台。components/data/fieldRev 是 JSON 文档列；status: active|archived。
 * @typedef {object} Surface
 * @property {string} id
 * @property {string} sessionId
 * @property {string} anchorNodeId
 * @property {number|null} [hermesGen]
 * @property {string} title
 * @property {number} revision
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {'active'|'archived'} status
 * @property {string|null} [archivedReason]
 * @property {string|null} [archivedAt]
 * @property {object[]} components
 * @property {object} data
 * @property {object} fieldRev
 */

/**
 * @typedef {object} SurfaceAction
 * @property {string} id
 * @property {string} eventId
 * @property {string} name
 * @property {string|null} [sourceComponentId]
 * @property {object|null} [context]
 * @property {string|null} [payloadPreview]
 * @property {object|null} [drafts]
 * @property {number|null} [baseRevision]
 * @property {'queued'|'running'|'done'|'failed'|'interrupted'} state
 * @property {string} createdAt
 * @property {string|null} [startedAt]
 * @property {string|null} [finishedAt]
 * @property {string|null} [error]
 */

export {};
