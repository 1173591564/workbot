#!/usr/bin/env node
/**
 * 部署自检：一次性回答「这台机器上现在到底能不能跑、缺什么」。
 *
 * 起因：出问题时的第一反应是「重启一下试试」，但真正的原因往往是环境——
 * 令牌没配、端口被上一次没退干净的进程占着、data 目录只读、Node 版本不支持
 * `node:sqlite`（于是悄悄退回了 JSON 落盘）……这些都能在启动前静态查出来。
 *
 * 用法：
 *   node scripts/selfcheck.mjs                 # 查当前仓库
 *   node scripts/selfcheck.mjs --root /srv/bot # 查另一个部署目录（不导入它的代码）
 *   node scripts/selfcheck.mjs --json          # 机器可读（CI 用）
 *   node scripts/selfcheck.mjs --port 3100     # 换一个端口查
 *
 * 只读：不写数据、不改配置、不调用上游 API（省钱也不暴露 key）。
 * 唯一会「碰」网络的是对本机端口做一次 bind 试探和对已在跑的实例做健康检查。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);

const ROOT = path.resolve(flag('root', path.join(import.meta.dirname, '..')));
const JSON_OUT = has('json');
const TIMEOUT = Number(flag('timeout', '2500'));

/** 结果收集：block = 跑不起来；warn = 能跑但有坑；ok = 正常 */
const results = [];
const add = (level, title, detail = '', hint = '') => results.push({ level, title, detail, hint });

/** .env 解析：与 lib/config.ts 同语义（已存在的 process.env 优先，引号剥掉） */
function readEnvFile(root) {
  const file = path.join(root, '.env');
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const fileEnv = readEnvFile(ROOT);
const env = (key) => (process.env[key] ?? fileEnv[key] ?? '');

try {
  if (!fs.existsSync(ROOT)) throw new Error(`部署目录不存在：${ROOT}`);

  /* ---------- 1. 运行时 ---------- */
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    add('block', `Node 版本太低（${process.versions.node}）`, '', '需要 Node 20 以上：老版本的 fetch/SSE 行为不一样，跑起来会莫名断流');
  } else {
    add('ok', `Node ${process.versions.node}`);
  }

  let sqlite = false;
  try {
    await import('node:sqlite');
    sqlite = true;
  } catch {
    sqlite = false;
  }
  if (sqlite) {
    add('ok', 'node:sqlite 可用', '会话落 SQLite');
  } else if (major >= 22) {
    add('warn', 'node:sqlite 不可用', '会退回 JSON 落盘', '用 Node 22+ 的官方构建；某些发行版编译时没带 sqlite');
  } else {
    add('warn', 'node:sqlite 不可用（Node 20 正常）', '会退回 JSON 落盘：数据量大了写盘会变慢', '要 SQLite 就升到 Node 22+');
  }

  /* ---------- 2. 关键配置 ---------- */
  const authToken = env('AUTH_TOKEN');
  const tokenFile = path.join(ROOT, 'data', 'auth-token');
  if (authToken) {
    if (authToken.length < 16) {
      add('warn', 'AUTH_TOKEN 偏短', `只有 ${authToken.length} 个字符`, '换一个 24 位以上的随机串：`node -e "console.log(require(\'crypto\').randomBytes(24).toString(\'base64url\'))"`');
    } else {
      add('ok', 'AUTH_TOKEN 已配置');
    }
  } else if (fs.existsSync(tokenFile)) {
    add('ok', '访问令牌已持久化', tokenFile);
  } else {
    add('warn', '还没有访问令牌', '首次启动会自动生成并写到 data/auth-token', '想自己定就设 AUTH_TOKEN，方便多端共用');
  }

  // API key：环境变量优先，其次 data/config.json 里 UI 填过的
  let configJson = null;
  try {
    configJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config.json'), 'utf8'));
  } catch {
    configJson = null;
  }
  const apiKey = env('DEEPSEEK_API_KEY') || configJson?.apiKey || '';
  if (apiKey) {
    add('ok', `DeepSeek key 已配置（${env('DEEPSEEK_API_KEY') ? '环境变量' : 'data/config.json'}）`);
  } else {
    add('block', '没有 DeepSeek API key', '', '设 DEEPSEEK_API_KEY，或启动后在设置里填');
  }
  const baseUrl = env('DEEPSEEK_BASE_URL') || configJson?.baseUrl || 'https://api.deepseek.com';
  try {
    const u = new URL(baseUrl);
    add('ok', `上游地址 ${u.origin}`);
  } catch {
    add('block', 'DEEPSEEK_BASE_URL 不是合法 URL', baseUrl);
  }

  /* ---------- 3. 深度通道配套（没配就是没有深度模式，不算失败） ---------- */
  const hermesKey = env('HERMES_API_KEY');
  const hermesUrl = env('HERMES_URL');
  if (hermesKey && !hermesUrl) {
    add('block', '配了 HERMES_API_KEY 却没有 HERMES_URL', '', '两个要一起配，否则深度任务一开就报 500');
  } else if (!hermesKey) {
    add('warn', '没有深度通道（HERMES_API_KEY 为空）', '深度任务/工作台动作会直接拒绝', '只用聊天可以先不管');
  } else {
    try {
      add('ok', `深度通道 ${new URL(hermesUrl).origin}`);
    } catch {
      add('block', 'HERMES_URL 不是合法 URL', hermesUrl);
    }
  }

  /* ---------- 4. data 目录 ---------- */
  const dataDir = path.join(ROOT, 'data');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const probe = path.join(dataDir, `.selfcheck-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    add('ok', 'data 目录可写', dataDir);
  } catch (err) {
    add('block', 'data 目录不可写', `${dataDir}：${err.code || err.message}`, '容器里常见：挂载卷属主不是当前用户');
  }
  try {
    const size = (file) => {
      try { return fs.statSync(path.join(dataDir, file)).size; } catch { return 0; }
    };
    const sessions = size('sessions.json') + size('sessions.sqlite');
    if (sessions > 0) add('ok', `会话数据 ${(sessions / 1024 / 1024).toFixed(1)} MB`);
  } catch { /* 无所谓 */ }

  /* ---------- 5. 端口 ---------- */
  const port = Number(flag('port', env('PORT') || '3000'));
  const host = flag('host', env('HOST') || '0.0.0.0');
  const tryBind = (h) => new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (err) => resolve(err.code || 'ERROR'));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, h);
  });
  let bindable = await tryBind(host);
  // Windows 允许 0.0.0.0 与 127.0.0.1 同时绑定同一端口；若 0.0.0.0 没冲突，再查 127.0.0.1
  if (bindable === true && host === '0.0.0.0') {
    const loopback = await tryBind('127.0.0.1');
    if (loopback !== true) bindable = loopback;
  }

  // 令牌要早点算出来：/api/health 本身也要鉴权（全局拦截），不带令牌只会拿到 401，
  // 于是「有个能用的实例在跑」会被误报成「端口被别的程序占着」——自己坑自己一次。
  const token = authToken || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '');
  const probeHttp = async (pathname) => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        signal: ctrl.signal,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      clearTimeout(timer);
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    } catch (err) {
      return { status: 0, error: err.name === 'AbortError' ? '超时' : err.code || err.message };
    }
  };

  if (bindable === true) {
    add('ok', `端口 ${port} 可用`, `${host}:${port}`);
    const probe = await probeHttp('/api/health');
    if (probe.status === 200) {
      add('warn', '端口空着，但已经有一个实例在应答', `版本 ${probe.data.version || '未知'}`, '可能绑在别的地址上（如 127.0.0.1），确认一下别起了两份');
    }
  } else if (bindable === 'EADDRINUSE') {
    const probe = await probeHttp('/api/health');
    if (probe.status === 200) {
      add('ok', `已在运行（端口 ${port}）`, `版本 ${probe.data.version || '未知'}${probe.data.node ? `，Node ${probe.data.node}` : ''}`);
      if (!probe.data.hasKey) add('warn', '运行中的实例没有 API key', '能打开界面但问不了话', '启动后到设置里填，或配 DEEPSEEK_API_KEY 再重启');
      const sessions = await probeHttp('/api/sessions');
      if (sessions.status === 200) add('ok', '鉴权通过', '同一个令牌能读会话列表');
      else add('block', `鉴权失败（HTTP ${sessions.status || sessions.error}）`, '令牌对不上', 'AUTH_TOKEN 换过？旧标签页/安卓壳要重新填令牌');
    } else if (probe.status === 401) {
      add('block', '端口上有个实例，但这个令牌进不去', 'HTTP 401', 'AUTH_TOKEN 与本机配置不一致：确认 .env / data/auth-token 里的值');
    } else if (probe.status === 0) {
      add('block', `端口 ${port} 被别的程序占着`, probe.error, `换个端口：PORT=3100 npm start；或找出占用者：lsof -i :${port}`);
    } else {
      add('warn', `端口 ${port} 上有个服务在应答，但不像是本程序`, `HTTP ${probe.status}`, `确认一下是不是起的别的版本；不是就换端口或先停掉它`);
    }
  } else {
    add('block', `端口 ${port} 绑不上（${bindable}）`, `${host}:${port}`, '换 HOST（比如 0.0.0.0）或换端口');
  }

  /* ---------- 6. 给多端用的时候要的地址 ---------- */
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal)
    .map((n) => n.address);
  if (lan.length) {
    add('ok', '局域网地址', lan.map((ip) => `http://${ip}:${port}`).join('  '), '手机和电脑同网段时用这个；跨网就上隧道');
  } else {
    add('warn', '没有局域网地址', '只有回环地址', '手机要连就得用隧道（cloudflared / tailscale）');
  }
} catch (err) {
  add('block', '自检本身失败了', err.message);
}

/* ---------- 输出 ---------- */
const blocks = results.filter((r) => r.level === 'block');
const warns = results.filter((r) => r.level === 'warn');

if (JSON_OUT) {
  console.log(JSON.stringify({ root: ROOT, ok: blocks.length === 0, blocks, warns, all: results }, null, 2));
} else {
  const mark = { ok: '✓', warn: '!', block: '✗' };
  console.log(`\n部署自检 · ${ROOT}\n`);
  for (const r of results) {
    console.log(`  ${mark[r.level]} ${r.title}${r.detail ? `\n     ${r.detail}` : ''}${r.hint ? `\n     → ${r.hint}` : ''}`);
  }
  console.log(
    blocks.length
      ? `\n✗ ${blocks.length} 个问题会让它跑不起来${warns.length ? `，另有 ${warns.length} 条提醒` : ''}\n`
      : `\n✓ 自检通过${warns.length ? `（${warns.length} 条提醒，不影响启动）` : ''}\n`,
  );
}
process.exit(blocks.length ? 1 : 0);
