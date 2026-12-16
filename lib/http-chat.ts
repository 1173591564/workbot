import { errorMessage, isAbortError } from './errors.js';
import type { ServerEvent } from './types.js';
import { getConfig } from './config.js';
import { acquireTurnLock } from './session-lock.js';
import { deepestLeaf,
  getSession,
  createSession,
  updateSession,
  addNode,
  setLeaf,
  pathOf,
  findNode,
  toApiMessages,
  userContent,
  isBoundarySeedNeeded,
  setBoundarySeedNeeded,
} from './sessions.js';
import {
  runChat,
  UserError,
  MODELS,
  supportsServerTools,
} from './deepseek.js';
import {
  browserPreviewEnabled,
  hermesConfigured,
} from './hermes.js';
import {
  formatArtifactResponse,
  validArtifactFields,
} from '../public/artifact-contract.js';
import {
  ARTIFACT_HINT,
  GENUI_V2_ENABLED,
  INLINE_VISUAL_HINT,
  WORKBENCH_ENABLED,
  SURFACE_HINT_BRIEF,
  SURFACE_HINT_HAS,
  SURFACE_HINT_HAS_V2,
  SURFACE_HINT_OPEN,
  SURFACE_HINT_OPEN_SCRIPTS,
} from './surface-hints.js';
import {
  surfaces,
  deepRuns,
  runDeepTurn,
  describeCall,
} from './workbench.js';
import { computeSessionContextBudget, normalizeUsage } from './token-budget.js';
import { recordUsage } from './usage.js';
import { activeCheckpointForPath, formatWorkingMemoryForPrompt, hasMemoryContent, toBudgetCheckpointHint } from './memory.js';
import { compactSessionMemory } from './memory-compactor.js';
import {
  computeActiveWindowContext,
  formatMemoryContextEnvelope,
  getBlock,
  getTurnRecall,
  saveBlockAttachment,
  saveTurnRecall,
} from './block-store.js';
import { buildBlockFeatureForRescue, recallForTurn } from './recall.js';
import { executeMemoryTool, MEMORY_TOOL_NAMES, MEMORY_TOOLS } from './memory-tools.js';
import { scheduleStructExtraction } from './struct-extractor.js';
import { indexBlockVisualVector } from './search-index.js';
import { recordToolRescueFn, recordTurnExposures } from './feedback.js';
import { formatDateYmd } from './tokenizer.js';
import type { RecallItem } from './types.js';
import {
  json,
  readJsonBody,
} from './http-util.js';
import type { Req, Res, RouteCtx } from './http-util.js';


/** 从上游 400 错误里提取已失效的 file_id（仅针对 file_ids do not exist 错误） */
export function extractMissingFileIds(err: unknown): Set<string> | null {
  const status = (err as { status?: number } | null)?.status;
  if (status !== 400) return null;
  const msg = errorMessage(err, '');
  if (!/file_ids?\s+do not exist/i.test(msg)) return null;
  const after = msg.split(/file_ids?\s+do not exist[^:]*:/i)[1] || msg;
  const body = after.replace(/\(request_id:[\s\S]*$/i, '');
  const matches = body.match(/\bfile-[a-zA-Z0-9_-]+\b/g);
  return matches?.length ? new Set(matches) : null;
}

/** 摘掉失效的 { type: 'file', file_id } 分片并补一句文字占位，让其余对话仍能继续 */
export function stripMissingFileIds(messages: any[], missing: Set<string>): any[] {
  return (messages || []).map((m) => {
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) return m;
    let dropped = 0;
    const kept: any[] = [];
    for (const part of m.content) {
      if (part && part.type === 'file' && typeof part.file_id === 'string' && missing.has(part.file_id)) {
        dropped += 1;
        continue;
      }
      kept.push(part);
    }
    if (!dropped) return m;
    const note = dropped > 1 ? `（有 ${dropped} 个历史附件已失效，无法读取）` : '（历史附件已失效，无法读取）';
    const textIdx = kept.findIndex((p) => p && p.type === 'text');
    if (textIdx >= 0) {
      const prev = String(kept[textIdx].text || '');
      kept[textIdx] = { type: 'text', text: prev ? `${prev}\n${note}` : note };
    } else {
      kept.push({ type: 'text', text: note });
    }
    if (kept.length === 1 && kept[0].type === 'text') {
      return { ...m, content: kept[0].text };
    }
    return { ...m, content: kept };
  });
}

export async function handleChat(req: Req, res: Res, { pathname, method }: RouteCtx) {
  /* ---------- 核心：流式聊天 ---------- */
  if (pathname === '/api/chat' && method === 'POST') {
    // 聊天体可能带图片 base64（前端已压到 ~1MB，最多若干张），给 24MB 上限
    const body = await readJsonBody(req, 24 * 1024 * 1024);
    // 每请求副本：本轮的联网/思考覆盖写在这份拷贝上——
    // getConfig() 返回的是全局 mutable 单例,直接改会污染其他标签页/设备直到重启
    const cfg = { ...getConfig() };

    const model = MODELS.includes(body.model) ? body.model : MODELS[0];
    // message 只接受字符串。以前用 String(body.message) 兜底，
    // 结果传对象会被转成 "[object Object]" 照常发出去，还顺手建了个空会话。
    if (body.message !== undefined && body.message !== null && typeof body.message !== 'string') {
      throw new UserError('message 必须是字符串', 400);
    }
    const sessionId = String(body.sessionId || '');
    const hasFiles = Array.isArray(body.files) && body.files.length > 0;
    const artifactResponse = body.artifactResponse;
    let text = (body.message || '').trim();
    if (artifactResponse !== undefined) {
      if (body.deep !== true || text || hasFiles || body.regenFrom || 'parentId' in body ||
          typeof artifactResponse?.assistantId !== 'string' || !validArtifactFields(artifactResponse.fields)) {
        throw new UserError('表单回复格式无效', 400);
      }
      const session = getSession(sessionId);
      if (!session?.hermesId || session.leafId !== artifactResponse.assistantId ||
          !findNode(session, session.leafId)?.artifactHtml) {
        throw new UserError('这张表单已不是当前回合的表单，请刷新会话', 409);
      }
      text = formatArtifactResponse(artifactResponse.fields);
    }
    if (!text && !body.regenFrom && !hasFiles) throw new UserError('消息不能为空', 400);
    if (text.length > 32000) throw new UserError('单条消息太长了（上限 32000 字符）', 400);

    // 先校验密钥，避免开出空会话、也避免先发 SSE 头再报错
    if (!cfg.apiKey) {
      throw new UserError(
        '还没有配置 DeepSeek API Key。点左下角「设置」填入以 sk- 开头的密钥即可开始聊天。',
        400
      );
    }

    // 深度模式：走 hermes agent 后端（服务端托管会话与执行,锁屏/断网不死）；
    // 会话为线性——不支持重生成/编辑开叉,前端会禁用对应入口
    const deep = body.deep === true;
    const browserPreview = body.browserPreview === true;
    if (browserPreview && (!deep || !browserPreviewEnabled())) {
      throw new UserError('浏览器截图预览仅在启用的深度任务中可用', 400);
    }
    if (deep && !hermesConfigured()) throw new UserError('深度模式未配置（服务端缺 HERMES_API_KEY）', 500);
    if (deep && body.regenFrom) throw new UserError('深度模式暂不支持重新生成——直接追问补充即可', 400);
    // 深度会话线性不只是"不支持重生成"：hermes 线程只有线性追加语义,
    // 本地 parentId 开叉会让 transcript 与 agent 记忆永久分叉（播种/锚点全错位）
    if (deep && 'parentId' in body) throw new UserError('深度任务是线性线程——不能开分支,要修正请用回退', 400);
    if (deep && sessionId && deepRuns.has(sessionId)) throw new UserError('这个会话的深度任务还在执行中，等它跑完再发', 409);

    // 深度附件预检：在占锁/发 SSE 头之前校验，坏请求直接返回 JSON 400
    const MAX_INLINE_IMAGE = 1_200_000; // 约 0.9MB 原始字节
    const MAX_DEEP_TEXT_PER_FILE = 48_000;
    const MAX_DEEP_TEXT_TOTAL = 120_000;
    const MAX_DEEP_IMAGES = 8;
    const rawFiles = (Array.isArray(body.files) ? body.files : [])
      .filter((f: unknown) => f && typeof f === 'object') as Record<string, any>[];
    if (rawFiles.length > 20) {
      throw new UserError(`一次最多带 20 个附件（这次传了 ${rawFiles.length} 个）`, 400);
    }
    const deepImages: string[] = [];
    const deepTextFiles: { name: string; text: string }[] = [];
    if (deep && rawFiles.length) {
      const unsupported: string[] = [];
      let totalChars = 0;
      for (const f of rawFiles) {
        const name = String(f.name || 'file').slice(0, 180);
        if (typeof f.image === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(f.image)) {
          if (f.image.length > MAX_INLINE_IMAGE) {
            throw new UserError(`图片「${name}」压缩后仍超过深度模式单图上限，请换小一点的图`, 400);
          }
          deepImages.push(f.image);
          continue;
        }
        if (typeof f.textContent === 'string' && f.textContent.length > 0) {
          const piece = f.textContent.length > MAX_DEEP_TEXT_PER_FILE
            ? f.textContent.slice(0, MAX_DEEP_TEXT_PER_FILE) + `\n…[已截断，原文共 ${f.textContent.length} 字符]`
            : f.textContent;
          if (totalChars + piece.length > MAX_DEEP_TEXT_TOTAL) {
            throw new UserError('深度模式单轮文本附件总长度超过上限（120K 字符），请精简或分批发送', 400);
          }
          totalChars += piece.length;
          deepTextFiles.push({ name, text: piece });
          continue;
        }
        unsupported.push(name);
      }
      if (unsupported.length) {
        throw new UserError(
          `深度模式附件目前支持图片与纯文本/代码文件，暂不支持「${unsupported.slice(0, 3).join('、')}」（PDF/Office 请切回快速模式解析）`,
          400,
        );
      }
      if (deepImages.length > MAX_DEEP_IMAGES) {
        throw new UserError(`深度模式单轮最多附带 ${MAX_DEEP_IMAGES} 张图片`, 400);
      }
    }

    // v4-pro 不支持官方联网工具：切到它时前端要提示，避免用户以为还在联网
    const toolsOff = !supportsServerTools(model, cfg.baseUrl);

    let session = sessionId ? getSession(sessionId) : null;
    // 带了个不存在的 sessionId（比如换了浏览器/清了数据）：直接开新会话，
    // 不要去撞 parentId 校验，否则用户会卡在 409 上没法说话。
    const resumed = !!session;
    if (!session) session = createSession({ model });
    if (session.model !== model) updateSession(session.id, { model });

    // 深度会话永久线性是服务端契约不只是 UI 约定：快速消息只进本地树、
    // hermes 线程看不到——之后的深度回答丢失这部分上下文；parentId/leaf
    // 开叉同理击穿线性假设。绑定过的会话只接受深度消息与表单回应
    if (resumed && session.hermesId && !deep && !artifactResponse) {
      throw new UserError('这个会话已绑定深度任务线程——请开启深度模式继续，或另开新会话', 400);
    }
    if (resumed && deep && typeof body.hermesGen === 'number' && body.hermesGen !== (session.hermesGen || 0)) {
      throw new UserError('会话已回退到新代际，请刷新页面后重试', 409);
    }

    // 接在哪条消息下面：编辑旧提问时前端会传被编辑提问的父节点，
    // 这样新提问是「同一父节点的另一个分支」，旧问答仍保留在树里。
    // 注意：编辑第一句时前端传的是 parentId: null（挂根），
    // 必须用 'in' 判断「有没有这个字段」，不能用真假值判断。
    const parentId = resumed
      ? 'parentId' in body
        ? body.parentId
          ? String(body.parentId)
          : null
        : session.leafId || null
      : null;
    // 前端传来的分支锚点必须真实存在：否则 addNode 会把它降级成「挂到根」，
    // 用户的当前对话会突然只剩这一条新消息，看起来像丢历史。
    if (resumed && parentId && !findNode(session, parentId)) {
      throw new UserError('对话锚点已失效，请刷新页面后重试', 409);
    }

    // 重新生成：不新增提问，直接给同一个提问再答一次。
    // 新回答挂在同一提问下，旧回答自动成为可切换的另一版。
    const regenFrom = body.regenFrom ? findNode(session, String(body.regenFrom)) : null;
    if (body.regenFrom && !regenFrom) throw new UserError('要重新生成的那条提问不存在', 400);
    if (regenFrom && regenFrom.role !== 'user') throw new UserError('只能对着提问重新生成', 400);

    // 客户端可以覆盖本轮联网开关：只影响这一次请求，
    // 不再写回全局配置——否则另一台设备/另一个标签页的偏好会被悄悄改掉。
    if (typeof body.useSearch === 'boolean') {
      cfg.webSearch = body.useSearch;
      // 用户显式关掉本轮联网搜索且消息里未贴 URL 时，一并关闭 readUrl，
      // 这样本轮可无冲突地启用客户端 MEMORY_TOOLS 主动检索逃生口。
      if (!body.useSearch && !/https?:\/\//i.test(text)) {
        cfg.readUrl = false;
      }
    }
    // 深度思考同样可以按轮覆盖（输入框上的开关），不写回全局配置
    if (typeof body.thinking === 'boolean') {
      cfg.thinking = body.thinking;
    }

    /* 会话级互斥：同一个会话同时只允许一轮在跑。
       没有它，两台设备（或两个标签页）同时按发送会各自按「当前 leafId」挂节点，
       造出 user → user 链——siblingsOf 的角色检查认不出来，历史顺序就此坏掉。
       释放放在覆盖整轮落盘（含 abort 后的 addNode/setLeaf）的 finally 里，
       避免客户端刚点停止 res.close 就放锁、第二条请求抢在落盘前读到旧 leafId。 */
    const lock = acquireTurnLock(session.id, deep ? 'deep' : 'fast');
    if (!lock.ok) {
      throw new UserError('这条会话正在处理上一条消息，等它答完再发（也可能是另一台设备正在用）', 409);
    }
    try {

    /* SSE 头：注意必须立刻 flush，且关闭代理缓冲 */
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': browserPreview ? 'no-store, no-transform' : 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    // 深度模式的关键不变式: 客户端断开≠任务终止。
    // send 吞掉写错误,emit 流不会因观众离席而中断,引擎继续吃到落库。
    /** @type {(payload: import('./types.js').ServerEvent) => void} */
    const send = (payload: ServerEvent) => {
      if (res.writableEnded) return;
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        /* 客户端已断开 */
      }
    };

    // 客户端断开后往已销毁的 socket 写会抛 ERR_STREAM_DESTROYED，
    // 这类事件失败不该影响落库，统一吞掉。
    /** @type {(payload: import('./types.js').ServerEvent) => void} */
    const trySend = (payload: ServerEvent) => {
      try {
        send(payload);
      } catch {
        /* 客户端已断开 */
      }
    };

    // 心跳，防止中间层掐断。写已销毁 socket 会抛 ERR_STREAM_DESTROYED,必须防护
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try { res.write(': ping\n\n'); } catch { /* 客户端已断开 */ }
    }, 15000);

    // 客户端断开的正确观测点是 res 的 'close' 不是 req 的——
    // req.close 在 POST 体读完时就触发（Node 16+ 语义）,用它会把
    // 心跳立刻清掉,真正的中途断开反而永远观测不到,上游继续跑继续计费
    const abort = new AbortController();
    res.on('close', () => {
      clearInterval(heartbeat);
      // 深度模式刻意不 abort: 锁屏/断网后 hermes 继续跑,结果落库等用户回来
      if (!res.writableEnded && !deep) abort.abort();
    });

    send({ type: 'session', sessionId: session.id, model });
    if (toolsOff && (cfg.webSearch || cfg.readUrl)) {
      send({ type: 'notice', text: 'V4 Pro 不支持联网工具，这条回答不会搜索网页' });
    }

    // 先把提问落库，前端就能拿到 id 作为分支锚点
    // 重新生成时沿用原提问节点，不再新增
    // 附件元数据：name/fileId 是必须的；image 是图片的 data URL，只用于本轮请求。
    // 不限制大小会把「一张手机照片」原样写进 sessions.json，还会在后续每一轮
    // 都被重新塞回请求体——文件会越滚越大，因此这里做两道闸。
    const files = rawFiles.map((f) => {
      const out: {
        name: string;
        fileId?: string;
        purpose?: string;
        isImage?: boolean;
        image?: string;
        imageDropped?: boolean;
        deepInline?: boolean;
      } = { name: String(f.name || 'file').slice(0, 180) };
      if (f.fileId) out.fileId = String(f.fileId);
      if (f.purpose) out.purpose = String(f.purpose);
      if (f.isImage === true) out.isImage = true;
      if (typeof f.image === 'string' && f.image.startsWith('data:image/')) {
        if (f.image.length <= MAX_INLINE_IMAGE) out.image = f.image;
        else out.imageDropped = true;
      }
      if (deep && (out.image || (typeof f.textContent === 'string' && f.textContent.length > 0))) {
        out.deepInline = true;
        if (out.image) out.isImage = true;
      }
      return out;
    });
    // 落盘版附件：剥掉图片 base64（深度文本也从未写入 out），保持轻量附件元数据，刷新后仍可展示芯片。
    const filesForStore = files.map((f) => {
      if (!f.image) return f;
      const { image, ...rest } = f;
      return f.deepInline ? rest : { ...rest, imageDropped: true };
    });
    const userDisplayText = text || (deep && files.length
      ? (deepImages.length && !deepTextFiles.length ? '请看看这些图片。' : '请看看这些内容。')
      : '');
    const userNode =
      regenFrom ||
      addNode(session.id, {
        parentId,
        role: 'user',
        content: userDisplayText,
        files: filesForStore.length ? filesForStore : undefined,
        deep: deep || undefined,
      });
    // 提问一落库就把分支尖指向它: 否则深度任务的分钟级执行窗口里
    // leafId 还是 null,会话详情走 pathOf 什么都拿不出来——重开 app 看到空对话。
    if (!regenFrom) setLeaf(session.id, userNode?.id || null);
    if (!regenFrom) send({ type: 'user', id: userNode?.id || null, parentId: userNode?.parentId || null });
    else send({ type: 'user', id: userNode.id, parentId: userNode.parentId || null });

    // 冷附件归档：深度模式文本/代码附件落盘到 data/details/ 并写入 blockAttachments + attachment_fts（答完自动重绑至 assistant Block）
    if (!regenFrom && userNode && deepTextFiles.length > 0) {
      try {
        for (const tf of deepTextFiles) {
          saveBlockAttachment({
            sessionId: session.id,
            blockId: userNode.id,
            kind: 'file',
            title: tf.name,
            payload: { name: tf.name, text: tf.text },
            createdAt: userNode.createdAt,
          });
        }
      } catch (err) {
        console.warn(`[block-store] 深度附件归档跳过（${session.id}）：${errorMessage(err)}`);
      }
    }

    // 自动记忆压缩前置钩子：上下文触达阈值且有足够未压缩历史时，先在后台提炼结构化工作记忆；
    // 故障严格隔离——压缩超时或失败绝不阻断本轮正常对话。
    if (!regenFrom && userNode && cfg.autoCompact && cfg.autoCompactThreshold > 0) {
      const liveForCheck = getSession(session.id) || session;
      const preCp = activeCheckpointForPath(liveForCheck, userNode.parentId || null);
      const preBudget = computeSessionContextBudget(liveForCheck, toBudgetCheckpointHint(preCp));
      // 扣除刚落库的本条 userNode，至少需要 6 条未压缩历史才自动压缩（保留最近 4 条 + 压缩 ≥ 2 条）
      if (preBudget.usedTokens >= cfg.autoCompactThreshold && preBudget.uncompactedMessages >= 7) {
        trySend({ type: 'memory_compact_start', trigger: 'auto', beforeTokens: preBudget.usedTokens });
        try {
          const activeTitles = surfaces.bySession(session.id)
            .filter((sf) => sf.status === 'active')
            .map((sf) => sf.title)
            .filter(Boolean);
          const cr = await compactSessionMemory({
            session: liveForCheck,
            trigger: 'auto',
            excludeTailNodeId: userNode.id,
            activeSurfaceTitles: activeTitles,
            onCompactionCommitted: (sid) => {
              const liveAfter = getSession(sid);
              if (liveAfter?.hermesGen) surfaces.migrateHermesGen(sid, liveAfter.hermesGen);
            },
            signal: deep ? undefined : abort.signal,
          });
          session = getSession(session.id) || session;
          trySend({
            type: 'memory_compact_end',
            ok: true,
            trigger: 'auto',
            beforeTokens: cr.beforeTokens,
            afterTokens: cr.afterTokens,
            savedTokens: cr.savedTokens,
            compactedCount: cr.compactedCount,
            watermarkNodeId: cr.checkpoint.watermarkNodeId,
            memory: cr.checkpoint.memory,
          });
        } catch (err) {
          console.warn(`[memory] 自动压缩跳过（${session.id}）：${errorMessage(err)}`);
          trySend({
            type: 'memory_compact_end',
            ok: false,
            trigger: 'auto',
            error: errorMessage(err),
          });
        }
      }
    }

    // 计算当前活跃记忆检查点：若本会话存在已压缩水位线，允许跨会话召回按需下钻「水位线之前已被移出上下文」的早期原话
    const activeCp = activeCheckpointForPath(session, userNode.parentId || null);
    // 窗口级统一隔离与增量去重（CONTRACT-V2 §3.5）：
    // 只扫描当前活跃路径 [watermarkNodeId 之后 .. parentId] 计算 visibleBlockIds 与历史轮次原样回放信封。
    const activeWindow = computeActiveWindowContext(session, userNode ? (userNode.parentId || null) : null, activeCp);

    const firstTurnImage = files.find((f) => typeof f.image === 'string' && f.image.startsWith('data:image/')) || null;
    const queryImage = firstTurnImage?.image || null;

    let recallBlock = '';
    let turnQueryVec: Float32Array | null = null;
    const autoInjectedBlockIds = new Set<string>();
    if (userNode) {
      if (regenFrom) {
        // 同提问节点重生成回答：直接复用该 userNode 已落账的 turnRecalls（保 KV 缓存）
        const existing = getTurnRecall(userNode.id);
        if (existing) {
          recallBlock = formatMemoryContextEnvelope(existing.payload);
          for (const bid of existing.blockIds) autoInjectedBlockIds.add(bid);
        }
      } else if ((userDisplayText || queryImage) && body.recall !== false) {
        const rec = await recallForTurn({
          query: userDisplayText || '图片内容回忆',
          queryImage,
          excludeBlockIds: activeWindow.visibleBlockIds,
          excludeSessionId: activeWindow.entireSessionVisible ? session.id : null,
          signal: deep ? undefined : abort.signal,
        });
        turnQueryVec = rec.queryVec;
        if (rec.exposureSnapshots.length > 0) {
          try {
            recordTurnExposures({
              userNodeId: userNode.id,
              sessionId: session.id,
              queryText: userDisplayText || '图片内容回忆',
              queryVec: rec.queryVec,
              snapshots: rec.exposureSnapshots,
            });
          } catch (err) {
            console.warn(`[feedback] 曝光快照落库跳过：${errorMessage(err)}`);
          }
        }
        if (rec.payload && rec.payload.blocks.length > 0) {
          saveTurnRecall(userNode.id, session.id, rec.payload);
          recallBlock = rec.promptBlock;
          for (const bid of rec.blockIds) autoInjectedBlockIds.add(bid);
          trySend({
            type: 'recall',
            userNodeId: userNode.id,
            learnerModel: rec.learnerModel,
            items: rec.items,
            blocks: rec.payload.blocks,
          });
        }
      }
    }

    if (deep) {
      // 深度轮：占锁 → hermes → 落库 → 放锁，全部交给 runDeepTurn（与工作台动作共用）。
      // GENUI_V2 默认开启双 Agent 分工：Hermes 只收轻量 ui-brief 契约，画界面交给下游 GUI Synthesizer。
      const active = surfaces.bySession(session.id).find((s) => s.status === 'active');
      const allowScripts = body.scripts !== false;
      const openHint = GENUI_V2_ENABLED
        ? SURFACE_HINT_BRIEF
        : (allowScripts ? SURFACE_HINT_OPEN + SURFACE_HINT_OPEN_SCRIPTS : SURFACE_HINT_OPEN);
      const hasHint = GENUI_V2_ENABLED ? SURFACE_HINT_HAS_V2 : SURFACE_HINT_HAS;
      const hint = !WORKBENCH_ENABLED ? ARTIFACT_HINT : active ? hasHint + openHint : openHint;
      const deepPromptText = recallBlock ? `${recallBlock}\n\n${userDisplayText}` : userDisplayText;
      try {
        await runDeepTurn({
          session,
          userNode,
          prompt: deepPromptText + hint,
          rawUserPrompt: userDisplayText,
          images: deepImages.length ? deepImages : undefined,
          textFiles: deepTextFiles.length ? deepTextFiles : undefined,
          browserPreview,
          allowScripts,
          send: trySend,
          signal: abort.signal,
        });
        if (queryImage) {
          const fresh = getSession(session.id);
          const leafNode = fresh?.leafId ? findNode(fresh, fresh.leafId) : null;
          const targetBlockId = leafNode?.role === 'assistant' ? leafNode.id : userNode.id;
          void indexBlockVisualVector({
            sessionId: session.id,
            blockId: targetBlockId,
            image: queryImage,
            imageName: firstTurnImage?.name || 'image',
            caption: userDisplayText,
            createdAt: leafNode?.createdAt || userNode.createdAt,
          });
        }
        scheduleStructExtraction(session.id);
      } finally {
        clearInterval(heartbeat);
        // 锁由 runDeepTurn 的 finally 按引用释放。这里绝不能无条件 delete：
        // 否则会把「刚被队列取走并占上的动作锁」删掉，聊天轮与动作轮并发打 Hermes。
      }
      return res.end();
    }

    const memoryBlock = activeCp && hasMemoryContent(activeCp.memory)
      ? formatWorkingMemoryForPrompt(activeCp.memory)
      : '';
    const effectiveSysPrompt = cfg.systemPrompt
      ? `${cfg.systemPrompt}\n\n${INLINE_VISUAL_HINT}`
      : INLINE_VISUAL_HINT;
    const messages: any[] = toApiMessages(session, effectiveSysPrompt, userNode.parentId || null, {
      memoryBlock: memoryBlock || undefined,
      watermarkNodeId: activeCp?.watermarkNodeId || null,
      turnRecallEnvelopes: activeWindow.envelopeByUserNodeId,
    });
    // 本轮增量记忆附着在当轮 user 消息前（绝不塞头部 system，最大化前缀 KV 缓存命中）
    const baseUserText = regenFrom ? userNode.content : text;
    const currentUserText = recallBlock ? `${recallBlock}\n\n${baseUserText}` : baseUserText;
    messages.push({
      role: 'user',
      content: regenFrom ? userContent(currentUserText, userNode.files) : userContent(currentUserText, files),
    });

    let content = '';
    let reasoning = '';
    const toolLog: {
      key: string;
      tool: string;
      label: string;
      status: string;
      ts: number;
      ms?: number;
      items?: { title?: string; url?: string; snippet?: string }[];
      page?: { url?: string; title?: string; chars: number; truncated: boolean };
      error?: string;
    }[] = [];   // 前端工具卡的持久化摘要
    let annotations: import('./types.js').UrlCitation[] | null = null;
    let serverCalls: object[] | null = null;
    let streamError: { message?: string; aborted?: boolean } | null = null;
    let normalizedUsage: import('./types.js').Usage | null = null;

    let generatedTitle = '';
    const isFirstAnswer = !(getSession(session.id)?.nodes || []).some((n) => n.role === 'assistant');

    // emit 闭包把 deepseek 官方事件翻译成前端统一的事件形态
    const emitFn = (evt: any) => {
          if (evt.type === 'content') {
            content += evt.text;
            send({ type: 'content', text: evt.text });
          } else if (evt.type === 'reasoning') {
            reasoning += evt.text;
            send({ type: 'reasoning', text: evt.text });
          } else if (evt.type === 'annotations') {
            annotations = evt.list;
            send({ type: 'annotations', list: evt.list });
          }
          else if (evt.type === 'done') {
            if (evt.serverCalls) serverCalls = evt.serverCalls;
            if (evt.annotations) annotations = evt.annotations;
            if (evt.title) generatedTitle = evt.title;
          } else if (evt.type === 'tool_start') {
            // deepseek 官方事件带 evt.call；hermes 事件直接带 key/tool/label
            const t = evt.call
              ? describeCall(evt.call)
              : { tool: evt.tool || 'tool', label: evt.label || evt.tool || 'tool' };
            const item = {
              key: evt.key || `${evt.step}:${evt.call?.index ?? 0}`,
              tool: t.tool,
              label: t.label,
              status: 'running',
              ts: Date.now(),
            };
            toolLog.push(item);
            send({ type: 'tool_start', key: item.key, tool: t.tool, label: t.label });
          } else if (evt.type === 'tool_result') {
            const key = evt.key || `${evt.step}:${evt.call?.index ?? 0}`;
            const item = toolLog.find((x) => x.key === key) || toolLog[toolLog.length - 1];
            const ok = evt.call?.status !== 'failed';
            /** @type {import('./types.js').SseToolResultEvt} */
            const payload = {
              type: 'tool_result',
              key,
              ok,
              ms: item ? Date.now() - item.ts : 0,
              items: (evt.call?.sources || []).slice(0, 6).map((x: any) => ({
                title: x.title,
                url: x.url,
                snippet: x.snippet,
              })),
              page: evt.call?.page
                ? {
                    url: evt.call.page.url,
                    title: evt.call.page.title,
                    // 官方不同版本给过 chars / length / content 三种字段，
                    // 都没有就退到正文长度，实在没有才写 0
                    chars:
                      evt.call.page.chars ??
                      evt.call.page.length ??
                      (typeof evt.call.page.content === 'string'
                        ? evt.call.page.content.length
                        : 0),
                    truncated: !!evt.call.page.truncated,
                  }
                : undefined,
              error: evt.call?.error?.code,
            };
            if (item) {
              item.status = ok ? 'ok' : 'fail';
              item.ms = payload.ms;
              if (payload.items.length) item.items = payload.items;
              if (payload.page) item.page = payload.page;
              if (payload.error) item.error = payload.error;
            }
            send(payload as ServerEvent);
          } else if (evt.type !== 'done') {
            send(evt);
          }
    };

    const invokeChat = (msgs: unknown[]) =>
      runChat({
        messages: msgs,
        model,
        cfg,                     // 带上本轮覆盖过的配置（useSearch 等）
        sessionId: session.id,
        signal: abort.signal,
        emit: emitFn,
        clientTools: body.recall !== false ? MEMORY_TOOLS : undefined,
      });

    try {
      let workingMsgs = messages;
      let result;
      try {
        result = await invokeChat(workingMsgs);
      } catch (firstErr) {
        // 历史轮次的 file_id 可能已被删除、过期或属于另一把 API Key：
        // 若还没吐出任何内容，摘掉失效 file_id 降级为文本占位后自动重试一次。
        const missing = !content && !reasoning && !toolLog.length ? extractMissingFileIds(firstErr) : null;
        if (missing && missing.size) {
          workingMsgs = stripMissingFileIds(workingMsgs, missing);
          trySend({ type: 'notice', text: '部分历史附件已失效，已自动跳过并继续回答' });
          result = await invokeChat(workingMsgs);
        } else {
          throw firstErr;
        }
      }

      // 轻量只读记忆工具循环（最多 4 轮）：主模型按需自主调 memory_search / memory_read_block / memory_read_attachment 等
      let memToolRound = 0;
      const rescuedBlockIds = new Set<string>();
      const memToolScope = {
        excludeBlockIds: activeWindow.visibleBlockIds,
        excludeSessionId: activeWindow.entireSessionVisible ? session.id : null,
      };
      while (
        result.finishReason === 'tool_calls'
        && Array.isArray(result.toolCalls)
        && result.toolCalls.length > 0
        && memToolRound < 4
      ) {
        const memCalls = result.toolCalls.filter((tc) => MEMORY_TOOL_NAMES.has(tc.function.name));
        if (!memCalls.length) break;
        memToolRound += 1;
        workingMsgs = [
          ...workingMsgs,
          { role: 'assistant', content: result.content || null, tool_calls: memCalls },
        ];
        for (const tc of memCalls) {
          const t0 = Date.now();
          const key = `mem:${memToolRound}:${tc.id}`;
          const label = `记忆工具：${tc.function.name}`;
          toolLog.push({ key, tool: tc.function.name, label, status: 'running', ts: t0 });
          trySend({ type: 'tool_start', key, tool: tc.function.name, label });
          const out = await executeMemoryTool(tc.function.name, tc.function.arguments, memToolScope);
          const ms = Date.now() - t0;
          const logItem = toolLog.find((x) => x.key === key);
          if (logItem) {
            logItem.status = out.ok ? 'ok' : 'fail';
            logItem.ms = ms;
          }
          trySend({ type: 'tool_result', key, ok: out.ok, ms });
          // FN 盲区探针：若主模型靠 memory_search / memory_timeline / memory_read_block 捞出了自动召回漏掉的块，记为 tool_rescue 弱正例并推前端
          if (out.ok && userNode && rescuedBlockIds.size < 3) {
            try {
              const parsedOut = JSON.parse(out.text) as Record<string, unknown>;
              const foundIds: string[] = [];
              if (tc.function.name === 'memory_read_block' && typeof parsedOut.blockId === 'string') {
                foundIds.push(parsedOut.blockId);
              } else if (tc.function.name === 'memory_search' && Array.isArray(parsedOut.blocks)) {
                for (const b of parsedOut.blocks.slice(0, 3)) {
                  if (b && typeof (b as { blockId?: unknown }).blockId === 'string') {
                    foundIds.push((b as { blockId: string }).blockId);
                  }
                }
              } else if (tc.function.name === 'memory_timeline' && Array.isArray(parsedOut.entries)) {
                for (const e of parsedOut.entries.slice(0, 2)) {
                  if (e && typeof (e as { blockId?: unknown }).blockId === 'string') {
                    foundIds.push((e as { blockId: string }).blockId);
                  }
                }
              }
              for (const bid of foundIds) {
                if (rescuedBlockIds.size >= 3) break;
                if (!bid || autoInjectedBlockIds.has(bid) || activeWindow.visibleBlockIds.has(bid) || rescuedBlockIds.has(bid)) continue;
                const blk = getBlock(bid);
                if (!blk || !blk.isActive) continue;
                rescuedBlockIds.add(bid);
                const feat = buildBlockFeatureForRescue(bid, turnQueryVec);
                recordToolRescueFn({
                  userNodeId: userNode.id,
                  sessionId: session.id,
                  blockId: bid,
                  queryText: userDisplayText,
                  queryVec: turnQueryVec,
                  features: feat?.features,
                  baseScore: feat?.baseScore ?? 0.25,
                });
                const refSess = getSession(blk.sessionId);
                const uRef = blk.userNodeId ? refSess?.nodes?.find((x) => x.id === blk.userNodeId) : null;
                const aRef = blk.assistantNodeId ? refSess?.nodes?.find((x) => x.id === blk.assistantNodeId) : null;
                const rescueItem: RecallItem = {
                  blockId: bid,
                  sessionId: blk.sessionId,
                  sessionTitle: refSess?.title || '历史对话',
                  nodeId: blk.assistantNodeId || blk.userNodeId,
                  snippet: String(uRef?.content || aRef?.content || '').replace(/\s+/g, ' ').slice(0, 140),
                  score: feat?.baseScore ?? 0.25,
                  baseScore: feat?.baseScore ?? 0.25,
                  matchType: 'hybrid',
                  sourceDate: formatDateYmd(blk.createdAt) || '',
                  sourceCreatedAt: blk.createdAt,
                  wasMissed: true,
                  feedback: 2,
                  feedbackReason: 'tool_rescue',
                };
                trySend({ type: 'recall_rescue', userNodeId: userNode.id, item: rescueItem });
              }
            } catch { /* 非 JSON 工具输出跳过 */ }
          }
          workingMsgs.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: out.text,
          });
        }
        result = await invokeChat(workingMsgs);
      }

      normalizedUsage = normalizeUsage(result.usage);
      trySend({ type: 'done', usage: normalizedUsage || undefined, finishReason: result.finishReason });
    } catch (err) {
      streamError = err;
      // 编号已经在响应头里了（handleRequest 统一生成）：这里取出来随错误事件送回前端，
      // 用户看到的「（编号 abc123）」就能在日志里 grep 到这一行，不用再猜是哪次请求
      const reqId = String(res.getHeader('X-Request-Id') || '');
      console.warn(`[req ${reqId}] chat 中断：${errorMessage(err)}`);
      trySend({
        type: 'error',
        message: errorMessage(err),
        aborted: isAbortError(err),
        requestId: reqId || undefined,
      });
    } finally {
      clearInterval(heartbeat);
    }

    // 助手回答挂到刚才那条提问下面，并把「当前分支」移到新回答。
    // 注意：setLeaf 必须在 send 之前完成——客户端中途断开时 send 会抛，
    // 一旦跳过 setLeaf，会话就会停在「有节点但 leafId 为空」的坏状态，
    // 前端刷新后拿到的就是一份空对话。
    // 用户中途点「停止」时 content 里已经有部分文字，也要落库，
    // 否则刷新后这段回答凭空消失（aborted 只表示没说完）。
    const abortedWithText = !!streamError?.aborted && content.trim().length > 0;
    if ((!streamError || abortedWithText) && content.trim() && userNode) {
      const assistantNode = addNode(session.id, {
        parentId: userNode.id,   // 重新生成时 userNode 就是原来那条提问
        role: 'assistant',
        content,
        reasoning: reasoning || undefined,
        model,
        annotations: annotations || undefined,
        serverCalls: serverCalls || undefined,
        usage: normalizedUsage || undefined,
        tools: toolLog.length
          ? toolLog.map((t) => ({
              tool: t.tool,
              label: t.label,
              status: t.status,
              items: t.items,
              page: t.page,
              error: t.error,
              ms: t.ms,
            }))
          : undefined,
      });
      setLeaf(session.id, assistantNode?.id || userNode.id);
      // 多模态图片向量异步入库（不往 nodes 表存大体积 base64，但保留跨模态视觉召回能力）
      if (assistantNode && queryImage) {
        void indexBlockVisualVector({
          sessionId: session.id,
          blockId: assistantNode.id,
          image: queryImage,
          imageName: firstTurnImage?.name || 'image',
          caption: userDisplayText,
          createdAt: assistantNode.createdAt,
        });
      }
      // 冷附件归档：快速模式联网搜索/读页结果与引用来源落入 blockAttachments + attachment_fts（零向量污染）
      const annList = Array.isArray(annotations) ? (annotations as import('./types.js').UrlCitation[]) : [];
      const scList = Array.isArray(serverCalls) ? (serverCalls as object[]) : [];
      const externalToolLog = toolLog.filter((t) => !MEMORY_TOOL_NAMES.has(t.tool));
      if (assistantNode && (externalToolLog.length || annList.length || scList.length)) {
        try {
          const searchLabels = externalToolLog.map((t) => t.label).filter(Boolean).slice(0, 3);
          const summaryTitle = searchLabels.join('、').slice(0, 120) || '联网检索与来源引用';
          saveBlockAttachment({
            sessionId: session.id,
            blockId: assistantNode.id,
            kind: 'web_search',
            title: summaryTitle,
            payload: {
              tools: externalToolLog,
              annotations: annList,
              serverCalls: scList,
            },
            createdAt: assistantNode.createdAt,
          });
        } catch (err) {
          console.warn(`[block-store] 快速模式工具附件归档跳过（${session.id}）：${errorMessage(err)}`);
        }
      }
      if (normalizedUsage) {
        recordUsage({
          sessionId: session.id,
          nodeId: assistantNode?.id || null,
          source: 'fast',
          model,
          usage: normalizedUsage,
        });
      }
      if (generatedTitle && isFirstAnswer) {
        updateSession(session.id, { title: generatedTitle });
      }
      const freshForBudget = getSession(session.id);
      const budgetHint = freshForBudget ? toBudgetCheckpointHint(activeCheckpointForPath(freshForBudget)) : null;
      trySend({
        type: 'end',
        assistantId: assistantNode?.id || null,
        ...(normalizedUsage ? { usage: normalizedUsage } : {}),
        ...(freshForBudget ? { contextBudget: computeSessionContextBudget(freshForBudget, budgetHint) } : {}),
      });
      trySend({ type: 'title', title: getSession(session.id)?.title || '新对话' });
      scheduleStructExtraction(session.id);
    } else {
      // 中止/失败：提问已经落库了，分支停在这条提问上，重试时可以复用它。
      // 但重新生成场景下 userNode 已有旧回答子节点——leaf 必须落到最深的
      // 幸存末端,否则旧回答从当前路径消失且分支导航不可达（等同丢失）
      if (userNode) setLeaf(session.id, deepestLeaf(session, userNode.id) || userNode.id);
      trySend({ type: 'end', assistantId: null });
    }

      res.end();
      return true;
    } finally {
      lock.release();
    }
    }

  return false;
}
