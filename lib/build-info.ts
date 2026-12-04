/**
 * 版本标识：让「前端 / 安卓壳 / 服务端」三方能在同一句话里说清楚各自是哪一版。
 *
 * 之前的问题是三边互不认识：用户说「点不动」，我问不出他装的是哪个壳、连的是哪次部署；
 * 部署完也没法确认线上真的换成了新文件（前端靠 `?v=<mtime>` 破缓存，mtime 一变 URL 就变，
 * 但服务端自己没有版本号，curl 一眼看不出新旧）。
 *
 * 三个来源都只在第一次取值，且**全部可失败**：读不到 package.json、不是 git 仓库、
 * 部署时被裁剪成没有 .git 的目录——都不应该让服务起不来。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { paths } from './config.js';

let cached: { version: string | null; commit: string | null; builtAt: string | null } | null = null;

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(paths.ROOT, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : null;
  } catch {
    // 读不到就报 null：宁可在页面上显示「未知版本」，也不要显示一个像模像样的假 0.0.0
    return null;
  }
}

function readCommit() {
  // 1) 构建期注入（Docker/CI 里打进去，部署目录没有 .git 也能报版本）
  const fromEnv = process.env.GIT_COMMIT || process.env.SOURCE_COMMIT || '';
  if (fromEnv) return fromEnv.slice(0, 12);
  // 2) 现场问 git（开发机）
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: paths.ROOT,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * 部署时间：.js 产物的最新 mtime。
 * 不用「进程启动时间」——重启一次就变，改没改代码反而看不出来；
 * mtime 才是「这份代码是什么时候构建出来的」。
 */
function readBuiltAt() {
  let newest = 0;
  const scan = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'data' || entry.name.startsWith('.')) continue;
        scan(full);
      } else if (entry.name.endsWith('.js')) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs > newest) newest = st.mtimeMs;
        } catch {
          /* 单个文件读不到不影响整体 */
        }
      }
    }
  };
  scan(paths.ROOT);
  return newest ? new Date(newest).toISOString() : null;
}

export function buildInfo() {
  if (!cached) cached = { version: readVersion(), commit: readCommit(), builtAt: readBuiltAt() };
  return cached;
}
