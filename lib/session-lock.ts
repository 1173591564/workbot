/**
 * 会话级「一轮对话」互斥（快速通道的并发保护）。
 *
 * 问题：同一个会话同时收到两次发送时，服务端会各自按「当前 leafId」挂新节点，
 * 结果是一条 `user → user` 链——`siblingsOf` 的角色检查认不出来（它只看兄弟节点的
 * 角色是否一致，而两条提问本身就是同角色），后续的分支导航与上下文顺序就都是错的。
 * 深度通道原本有 `deepRuns` 拦着（任务在服务端跑、请求结束还在跑），
 * 快速通道没有任何保护：一个标签页双击、两台设备同时按发送都能撞上。
 *
 * 做法：进程内、按会话一把锁，覆盖「一次请求从开始到响应结束」这段时间。
 * 锁的释放挂在 `res` 的 close 上（正常结束、客户端断开、中途抛错都会触发），
 * 再加一层超时兜底——宁可让极端情况下的会话锁自己过期，也不能永久锁死。
 *
 * 明确不做：乐观并发（客户端带期望 leafId，服务端比对）。它更精确，但要求
 * 所有调用方（含安卓壳 / 旧页面）都改，而当前问题的实际触发面是「同时发两次」，
 * 一把锁就够；等以后真要做协同编辑再上版本号。
 */

export type TurnKind = 'fast' | 'deep';

type Hold = { token: number; kind: TurnKind; startedAt: number };

const holds = new Map<string, Hold>();
let seq = 0;

/** 一个请求的正常上限就在分钟级（含工具链）；超过这个时间的锁视为泄漏 */
const STALE_MS = 15 * 60_000;

function sweep(now = Date.now()) {
  for (const [id, hold] of holds) {
    if (now - hold.startedAt > STALE_MS) holds.delete(id);
  }
}

export type LockResult =
  | { ok: true; token: number; release: () => void }
  | { ok: false; since: number; kind: TurnKind };

/** 尝试占住这个会话；已被占则返回持有者信息（用于给用户一句人话） */
export function acquireTurnLock(sessionId: string, kind: TurnKind): LockResult {
  sweep();
  const existing = holds.get(String(sessionId));
  if (existing) return { ok: false, since: existing.startedAt, kind: existing.kind };
  const hold: Hold = { token: (seq += 1), kind, startedAt: Date.now() };
  holds.set(String(sessionId), hold);
  return {
    ok: true,
    token: hold.token,
    // 幂等：正常结束、断开、异常三条路径都可能调它，只有持有者能释放
    release: () => {
      const current = holds.get(String(sessionId));
      if (current && current.token === hold.token) holds.delete(String(sessionId));
    },
  };
}

export function isSessionBusy(sessionId: string) {
  sweep();
  return holds.has(String(sessionId));
}

/** 测试用：清空全部锁 */
export function resetTurnLocks() {
  holds.clear();
}
