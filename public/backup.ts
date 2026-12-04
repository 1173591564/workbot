/**
 * 数据备份：导出 / 导入。
 *
 * 服务端早就有一对接口（`GET /api/export`、`POST /api/import`），但只能在命令行
 * 用 curl 打——手机上根本没有这个可能。于是「换手机」「重装」「迁到自己的服务器」
 * 这几件事对普通用户等于数据不可搬。这里补上界面这一层。
 *
 * 两条路的分岔点在「文件能不能落地」：
 *   - 浏览器：Blob + <a download>，直接进「下载」目录，用户看得见摸得着；
 *   - 安卓壳：WebView 不实现 DownloadListener 时 blob: 下载是**静默失败**的
 *     （点了没反应，用户以为备份好了）。所以壳内退回剪贴板，并明确告诉他
 *     东西去哪了——不猜、不假装成功。
 *     原生侧后续加 `saveText(name, text)` 时这里会自动优先走它（见 native.ts 的桥声明）。
 */
import { api, toast } from './http.js';
import { els, state } from './store.js';
import { copyText, inShell } from './native.js';
import { loadSessions, openSession, renderMessages, renderWelcome } from './chat-ui.js';

/** 备份文件名带时间戳：连点两次不会互相覆盖 */
export function backupName(now = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `workbot-backup-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`
    + `-${p(now.getHours())}${p(now.getMinutes())}.json`;
}

const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** 导出：拉全量 → 浏览器下载 / 壳内复制到剪贴板 */
export async function exportBackup(): Promise<'download' | 'clipboard'> {
  const data = await api('/api/export');
  const json = JSON.stringify(data, null, 2);
  const name = backupName();
  const sessions = Array.isArray(data.sessions) ? data.sessions.length : 0;
  const surfaces = Array.isArray(data.surfaces) ? data.surfaces.length : 0;

  if (inShell()) {
    // WebView 里的 blob 下载不会报错也不会落地，只能走剪贴板
    await copyText(json);
    toast(`备份已复制到剪贴板（${sessions} 个对话 / ${surfaces} 个工作台，${kb(json.length)}）\n`
      + '粘贴到备忘录或文件传输助手里即可保存');
    return 'clipboard';
  }

  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  // 立刻 revoke 会让部分浏览器拿到空文件，给一拍再回收
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  toast(`已导出 ${sessions} 个对话 / ${surfaces} 个工作台（${kb(json.length)}）`);
  return 'download';
}

/**
 * 导入：校验形状 → POST → 把界面切到「导入后的事实」。
 * 服务端按 id 去重（已存在的会话跳过），所以同一个文件重复导入是安全的。
 */
export async function importBackup(file: File): Promise<{ imported: number; skipped: number; surfaces: unknown }> {
  const text = await file.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('这个文件不是有效的 JSON，确认选的是导出的备份文件');
  }
  if (!body || !Array.isArray(body.sessions)) {
    throw new Error('备份文件里没有 sessions 字段，不像是本产品的导出文件');
  }

  const result = await api('/api/import', { method: 'POST', body: JSON.stringify(body) });

  // 导入可能带回来当前打开的这条会话（也可能它本来就在），一律按库里的重拉，
  // 别让界面继续展示导入前的那份内存副本
  await loadSessions('');
  if (state.sessionId && state.sessions.some((s: any) => s.id === state.sessionId)) {
    await openSession(state.sessionId);
  } else {
    state.sessionId = null;
    state.messages = [];
    renderMessages();
    renderWelcome();
  }
  return result;
}

/** 设置面板里的两个按钮 + 隐藏的文件选择器 */
export function bindBackup() {
  const exportBtn = els.btnExport;
  const importBtn = els.btnImport;
  const picker = els.importFile;

  exportBtn?.addEventListener('click', async () => {
    if (exportBtn.disabled) return;
    exportBtn.disabled = true;
    const label = exportBtn.textContent;
    exportBtn.textContent = '导出中…';
    try {
      await exportBackup();
    } catch (err: any) {
      toast(`导出失败：${err.message}`, true);
    } finally {
      exportBtn.disabled = false;
      if (label) exportBtn.textContent = label;
    }
  });

  importBtn?.addEventListener('click', () => {
    if (!picker) {
      toast('这个浏览器不支持选择文件', true);
      return;
    }
    picker.value = '';       // 同一个文件连选两次也要能触发 change
    picker.click();
  });

  picker?.addEventListener('change', async () => {
    const file = picker.files?.[0];
    if (!file) return;
    importBtn && (importBtn.disabled = true);
    toast('正在导入…');
    try {
      const r = await importBackup(file);
      const orphan = Number((r as any).orphanedSurfaces || 0);
      toast(`导入完成：新增 ${r.imported} 个对话，跳过 ${r.skipped} 个已存在`
        + (orphan ? `；${orphan} 个工作台因原会话不在被丢弃` : ''));
    } catch (err: any) {
      toast(`导入失败：${err.message}`, true);
    } finally {
      if (importBtn) importBtn.disabled = false;
      picker.value = '';
    }
  });
}
