/**
 * Node 22+ `node:sqlite` 引擎。表结构与 file-engine 相同。
 */
import fs from 'node:fs';
import path from 'node:path';
import { TABLES, encodeRow, decodeRow, columnNames } from './schema.js';
import type { Db } from './db.js';

function ident(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`orm: 非法标识符 ${name}`);
  return name;
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

export function openSqliteEngine(dataDir: string, sqlite: any): Db {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'workbot.db');
  const db = new sqlite.DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA synchronous = NORMAL');

  let txDepth = 0;
  // 嵌套事务毒药：内层失败即使被外层 try/catch 吞掉，最外层也不得 COMMIT——
  // 否则失败内层的半成品写入会被外层一并提交（迁移就踩过这个坑）
  let txError: unknown = null;

  function whereSql(where?: Record<string, unknown>) {
    const keys = Object.keys(where || {});
    if (!keys.length) return { sql: '', keys, values: [] };
    return {
      sql: ' WHERE ' + keys.map((k) => `${ident(k)} IS ?`).join(' AND '),
      keys,
      values: keys.map((k) => where[k] ?? null),
    };
  }

  const engine = {
    kind: 'sqlite' as const,
    file,

    exec(sql: string) {
      db.exec(sql);
    },

    transaction<T>(fn: () => T): T {
      const outermost = txDepth === 0;
      if (outermost) { db.exec('BEGIN'); txError = null; }
      txDepth += 1;
      let out;
      try {
        out = fn();
      } catch (err) {
        txDepth -= 1;
        if (outermost) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          txError = null;
        } else if (!txError) {
          txError = err;   // 留给最外层——吞了也不能提交
        }
        throw err;
      }
      txDepth -= 1;
      if (outermost) {
        const poison = txError;
        txError = null;
        if (poison) {
          try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          throw poison;
        }
        // 注意：此时 txDepth 已归零——COMMIT 自身失败上抛但不会腐蚀计数器
        db.exec('COMMIT');
      }
      return out;
    },

    insert(table: string, row: Record<string, unknown>) {
      const encoded = encodeRow(table, row);
      const cols = columnNames(table);
      const sql = `INSERT INTO ${ident(table)} (${cols.map(ident).join(', ')}) VALUES (${placeholders(cols.length)})`;
      db.prepare(sql).run(...cols.map((c) => encoded[c] ?? null));
    },

    upsert(table: string, row: Record<string, unknown>) {
      const encoded = encodeRow(table, row);
      const cols = columnNames(table);
      const pk = TABLES[table].pk;
      // 不能用 INSERT OR REPLACE：REPLACE 是先删后插，父行一删 ON DELETE CASCADE
      // 会把子表行全部带走（nodes/actions 随之蒸发）。ON CONFLICT DO UPDATE 才是真 upsert。
      const nonPk = cols.filter((c) => c !== pk);
      const sql = `INSERT INTO ${ident(table)} (${cols.map(ident).join(', ')}) VALUES (${placeholders(cols.length)})`
        + ` ON CONFLICT(${ident(pk)}) DO UPDATE SET ${nonPk.map((c) => `${ident(c)} = excluded.${ident(c)}`).join(', ')}`;
      db.prepare(sql).run(...cols.map((c) => encoded[c] ?? null));
    },

    update(table: string, where: Record<string, unknown>, patch: Record<string, unknown>) {
      const keys = Object.keys(patch).filter((k) => TABLES[table].columns[k]);
      if (!keys.length) return;
      const encoded = encodeRow(table, { ...patch });
      const w = whereSql(where);
      const sql = `UPDATE ${ident(table)} SET ${keys.map((k) => `${ident(k)} = ?`).join(', ')}${w.sql}`;
      db.prepare(sql).run(...keys.map((k) => encoded[k] ?? null), ...w.values);
    },

    delete(table: string, where: Record<string, unknown>) {
      const w = whereSql(where);
      db.prepare(`DELETE FROM ${ident(table)}${w.sql}`).run(...w.values);
    },

    deleteAll(table: string) {
      db.exec(`DELETE FROM ${ident(table)}`);
    },

    get(table: string, where: Record<string, unknown>) {
      const w = whereSql(where);
      const row = db.prepare(`SELECT * FROM ${ident(table)}${w.sql} LIMIT 1`).get(...w.values);
      return decodeRow(table, row);
    },

    all(table: string, where?: Record<string, unknown>) {
      const w = whereSql(where);
      const rows = db.prepare(`SELECT * FROM ${ident(table)}${w.sql}`).all(...w.values);
      return rows.map((r: Record<string, unknown>) => decodeRow(table, r));
    },

    queryRaw(sql: string, ...params: unknown[]) {
      return db.prepare(sql).all(...params);
    },

    runRaw(sql: string, ...params: unknown[]) {
      db.prepare(sql).run(...params);
    },

    close() {
      db.close();
    },
  };

  return engine;
}
