/* 附件、发送、SSE、刷新会话。 */
import { errorMessage, errorName, isAbortError } from './errors.js';
import { ARTIFACT_FENCE, formatArtifactResponse } from './artifact-contract.js';
import { SURFACE_FENCE } from './surface-contract.js';
import { state, els, LS, el, fmtNum, hooks, ui, type Attachment } from './store.js';
import { api, authHeaders, showAuthGate, toast } from './http.js';
import { fmtTokens, formatMsgUsageText, renderContextMeter } from './usage-ui.js';
import { syncMemoryBtn, triggerManualCompact } from './memory-ui.js';
import { notifyDeepComplete, requestNotifyPermissionOnce } from './notify.js';
import { capturePhoto, inShell } from './native.js';
import {
  syncSessionSurfaces,
  syncPendingBriefs,
  applySnapshot,
  mountSurface,
  stopAllSurfacePolls,
  handleStreamSurfaceEvent,
  type SurfaceSnapshot,
} from './surfaces-client.js';
import {
  updateSendState,
  autosize,
  scrollToBottom,
  anchorQuestion,
  updateAnchorSpacer,
  clearStreamAnchor,
  applyAccurateCV,
} from './layout.js';
import {
  loadSessions,
  renderSessionList,
  renderMessages,
  addUserMessage,
  addAssistantMessage,
  addToolCard,
  fillToolResult,
  showArtifactForm,
  showBrowserPreview,
  cssEscape,
} from './chat-ui.js';

const PURPOSE_MAP = [
  // 纯文本/表格/电子书：不计费，传 user_data
  { re: /\.(txt|md|markdown|csv|json|js|ts|py|java|c|cpp|go|rs|html|css|xml|yml|yaml|log)$/i, purpose: 'user_data' },
  { re: /\.(xlsx|xls|epub|mobi)$/i, purpose: 'user_data' },
  // 主流图片格式：官方 Files API purpose=user_data 原生支持 JPEG/PNG/GIF/WebP 跨轮视觉引用（不收 OCR 费）
  { re: /\.(png|jpe?g|webp|gif)$/i, purpose: 'user_data' },
  // 需要解析的文档
  { re: /\.(pdf|doc|docx|ppt|pptx)$/i, purpose: 'rich_layout_recognition' },
  // 非常规图片（BMP/TIFF 等浏览器无法直出标准格式时兜底）
  { re: /\.(bmp|tiff?)$/i, purpose: 'text_recognition' },
];

export function isImageFileLike(name: string, type?: string): boolean {
  if (/^image\//i.test(type || '')) return true;
  return /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(String(name || ''));
}

export function isTextFileLike(name: string, type?: string): boolean {
  if (/^text\//i.test(type || '')) return true;
  if (/^application\/(json|xml|javascript|x-yaml|yaml|sql|x-sh)/i.test(type || '')) return true;
  return /\.(txt|md|markdown|csv|tsv|json|js|ts|tsx|jsx|mjs|cjs|py|java|c|cpp|h|hpp|go|rs|html|htm|css|xml|yml|yaml|log|sh|sql|ini|toml|conf)$/i.test(String(name || ''));
}

const MAX_DEEP_TEXT_CHARS = 48_000;

export async function readTextAttachment(file: File, maxChars = MAX_DEEP_TEXT_CHARS): Promise<string | null> {
  try {
    const raw = await file.text();
    if (!raw || raw.includes('\u0000')) return null;
    if (raw.length > maxChars) return `${raw.slice(0, maxChars)}\n…[已截断，原文共 ${raw.length} 字符]`;
    return raw;
  } catch {
    return null;
  }
}

async function prepareDeepImageUrl(file: File): Promise<{ url: string | null; tooBig: boolean }> {
  let url = await shrinkImage(file);
  if (!url) url = await fileToDataUrl(file);
  if (!url || !url.startsWith('data:image/')) return { url: null, tooBig: false };
  if (url.length > 1_200_000) return { url: null, tooBig: true };
  return { url, tooBig: false };
}

export function purposeFor(name: string, type: string | undefined) {
  for (const { re, purpose } of PURPOSE_MAP) if (re.test(name)) return purpose;
  if (/^image\/(png|jpeg|webp|gif)$/i.test(type || '')) return 'user_data';
  return 'text_recognition';
}

export function fmtSize(n: number | null | undefined) {
  if (!n && n !== 0) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/** 上传一个文件：把原始字节发给后端，后端转发到官方 /files */
export async function uploadFile(file: File, purposeOverride?: string) {
  const purpose = purposeOverride || purposeFor(file.name, file.type);
  const res = await fetch('/api/files', {
    method: 'POST',
    headers: authHeaders({
      'X-Filename': encodeURIComponent(file.name),
      'X-Purpose': purpose,
      'Content-Type': 'application/octet-stream',
    }),
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export function renderAttachments() {
  if (!els.attachStrip) return;
  els.attachStrip.innerHTML = '';
  if (!state.attachments.length) {
    els.attachStrip.hidden = true;
    return;
  }
  els.attachStrip.hidden = false;
  state.attachments.forEach((f, idx) => {
    const thumbSrc = typeof f.image === 'string' && f.image.startsWith('data:image/') ? f.image : '';
    const hasThumb = Boolean(thumbSrc);
    const chip = el('div', `chip${hasThumb ? ' has-thumb' : ''}${f.uploading ? ' uploading' : ''}${f.error ? ' is-error' : ''}`);
    if (hasThumb) {
      const img = document.createElement('img');
      img.className = 'chip-thumb';
      img.src = thumbSrc;
      img.alt = f.name || '图片附件';
      chip.append(img);
    }
    chip.append(el('span', 'c-name', f.name));
    chip.append(el('span', 'c-size', f.error ? '失败' : f.uploading ? '解析中…' : fmtSize(f.size)));
    const x = el('button', 'c-x');
    x.type = 'button';
    x.setAttribute('aria-label', '移除附件');
    x.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    x.addEventListener('click', () => {
      state.attachments.splice(idx, 1);
      renderAttachments();
      updateSendState();
    });
    chip.append(x);
    els.attachStrip.append(chip);
  });
}

const MAX_UPLOAD = 100 * 1024 * 1024;
const MAX_IMAGE_UPLOAD = 64 * 1024 * 1024;

/**
 * 「+」入口。触屏设备先给两个选项（拍照 / 选文件），桌面直接弹文件框——
 * 桌面上没有相机，多一层菜单纯属添乱。
 */
export function openAttach() {
  const menu = els.attachMenu;
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  if (!menu || !coarse) {
    els.filePicker?.click();
    return;
  }
  if (!menu.hidden) {
    closeAttach();
    return;
  }
  menu.hidden = false;
  els.btnAttach?.setAttribute('aria-expanded', 'true');
  // 点外面关掉：菜单是浮层，用户不点它就该消失
  setTimeout(() => document.addEventListener('pointerdown', onDocPointer, { once: true }), 0);
}

function onDocPointer(e: PointerEvent) {
  const target = e.target as Node | null;
  if (target && els.attachMenu?.contains(target)) return;
  if (target && els.btnAttach?.contains(target)) return;
  closeAttach();
}

export function closeAttach() {
  if (els.attachMenu) els.attachMenu.hidden = true;
  els.btnAttach?.setAttribute('aria-expanded', 'false');
}

export function attachMenuOpen() {
  return !!els.attachMenu && !els.attachMenu.hidden;
}

/**
 * 拍照入口：壳内优先走原生相机。
 * 自定义 WebChromeClient 不看 `capture` 属性（它只用 params.createIntent()），
 * 所以壳里点「拍照」只会弹文件管理器——必须走 NativeBridge.takePhoto。
 * 浏览器里没有桥，退回 <input capture>：移动 Safari/Chrome 会直接开相机。
 */
export async function takePhoto() {
  const picker = els.cameraPicker;
  if (inShell()) {
    try {
      const files = await capturePhoto();
      if (!files.length) {
        toast('没拿到照片，重试一次？', true);
        return;
      }
      await addFiles(files);
      updateSendState();
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 用户自己取消不是错误，别弹红字骂他
      if (/取消/.test(msg)) return;
      toast(`相机打不开：${msg}，试试从文件里选`, true);
      // 继续往浏览器兜底走，不因为原生路径失败就完全没入口
    }
  }
  picker?.click();
}

/** 非常规图片（BMP/TIFF 等）转成 JPEG 文件以便按 purpose=user_data 原生视觉上传 */
export function convertImageToJpegFile(file: File, maxSpan = 2048, quality = 0.9): Promise<File | null> {
  return new Promise((resolve) => {
    if (typeof createImageBitmap !== 'function' || typeof File !== 'function') return resolve(null);
    const timer = setTimeout(() => resolve(null), 4000);
    createImageBitmap(file)
      .then((bmp) => {
        const scale = Math.min(1, maxSpan / Math.max(bmp.width, bmp.height));
        const w = Math.max(1, Math.round(bmp.width * scale));
        const h = Math.max(1, Math.round(bmp.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
        bmp.close?.();
        canvas.toBlob(
          (blob) => {
            clearTimeout(timer);
            if (!blob) return resolve(null);
            const jpgName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
            resolve(new File([blob], jpgName, { type: 'image/jpeg' }));
          },
          'image/jpeg',
          quality,
        );
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(null);
      });
  });
}

export async function addFiles(fileList: FileList | File[]) {
  let warnedPro = false;
  const deepOnly = state.deepLocked;
  const preferDeep = state.deepLocked || state.deepMode;
  for (const file of Array.from(fileList)) {
    if (!file) continue;
    const isImg = isImageFileLike(file.name, file.type);
    const isTxt = !isImg && isTextFileLike(file.name, file.type);
    const initialPurpose = purposeFor(file.name, file.type);
    const sizeLimit = isImg && initialPurpose === 'user_data' ? MAX_IMAGE_UPLOAD : MAX_UPLOAD;
    if (file.size > sizeLimit) {
      toast(
        sizeLimit === MAX_IMAGE_UPLOAD
          ? `「${file.name}」超过 64MB，官方图片接口收不了`
          : `「${file.name}」超过 100MB，官方接口收不了`,
        true,
      );
      continue;
    }
    if (deepOnly && !isImg && !isTxt) {
      toast(`深度模式目前支持图片与纯文本/代码文件，暂不支持「${file.name}」（PDF/Office 请在快速模式会话中解析）`, true);
      continue;
    }
    const item: Attachment = {
      name: file.name,
      size: file.size,
      purpose: initialPurpose,
      isImage: isImg || undefined,
      rawFile: file,
      uploading: true,
    };
    state.attachments.push(item);
    renderAttachments();
    try {
      // 深度会话（已锁定）直接本地制备内联图片/文本，不消耗 DeepSeek Files 上传
      if (deepOnly) {
        if (isImg) {
          const { url, tooBig } = await prepareDeepImageUrl(file);
          if (tooBig || !url) throw new Error(tooBig ? '图片压缩后仍过大，请换小一点的图' : '无法读取该图片');
          item.image = url;
          item.deepInline = true;
        } else {
          const txt = await readTextAttachment(file);
          if (!txt) throw new Error('无法作为纯文本读取该文件');
          item.textContent = txt;
          item.deepInline = true;
        }
        item.uploading = false;
      } else {
        // 未锁定时先同时兼容快速与深度：尝试上传官方 Files API，同时按需准备深度内联载荷
        let uploadTarget: File = file;
        if (isImg && item.purpose !== 'user_data') {
          const converted = await convertImageToJpegFile(file);
          if (converted && converted.size <= MAX_IMAGE_UPLOAD) {
            uploadTarget = converted;
            item.purpose = 'user_data';
          }
        }
        let uploadErr: unknown = null;
        try {
          const r = await uploadFile(uploadTarget, item.purpose);
          item.fileId = r.fileId;
          item.purpose = r.purpose;
        } catch (err) {
          uploadErr = err;
        }
        if (preferDeep && isImg) {
          const { url, tooBig } = await prepareDeepImageUrl(file);
          if (url) {
            item.image = url;
            item.deepInline = true;
          } else if (tooBig) {
            item.imageTooBig = true;
          }
        } else if (preferDeep && isTxt) {
          const txt = await readTextAttachment(file);
          if (txt) {
            item.textContent = txt;
            item.deepInline = true;
          }
        }
        // 非深度模式或深度内联也没成功时，按原上传错误失败
        if (uploadErr && !(preferDeep && item.deepInline)) {
          throw uploadErr;
        }
        item.uploading = false;
        // 快速模式：user_data 图片直接靠 file_id 多轮原生视觉引用，无需额外内联 base64；
        // 仅非常规图片且转码失败落回 text_recognition 时，才保留首轮 data URL 兜底
        if (!preferDeep && isImg && item.purpose !== 'user_data') {
          let url = await shrinkImage(file);
          if (!url) url = await fileToDataUrl(file);
          if (url) {
            const bytes = Math.round((url.length * 3) / 4);
            if (bytes > 1.2 * 1024 * 1024) {
              item.imageTooBig = true;
              item.image = undefined;
            } else {
              item.image = url;
            }
          }
        }
        if (!preferDeep && isImg && state.model === 'deepseek-v4-pro' && !warnedPro) {
          warnedPro = true;
          toast('当前模型 deepseek-v4-pro 不支持看图，切到 deepseek-flash 即可识别图片');
        }
      }
    } catch (err) {
      item.uploading = false;
      item.error = errorMessage(err);
      toast(`「${file.name}」上传失败：${errorMessage(err)}`, true);
    }
    renderAttachments();
    updateSendState();
  }
}

/** 图片等比压到 1600px 内并转 JPEG，避免 base64 撑爆请求体（服务端上限 2MB） */
export function shrinkImage(file: File, maxSpan = 1600, quality = 0.86): Promise<string | null> {
  return new Promise((resolve) => {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type || '')) return resolve(null);
    if (typeof createImageBitmap !== 'function') return resolve(null);
    const timer = setTimeout(() => resolve(null), 4000);
    createImageBitmap(file)
      .then((bmp) => {
        const scale = Math.min(1, maxSpan / Math.max(bmp.width, bmp.height));
        const w = Math.max(1, Math.round(bmp.width * scale));
        const h = Math.max(1, Math.round(bmp.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
        bmp.close?.();
        const url = canvas.toDataURL('image/jpeg', quality);
        clearTimeout(timer);
        resolve(url);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(null);
      });
  });
}

export function fileToDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(typeof r.result === 'string' ? r.result : null);
    r.onerror = () => resolve(null);
    r.readAsDataURL(file);
  });
}

/* ============ 7. 发送 / 流式接收 ============ */

/**
 * 上次发送的上下文，重试按钮靠它把「同一条提问」再交一次：
 * userNodeId 有值说明服务端已落库，重试等于在这条提问下面重新生成。
 */
interface SendCtx {
  text: string;
  regenNodeId: string | null;
  files: Attachment[];
  artifactResponse: { assistantId?: string; fields: [string, string][] } | null;
  userNodeId?: string | null;
}
interface UsageInfo { prompt_tokens?: number; completion_tokens?: number; reasoning_tokens?: number }

let lastSendCtx: SendCtx | null = null;

export function retrySend() {
  if (!lastSendCtx || state.streaming) return;
  const ctx = lastSendCtx;
  if (ctx.regenNodeId) { send(ctx.regenNodeId); ui.autoRetryCount = 1; return; }
  // 表单回复：原样再交一次（同样的 assistantId + fields），不重新拼文本
  if (ctx.artifactResponse && !ctx.userNodeId) {
    send(null, ctx.artifactResponse);
    ui.autoRetryCount = 1;
    return;
  }
  // 服务端已确认落库的提问（user 事件回过 id）：重试=在这条提问下重新生成，
  // 不能再走全新发送——否则树上挂出重复的提问节点链
  if (ctx.userNodeId) { send(ctx.userNodeId); ui.autoRetryCount = 1; return; }
  els.input.value = ctx.text;
  // 附件也要带回——否则重试的消息只剩文本,附件静默丢失
  if (ctx.files?.length) {
    state.attachments = ctx.files.filter((f) => (f.fileId || f.deepInline || f.image || f.textContent) && !f.error);
    renderAttachments();
  }
  autosize();
  send();
  ui.autoRetryCount = 1;
}

export async function send(regenNodeId: string | null = null, artifactResponse: SendCtx['artifactResponse'] = null) {
  if (state.streaming) {
    stopStreaming();
    return;
  }
  const text = artifactResponse ? formatArtifactResponse(artifactResponse.fields) : regenNodeId
    ? (state.messages.find((m) => m.id === regenNodeId)?.content || '')
    : els.input.value.trim();
  const useDeep = state.deepLocked || state.deepMode;
  const files = regenNodeId
    ? []
    : state.attachments.filter((f) => (f.fileId || (useDeep && (f.deepInline || f.image || f.textContent || f.rawFile))) && !f.error);
  if (state.attachments.some((f) => f.uploading)) {
    toast('还有文件在上传，稍等一下', true);
    return;
  }
  if (!text && !files.length) return;

  // 快捷命令 /compact [可选保留重点]：直接触发当前会话手动记忆压缩
  if (!regenNodeId && !artifactResponse && !files.length) {
    const compactMatch = text.match(/^\/compact(?:\s+([\s\S]+))?$/i);
    if (compactMatch) {
      els.input.value = '';
      autosize();
      updateSendState();
      await triggerManualCompact({
        focus: compactMatch[1]?.trim() || '',
        onUpdated: () => renderMessages(),
      });
      return;
    }
  }

  // 若用户先在快速模式下添了附件、发送前才打开深度模式，按需从 rawFile 制备深度载荷
  if (useDeep && files.length) {
    const unsupported: string[] = [];
    for (const f of files) {
      if (typeof f.image === 'string' && f.image.startsWith('data:image/')) {
        f.deepInline = true;
        continue;
      }
      if (f.textContent) {
        f.deepInline = true;
        continue;
      }
      if (f.rawFile) {
        const isImg = f.isImage === true || isImageFileLike(f.name || '', f.rawFile.type);
        const isTxt = !isImg && isTextFileLike(f.name || '', f.rawFile.type);
        if (isImg) {
          const { url, tooBig } = await prepareDeepImageUrl(f.rawFile);
          if (tooBig || !url) {
            toast(`图片「${f.name}」${tooBig ? '压缩后仍过大' : '无法读取'}，请换小一点的图`, true);
            return;
          }
          f.image = url;
          f.isImage = true;
          f.deepInline = true;
          continue;
        }
        if (isTxt) {
          const txt = await readTextAttachment(f.rawFile);
          if (txt) {
            f.textContent = txt;
            f.deepInline = true;
            continue;
          }
        }
      }
      unsupported.push(f.name || '文件');
    }
    if (unsupported.length) {
      toast(`深度模式目前支持图片与纯文本/代码文件，暂不支持「${unsupported.slice(0, 3).join('、')}」（PDF/Office 请关闭深度模式解析）`, true);
      return;
    }
  } else if (!useDeep && files.length) {
    // 反向场景：先开了深度模式添附件后又关回快速模式，缺少 fileId 时提示重新上传
    const missingId = files.filter((f) => !f.fileId);
    if (missingId.length) {
      toast(`「${missingId[0].name}」尚未上传到快速模式文件服务，请移除后重新添加`, true);
      return;
    }
  }
  const wantsBrowserPreview = !artifactResponse && useDeep && state.config?.browserPreview
    && els.btnBrowserPreview.getAttribute('aria-pressed') === 'true';
  // 深度会话是线性的：编辑/重生成入口在 UI 层已隐藏,这里再拦一道
  if (useDeep && (state.editing || regenNodeId)) {
    toast('深度任务线程不支持编辑/重新生成——直接追问补充即可', true);
    return;
  }
  // 编辑旧提问：这条提问会被「新版本」取代显示，旧问答作为另一条分支留在树里
  const editing = regenNodeId ? null : state.editing;
  // 编辑第一句时 parentId 本来就是 null（挂在根上），
  // 所以「有没有 parentId 字段」必须单独判断，不能看值真假。
  const parentId = editing ? editing.parentId ?? null : null;
  const keepCount = editing ? state.messages.findIndex((m) => m.id === editing.nodeId) : state.messages.length;
  if (editing) {
    state.editing = null;
    els.hintText.textContent = '正在生成…';
    // 只保留到被编辑提问之前的消息，后面的先不显示
    state.messages = state.messages.slice(0, keepCount < 0 ? state.messages.length : keepCount);
    renderMessages();
  }

  if (!artifactResponse) els.input.value = '';
  els.btnBrowserPreview.setAttribute('aria-pressed', 'false');
  state.attachments = [];
  renderAttachments();
  autosize();
  updateSendState();

  if (useDeep) requestNotifyPermissionOnce();

  // 深度首轮的乐观锁必须在回声 DOM 创建之前——deep-linear 类在创建时读取，
  // 否则首轮的编辑/重生成按钮会暴露出来
  let optimisticLock = false;
  if (useDeep && !state.deepLocked) {
    state.deepLocked = true;   // 服务端首轮即绑定 hermesId,乐观先锁;失败会被 openSession 纠正
    optimisticLock = true;
    hooks.syncDeepUI();
  }

  let userMsg: HTMLElement | null = null;
  let localUser: { id: string | null; parentId?: string | null; role: 'user'; content: string; files?: Attachment[] } =
    { id: null, role: 'user', content: text, files: files.length ? files : undefined };
  // 表单回复也要留 ctx：请求在 user 事件落库前失败时，重试按钮必须真的能重试
  lastSendCtx = { text, regenNodeId: regenNodeId || null, files, artifactResponse: artifactResponse || null };
  ui.autoRetryCount = 0;
  if (regenNodeId) {
    // 复用原来那条提问，只把它后面的回答收起来（视图层）
    const idx = state.messages.findIndex((m) => m.id === regenNodeId);
    if (idx >= 0) {
      localUser = state.messages[idx];
      state.messages = state.messages.slice(0, idx + 1);
      renderMessages();
    }
  } else {
    userMsg = addUserMessage(text, null, files);
    state.messages.push(localUser);
  }

  // 锚定目标：普通发送/编辑是刚追加的提问元素；重新生成是树上那条旧提问
  const anchorEl = regenNodeId
    ? els.messages.querySelector(`.msg.user[data-id="${cssEscape(regenNodeId)}"]`)
    : userMsg;

  const handle = addAssistantMessage('', '', [], state.model);
  const toolsSeen: { tool?: string; label?: string; status?: string; ms?: number; error?: string; items?: unknown; page?: unknown }[] = [];

  let currentTool: { card: HTMLElement; head: HTMLElement; body: HTMLElement } | null = null;
  let citeList = null;
  let wasAborted = false;
  let roundBreak = false;   // 本轮流式块已经遇到过工具调用，下一段正文要另起段落
  let content = '';
  let reasoning = '';
  /** @type {import('../lib/types.js').Usage|null} */
  let usage: UsageInfo | null = null;

  state.streaming = true;
  updateSendState();
  els.hintText.textContent = wantsBrowserPreview ? '等待任务结束并返回浏览器截图…'
    : useDeep ? '深度任务执行中（可锁屏等待）…' : '正在生成…';
  anchorQuestion(anchorEl as HTMLElement | null);

  const ctrl = new AbortController();
  state.abortCtrl = ctrl;
  // 这次请求属于哪条流、回答落库后是哪条节点，都记下来用于收尾校验。
  // 不能用 sessionId 判断：新会话第一句时它还是 null，服务端随后才回填。
  const ownerToken = ++state.streamToken;
  let endAssistantId = null;
  let browserPreviewImage; // undefined: no result; null: no screenshot was available
  let artifactHtml;
  let surfaceSnapshot: SurfaceSnapshot | null = null;
  let streamedSurfaceId: string | null = null;
  let recallPayload: import('./store.js').NodeRecallPayload | null = null;

  let resStatus = 0;
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      signal: ctrl.signal,
      body: JSON.stringify({
        sessionId: state.sessionId,
        ...(artifactResponse ? { artifactResponse } : { message: text }),
        model: state.model,
        useSearch: state.useSearch,
        thinking: state.thinking,
        recall: state.recallMode,
        ...(useDeep ? { deep: true, scripts: state.scriptsMode, ...(state.sessionId && !optimisticLock ? { hermesGen: state.hermesGen } : {}) } : {}),
        ...(wantsBrowserPreview ? { browserPreview: true } : {}),
        ...(editing ? { parentId } : {}),
        ...(regenNodeId ? { regenFrom: regenNodeId } : {}),
        ...(files.length
          ? {
              files: files.map((f) => ({
                name: f.name,
                ...(f.fileId ? { fileId: f.fileId } : {}),
                ...(f.purpose ? { purpose: f.purpose } : {}),
                ...(f.isImage ? { isImage: true } : {}),
                ...(typeof f.image === 'string' && (useDeep || f.purpose !== 'user_data') ? { image: f.image } : {}),
                ...(useDeep && f.textContent ? { textContent: f.textContent } : {}),
              })),
            }
          : {}),
      }),
    });

    resStatus = res.status;
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const reqId = res.headers.get('x-request-id') || data.requestId || '';
      throw new Error(`${data.error || `HTTP ${res.status}`}${reqId ? `（编号 ${reqId}）` : ''}`);
    }
    if (!res.body) throw new Error('浏览器不支持流式读取');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let sep;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const rawEvent = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        for (const line of rawEvent.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let evt;
          try {
            evt = JSON.parse(payload);
          } catch {
            continue;
          }
          handleEvent(evt);
        }
      }
      updateAnchorSpacer();
    }

    /** @param {import('../lib/types.js').ServerEvent} evt */
    function handleEvent(evt: any) {
      switch (evt.type) {
        case 'session':
          if (!state.sessionId) {
            state.sessionId = evt.sessionId;
            LS.set('sessionId', evt.sessionId);
          }
          break;
        case 'user':
          // 服务端已经把这句提问写进消息树，前端补上 id 当作分支锚点
          if (evt.id) {
            localUser.id = evt.id;
            (localUser as { parentId?: string | null }).parentId = evt.parentId || null;
            if (userMsg) userMsg.dataset.id = evt.id;
            // 服务端已确认——此后若失败，重试必须复用这条提问而不是重发
            if (lastSendCtx) lastSendCtx.userNodeId = evt.id;
          }
          break;
        case 'reasoning':
          reasoning += evt.text;
          handle.setReasoning(reasoning);
          break;
        case 'content':
          // 仅深度模式保留工具后分段（hermes 无位置化 annotations）；快速模式保持正文零改写，确保码点偏移精确
          if (useDeep && roundBreak && content.trim().length > 0 && !/\n\s*\n$/.test(content)) {
            content = content.replace(/\s+$/, '') + '\n\n';
          }
          roundBreak = false;
          content += evt.text;
          els.hintText.textContent = '正在生成…';
          // 深度轮的围栏（表单/工作台）先不显示：流结束后由 end 事件带回去掉围栏的正文
          const fence = useDeep ? ARTIFACT_FENCE.exec(content) || SURFACE_FENCE.exec(content) : null;
          handle.setContent(fence ? content.slice(0, fence.index) : content);
          break;
        case 'tool_start': {
          if (useDeep) roundBreak = true;
          const label = evt.label || '联网';
          currentTool = handle.addTool({ tool: evt.tool, label });
          toolsSeen.push({ tool: evt.tool, label, status: 'running' });
          updateAnchorSpacer();
          break;
        }
        case 'tool_result': {
          if (currentTool) {
            fillToolResult(currentTool, evt);
            const last = toolsSeen[toolsSeen.length - 1];
            if (last) {
              last.status = evt.ok ? 'ok' : 'fail';
              if (evt.items && evt.items.length) last.items = evt.items.slice(0, 6);
              if (evt.page) last.page = evt.page;
              if (evt.error) last.error = evt.error;
              last.ms = evt.ms;
            }
            currentTool = null;
          }
          els.hintText.textContent = evt.ok ? '已获取资料，正在整理…' : '资料获取失败，继续回答…';
          break;
        }
        case 'annotations':
          if (evt.list?.length) {
            handle.setAnnotations(evt.list);
            citeList = evt.list;
          }
          break;
        case 'step_done':
          break;
        case 'recall': {
          const items = Array.isArray(evt.items) ? evt.items : [];
          const blocks = Array.isArray(evt.blocks) ? evt.blocks : undefined;
          if (items.length) {
            recallPayload = {
              userNodeId: evt.userNodeId || localUser.id || undefined,
              learnerModel: evt.learnerModel,
              items,
              ...(blocks ? { blocks } : {}),
            };
            handle.setRecall(recallPayload);
          }
          break;
        }
        case 'recall_rescue': {
          if (evt.item) {
            if (!recallPayload) {
              recallPayload = {
                userNodeId: evt.userNodeId || localUser.id || undefined,
                items: [evt.item],
              };
            } else if (!recallPayload.items.some((x) => x.blockId === evt.item.blockId)) {
              recallPayload = {
                ...recallPayload,
                userNodeId: recallPayload.userNodeId || evt.userNodeId || localUser.id || undefined,
                items: [...recallPayload.items, evt.item],
              };
            }
            handle.setRecall(recallPayload);
          }
          break;
        }
        case 'memory_compact_start':
          els.hintText.textContent = '上下文达到阈值，正在自动压缩较早记忆…';
          break;
        case 'memory_compact_end':
          if (evt.ok) {
            const saved = fmtTokens(evt.savedTokens || 0);
            toast(`已自动压缩较早记忆（省 ~${saved} tokens）`);
            syncMemoryBtn();
          } else {
            toast('自动记忆压缩已跳过，继续正常回答');
          }
          els.hintText.textContent = '正在生成…';
          break;
        case 'notice':
          toast(evt.text);
          break;
        case 'browser_preview':
          browserPreviewImage = evt.image;
          break;
        case 'surface_start':
        case 'surface_op':
        case 'surface_trace':
        case 'surface_end': {
          const res = handleStreamSurfaceEvent(handle.node, evt);
          if (res.finalizedSnapshot?.surfaceId) streamedSurfaceId = res.finalizedSnapshot.surfaceId;
          break;
        }
        case 'error':
          // 带上服务端编号：用户报「它报错了」时能直接对上日志里的那一行
          handle.fail(evt.requestId ? `${evt.message}（编号 ${evt.requestId}）` : evt.message);
          els.hintText.textContent = '生成中断';
          break;
        case 'done':
          usage = evt.usage;
          break;
        case 'title':
          els.chatTitle.textContent = evt.title;
          loadSessions(state.sessionQuery, { baseline: true });
          break;
        case 'end':
          if (evt.assistantId) {
            endAssistantId = evt.assistantId;
            if (recallPayload) state.recallByNode.set(evt.assistantId, recallPayload);
          }
          if (typeof evt.content === 'string') content = evt.content;
          if (evt.artifactHtml) artifactHtml = evt.artifactHtml;
          if (evt.surface) surfaceSnapshot = evt.surface;
          if (evt.usage) usage = evt.usage;
          if (evt.contextBudget) {
            state.contextBudget = evt.contextBudget;
            renderContextMeter(evt.contextBudget);
          }
          handle.setContent(content);
          break;
        default:
          break;
      }
    }
  } catch (err) {
    if (isAbortError(err)) {
      wasAborted = true;
      if (useDeep) {
        // 深度任务的停止=观众离席: 服务端继续执行,转轮询追踪
        handle.notice('已停止观看——任务继续在服务器执行，完成后自动更新');
        if (state.sessionId) hooks.trackDeepRun(state.sessionId);
      } else {
        handle.notice('已停止生成');
      }
    } else if (resStatus === 409 && !localUser.id && !regenNodeId && !artifactResponse) {
      // 会话被另一轮占着（另一台设备/另一个标签页正在提问）：
      // 服务端一个字都没落库，就别留一条「刷新就消失」的幽灵提问——
      // 把那句话原样还回输入框，用户等它答完按一下发送就接着说了。
      if (!els.input.value.trim()) {
        els.input.value = text;
        autosize();
        updateSendState();
      }
      state.messages = state.messages.filter((m) => m !== localUser);
      try { userMsg?.remove(); } catch { /* 已经不在树上了 */ }
      try { handle.node?.remove(); } catch { /* 同上 */ }
      toast(errorMessage(err, '这条会话正在处理上一条消息，稍后再发'), true);
    } else {
      // 深度任务服务端确认过后继续执行——连接断了≠任务死了：
      // 重试会在服务端制造重复任务，正确语义是转轮询追踪
      const deepSurvives = useDeep && localUser.id;
      if (deepSurvives) {
        handle.notice('连接中断——深度任务在服务器继续执行，完成后自动更新');
        if (state.sessionId) hooks.trackDeepRun(state.sessionId);
      }
      // 网络类错误且一个字都没收到：自动重试一次（移动网络/隧道抖动是常态）
      const retryable = !deepSurvives && (errorName(err) === 'TypeError' || /network|failed to fetch|load failed/i.test(errorMessage(err, '')));
      if (retryable && !artifactResponse && !wantsBrowserPreview && !content.trim() && ui.autoRetryCount < 1) {
        ui.autoRetryCount += 1;
        handle.notice('网络中断，正在自动重试…');
        // 必须走定时器：finally 先收尾旧流，再启动重试——直接 await 调用会被 finally 踩掉新流状态
        const retrySession = state.sessionId;
        setTimeout(() => {
          // 定时器触发时会话可能已经换了——旧会话的重试不能发到新会话里
          if (state.sessionId !== retrySession) return;
          retrySend();
        }, 1500);
      }
      if (artifactResponse && !localUser.id) toast(`表单回复未确认送达：${errorMessage(err)}`, true);
      // 乐观锁回滚：服务端从未确认这次发送（连提问节点都没落库），会话并没有变深
      if (optimisticLock && !localUser.id) {
        state.deepLocked = false;
        hooks.syncDeepUI();
        userMsg?.classList.remove('deep-linear');
        handle.node?.classList.remove('deep-linear');
      }
      if (!deepSurvives) handle.fail(errorMessage(err));
    }
  } finally {
    state.streaming = false;
    state.abortCtrl = null;
    handle.finish();
    updateSendState();
    applyAccurateCV();

    // 只有「这条流已经不是当前流」时才丢弃（切了会话/开了新会话会 +1 token）
    const staleSession = ownerToken !== state.streamToken;
    // 自己刚说完这一轮：以服务端当前状态为基线，别让它下一拍被报成「另一台设备更新了」
    if (!staleSession) hooks.sessionBaseline();

    if (!staleSession && content.trim()) {
      const id: string | null = endAssistantId || null;
      state.messages.push({
        id,
        parentId: localUser.id || null,
        role: 'assistant',
        content,
        reasoning: reasoning || undefined,
        tools: toolsSeen.length ? toolsSeen : undefined,
        model: state.model,
        annotations: citeList || undefined,
        artifactHtml,
      });
      if (id) handle.node.dataset.id = id;
      if (artifactHtml && id) showArtifactForm(handle.node, id, artifactHtml);
      if (surfaceSnapshot && id) {
        // 流式增量构建时视图已经原地挂好并固化；避免重复挂载第二份 DOM
        if (streamedSurfaceId !== surfaceSnapshot.surfaceId || !state.surfaceViews.has(surfaceSnapshot.surfaceId)) {
          applySnapshot(surfaceSnapshot);
          const snapshot = state.surfaces.get(surfaceSnapshot.surfaceId);
          if (snapshot) mountSurface(handle.node, snapshot);
        }
      }
    }
    if (usage) {
      const txt = formatMsgUsageText(usage);
      els.usageText.textContent = txt ? `本轮 ${txt}` : '';
    }
    els.hintText.textContent = '内容由 AI 生成，请注意核实';

    // 本地同步一条，避免刷新后丢失标题
    if (state.sessionId && content.trim()) {
      state.sessions = state.sessions.map((s) =>
        s.id === state.sessionId
          ? { ...s, updatedAt: Date.now(), title: s.title === '新对话' ? text.slice(0, 24) : s.title }
          : s
      );
      if (!state.sessions.some((s) => s.id === state.sessionId)) {
        state.sessions.unshift({
          id: state.sessionId,
          title: text.slice(0, 24),
          model: state.model,
          updatedAt: Date.now(),
        });
      }
      renderSessionList();
      els.chatTitle.textContent = state.sessions.find((s) => s.id === state.sessionId)?.title || '';
    }
    // 分支角标只有服务端知道完整信息：拉一次真实状态重画（长会话会有点开销，
    // 但只在回答结束后发生，且不打断阅读位置）。
    // ① 中止时服务端还在收尾（写节点、setLeaf），要等一会儿再拉，
    //    否则会拉到「有提问、没 leafId」的中间态，把界面刷成空对话；
    // ② 拉回来的消息数比本地少也不重画，宁可留着本地的完整内容。
    if (!staleSession && content.trim() && state.sessionId) {
      if (wantsBrowserPreview && browserPreviewImage !== undefined && endAssistantId) {
        // Keep one preview in this tab, not in chat history.
        state.browserPreview = { assistantId: endAssistantId, image: browserPreviewImage };
        showBrowserPreview(handle.node, browserPreviewImage);
      }
      if (wasAborted) await new Promise((r) => setTimeout(r, 700));
      const y = els.scroll.scrollTop;
      const before = state.messages.length;
      await refreshSession({ minCount: before });
      updateAnchorSpacer();
      els.scroll.scrollTop = y;
      if (useDeep && !wasAborted) {
        const title = state.sessions.find((s) => s.id === state.sessionId)?.title || els.chatTitle?.textContent || '';
        notifyDeepComplete({ title, body: content, sessionId: state.sessionId, fromPoll: false });
      }
    } else if (!staleSession && artifactResponse && !localUser.id) {
      await refreshSession();
    }
    if (!matchMedia('(pointer: coarse)').matches) els.input.focus();
  }
}

/** 重新拉当前会话，保持滚动位置 */
export async function refreshSession({ minCount = 0 } = {}) {
  const sessionId = state.sessionId;
  const owner = state.streamToken;
  if (!sessionId) return;
  try {
    const { session, surfaces, pendingBriefs, contextBudget, sessionUsage, memoryCheckpoint } = await api(`/api/sessions/${sessionId}`);
    if (state.sessionId !== sessionId || state.streamToken !== owner) return;
    const msgs = session.messages || [];
    // 服务端还没写完时拉到的可能比本地少，这种情况直接放弃这次重画
    if (msgs.length < minCount) return;
    state.messages = msgs;
    state.branches = session.branches || {};
    state.memoryCheckpoint = memoryCheckpoint || null;
    syncMemoryBtn();
    if (contextBudget) {
      state.contextBudget = contextBudget;
      renderContextMeter(contextBudget);
    }
    if (sessionUsage) state.sessionUsage = sessionUsage;
    syncSessionSurfaces(surfaces);
    syncPendingBriefs(pendingBriefs);
    renderMessages();
    // 这一份已经是我们自己拉到的真相：重设基线，别把自己的改动报成「另一台设备」
    hooks.sessionBaseline();
  } catch {
    /* 静默：拉不到就维持现状 */
  }
}

export function stopStreaming() {
  state.abortCtrl?.abort();
}

/* ============ 8. 设置 ============ */
