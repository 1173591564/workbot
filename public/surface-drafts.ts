/**
 * 工作台草稿 —— 只存在浏览器本地（localStorage），按 surfaceId + 字段路径存。
 *
 * 为什么单独一个模块：renderMessages() 每次都清空消息区 DOM，草稿不能挂在 DOM 上；
 * 服务端也不存草稿（草稿是「没提交」的改动）。所以草稿放模块级缓存 + localStorage，
 * 每次重画都从草稿库重新灌进输入框，切分支/刷新/重连都不丢。
 *
 * 合并规则在 surface-contract.js 的 mergeDrafts()：服务端没碰过的字段保留草稿，
 * 改成相同值的草稿作废，改成不同值的草稿标成冲突——绝不静默覆盖。
 */
import { deepEqual, getPath, inputPaths, mergeDrafts, resolveDraft, setPath, type SurfaceDraft, type SurfaceLike } from './surface-contract.js';
import { registerFlush } from './native.js';

const PREFIX = 'ds.surface.';
const INDEX_KEY = 'ds.surface.index';
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;   // 一个月没碰过的草稿自动清掉

type Drafts = Record<string, SurfaceDraft>;
/** 客户端看到的快照：协议层形状 + 客户端自己那份 surfaceId */
interface SnapshotLike extends SurfaceLike { surfaceId: string }
const cache = new Map<string, Drafts>();   // surfaceId → { [path]: { value, baseRev, conflict? } }
let storageFull = false;

function read(surfaceId: string): Drafts {
  if (cache.has(surfaceId)) return cache.get(surfaceId);
  const drafts: Drafts = {};
  try {
    const raw = localStorage.getItem(PREFIX + surfaceId);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      // 跨版本/损坏数据边界：条目必须是 { value, baseRev? } 形状，否则丢弃——
      // 坏条目若进内存会顺着 effectiveData/draftList 流进动作参数
      for (const [path, d] of Object.entries(parsed as Record<string, any>)) {
        if (d && typeof d === 'object' && !Array.isArray(d) && 'value' in d) {
          drafts[path] = {
            value: d.value,
            baseRev: Number.isInteger(d.baseRev) ? d.baseRev : 0,
            ...(d.conflict ? { conflict: d.conflict } : {}),
          };
        }
      }
    }
  } catch {
    /* 读不到就当没有 */
  }
  cache.set(surfaceId, drafts);
  return drafts;
}

function write(surfaceId: string, drafts: Drafts) {
  cache.set(surfaceId, drafts);
  touch(surfaceId);
  try {
    localStorage.setItem(PREFIX + surfaceId, JSON.stringify(drafts));
    return true;
  } catch {
    storageFull = true;   // 配额满了：本次会话内还在内存里，刷新会丢
    return false;
  }
}

/**
 * 落盘钩子：壳在 onPause 时调 __flushStorage —— 那里会跑到这里。
 * 草稿写盘目前是即时的，但配额满（storageFull）时内存副本才是最新的那一份，
 * 退后台前再写一遍能救回「上一条写失败」的草稿；同时以后改成防抖写也不用再动壳。
 */
function flushAllDrafts() {
  for (const [surfaceId, drafts] of cache) {
    try {
      localStorage.setItem(PREFIX + surfaceId, JSON.stringify(drafts));
    } catch {
      storageFull = true;
    }
  }
}
registerFlush(flushAllDrafts);

function readIndex() {
  try {
    const parsed = JSON.parse(localStorage.getItem(INDEX_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function touch(surfaceId: string) {
  try {
    const index = readIndex();
    index[surfaceId] = Date.now();
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    /* 索引丢了只是清理不及时 */
  }
}

/** 启动时清一次：太久没碰过的工作台草稿 */
export function sweepDrafts() {
  const index = readIndex();
  const now = Date.now();
  let changed = false;
  for (const [surfaceId, at] of Object.entries(index)) {
    if (typeof at !== 'number' || now - at <= MAX_AGE) continue;
    delete index[surfaceId];
    cache.delete(surfaceId);
    try {
      localStorage.removeItem(PREFIX + surfaceId);
    } catch {
      /* ignore */
    }
    changed = true;
  }
  if (changed) {
    try {
      localStorage.setItem(INDEX_KEY, JSON.stringify(index));
    } catch {
      /* ignore */
    }
  }
}

export const draftStorageFull = () => storageFull;

export function getDrafts(surfaceId: string): Drafts {
  return read(surfaceId);
}

export function clearDrafts(surfaceId: string) {
  cache.delete(surfaceId);
  try {
    localStorage.removeItem(PREFIX + surfaceId);
    const index = readIndex();
    delete index[surfaceId];
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    /* ignore */
  }
}

/** 草稿叠在快照上的「有效数据」：展示组件和动作参数都按它算 */
export function effectiveData(snapshot: SnapshotLike, drafts: Drafts = read(snapshot.surfaceId)) {
  const data = JSON.parse(JSON.stringify(snapshot.data));
  for (const [path, draft] of Object.entries(drafts) as [string, { value: any }][]) setPath(data, path, draft.value);
  return data;
}

/**
 * 用户改了一个字段。值回到服务端的样子就撤掉草稿；否则保留原 baseRev
 * （冲突中的草稿仍是冲突——必须先让用户选边，不能靠继续打字蒙混过去）。
 */
export function setDraft(surfaceId: string, snapshot: SnapshotLike, path: string, value: unknown) {
  const drafts = { ...read(surfaceId) };
  const prev = drafts[path];
  if (deepEqual(value, getPath(snapshot.data, path))) {
    if (!prev) return drafts;
    delete drafts[path];
  } else if (prev) {
    drafts[path] = { ...prev, value };
  } else {
    drafts[path] = { value, baseRev: snapshot.fieldRev?.[path] || 0 };
  }
  write(surfaceId, drafts);
  return drafts;
}

/** 新快照到来：三方合并 + 丢掉组件已经不存在的字段。返回 { drafts, conflicts } */
export function mergeSnapshot(surfaceId: string, snapshot: SnapshotLike) {
  const { drafts, conflicts } = mergeDrafts(read(surfaceId), snapshot);
  const bound = inputPaths(snapshot.components);
  for (const path of Object.keys(drafts)) {
    if (!bound.has(path)) delete drafts[path];   // 组件被补丁删了，草稿没地方显示
  }
  write(surfaceId, drafts);
  return { drafts, conflicts };
}

/** 用户给冲突选边：'server' 用服务端的（丢草稿），'mine' 保留草稿并把 baseRev 推到最新 */
export function resolveConflict(surfaceId: string, snapshot: SnapshotLike, path: string, choice: 'server' | 'mine') {
  const drafts = resolveDraft(read(surfaceId), snapshot, path, choice);
  write(surfaceId, drafts);
  return drafts;
}

/** 动作请求里要带的草稿列表 */
export function draftList(drafts: Drafts) {
  return (Object.entries(drafts) as [string, { value: any; baseRev: number }][]).map(([path, d]) => ({ path, value: d.value, baseRev: d.baseRev }));
}
