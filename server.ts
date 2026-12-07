import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { getConfig, paths } from './lib/config.js';
import { getSession, flush } from './lib/sessions.js';
import { surfaces, recoverOrphanDeepRuns } from './lib/workbench.js';
import { initSearchIndex } from './lib/search-index.js';
import { handleRequest } from './lib/http-routes.js';
import type { Req } from './lib/http-util.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

/* ---------------- 访问令牌 ----------------
   优先 AUTH_TOKEN 环境变量；否则首次启动自动生成并持久化到 data/auth-token。
   所有 /api/* 必须带 Authorization: Bearer <token>——静态文件不拦（只是客户端代码）。
   附带收益：simple-request CSRF 一起死掉（自定义头必然触发 preflight，攻击者没有 token）。 */

function loadOrCreateToken() {
  const file = path.join(paths.DATA_DIR, 'auth-token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t) return t;
  } catch {}
  const t = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(paths.DATA_DIR, { recursive: true });
  fs.writeFileSync(file, t, { mode: 0o600 });
  console.log('[auth] 已生成访问令牌 →', file);
  return t;
}
const AUTH_TOKEN = process.env.AUTH_TOKEN || loadOrCreateToken();

/* ---------------- 工作台存储 ----------------
   独立于 data/sessions.json：快照体积大，而且有自己的版本号与动作状态机。
   启动时把上次没跑完的动作标记为「待核实」——结果未知，绝不自动重跑。 */
const recoveredActions = await surfaces.init();
if (recoveredActions.length) {
  console.log(`[surfaces] ${recoveredActions.length} 个动作在服务重启后标记为「待核实」（不会自动重跑）`);
}
// 会话没了（数据被清掉一部分）的工作台没有宿主：归档，别让动作打到一个空会话上
for (const orphan of surfaces.all()) {
  if (orphan.status === 'active' && !getSession(orphan.sessionId)) {
    await surfaces.archive(orphan.id, 'session-missing');
  }
}
// 深度对话重启恢复：把上次进程中断前仍在跑的 Hermes 线程挂到后台只读轮询补回
const recoveringDeep = recoverOrphanDeepRuns();
if (recoveringDeep) {
  console.log(`[deep-recover] 检测到 ${recoveringDeep} 个重启前中断的深度任务，正在后台从 Hermes 补回`);
}
// 搜索索引初始化：挂接写穿透钩子并增量补建历史 FTS5 索引（毫秒级，零阻塞）
initSearchIndex();

const server = http.createServer((req, res) => {
  handleRequest(req as Req, res, { authToken: AUTH_TOKEN });
});

/* 退出前把防抖中的会话写盘，避免最后 200ms 的改动丢失 */
let shuttingDown = false;
function shutdown(sig: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    flush();
  } catch {
    /* 尽力而为 */
  }
  console.log(`\n[server] 收到 ${sig}，会话已落盘，退出`);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(PORT, HOST, () => {
  const cfg = getConfig();
  console.log(`\n  🐋 DeepSeek 聊天机器人已启动`);
  const addr = server.address();
  console.log(`  ➜  http://localhost:${addr && typeof addr === 'object' ? addr.port : '?'}`);
  console.log(`  ➜  API Key: ${cfg.apiKey ? '已配置' : '未配置（打开页面后点右上角「设置」填写）'}`);
  console.log(`  ➜  联网搜索: ${cfg.webSearch ? '开启' : '关闭'}\n`);
});
