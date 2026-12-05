/**
 * 单进程 ORM：会话/节点/工作台/动作都是表，不再把整个世界写成一份 JSON。
 *
 * 引擎：
 *   - Node 22+ 有 node:sqlite → data/workbot.db
 *   - 否则同构文件引擎 → data/workbot.db.json（仍然是「多表多行」，不是旧树文件）
 *
 * 领域对象仍在内存里改；会话树按行写穿透，回退/归档/删除走 inTx。
 * HTTP 层不用知道底下是 SQLite 还是表文件。
 */
import { createRequire } from 'node:module';
import { paths } from '../config.js';
import type { Db } from './db.js';
import { openFileEngine } from './file-engine.js';
import { openSqliteEngine } from './sqlite-engine.js';
import { runMigrations } from './migrations.js';
import { migrateLegacyJson, putSession, putSurface, loadSessionsFromDb, loadSurfacesFromDb } from './migrate.js';

const require = createRequire(import.meta.url);

function trySqlite() {
  // 测试钩：ORM_ENGINE=file 强制文件引擎——兜底路径的端到端测试全靠它，
  // 生产永远不设这个变量（有 sqlite 用 sqlite，没有自动落文件引擎）
  if (process.env.ORM_ENGINE === 'file') return null;
  try {
    return require('node:sqlite');
  } catch {
    return null;
  }
}

let engine: Db | null = null;

export function getDb(): Db {
  if (engine) return engine;
  const sqlite = trySqlite();
  engine = sqlite
    ? openSqliteEngine(paths.DATA_DIR, sqlite)
    : openFileEngine(paths.DATA_DIR);
  const opened = engine;
  runMigrations(opened);
  migrateLegacyJson(paths.DATA_DIR, opened);
  return opened;
}

export function dbKind(): string {
  return getDb().kind;
}

/** 跨会话树 / 工作台的同一事务。fn 必须同步。 */
export function inTx<T>(fn: () => T): T {
  return getDb().transaction(fn);
}

export { putSession, putSurface, loadSessionsFromDb, loadSurfacesFromDb };
