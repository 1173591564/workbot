/**
 * 无 node:sqlite 时的同构引擎：内存表 + 原子 JSON 落盘。
 * 形状是「多表多行」，不是旧的 sessions.json 整棵树。
 */
import fs from 'node:fs';
import path from 'node:path';
import { TABLES, encodeRow, decodeRow } from './schema.js';

function emptyTables() {
  const tables = {};
  for (const name of Object.keys(TABLES)) tables[name] = {};
  return tables;
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function matchWhere(row, where) {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if ((row[k] ?? null) !== (v ?? null)) return false;
  }
  return true;
}

export function openFileEngine(dataDir) {
  const file = path.join(dataDir, 'workbot.db.json');
  let tables = emptyTables();
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && raw.tables && typeof raw.tables === 'object') {
        for (const name of Object.keys(TABLES)) {
          tables[name] = raw.tables[name] && typeof raw.tables[name] === 'object'
            ? raw.tables[name]
            : {};
        }
      }
    }
  } catch (err) {
    try {
      const corruptTo = file + '.corrupt-' + Date.now();
      fs.copyFileSync(file, corruptTo);
      console.warn('[orm] 读取失败：' + err.message + '；已隔离到 ' + corruptTo);
    } catch {
      console.warn('[orm] 读取失败，使用空库：', err.message);
    }
    tables = emptyTables();
  }

  let txDepth = 0;
  let snapshot = null;
  let dirty = false;

  function persist() {
    if (txDepth > 0) {
      dirty = true;
      return;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, tables }));
    fs.renameSync(tmp, file);
    dirty = false;
  }

  function pkOf(table) {
    return TABLES[table].pk;
  }

  const engine = {
    kind: 'file',
    file,

    exec() {
      /* 文件引擎没有 SQL；建表由 TABLES 决定 */
    },

    transaction(fn) {
      if (txDepth === 0) snapshot = clone(tables);
      txDepth += 1;
      try {
        const out = fn();
        txDepth -= 1;
        if (txDepth === 0) {
          snapshot = null;
          if (dirty) persist();
        }
        return out;
      } catch (err) {
        txDepth -= 1;
        if (txDepth === 0) {
          tables = snapshot;
          snapshot = null;
          dirty = false;
        }
        throw err;
      }
    },

    insert(table, row) {
      const encoded = encodeRow(table, row);
      const pk = pkOf(table);
      const id = encoded[pk];
      if (id == null) throw new Error(`orm: ${table} 缺少主键 ${pk}`);
      tables[table][id] = encoded;
      persist();
    },

    upsert(table, row) {
      this.insert(table, row);
    },

    update(table, where, patch) {
      const cols = TABLES[table].columns;
      for (const row of Object.values(tables[table])) {
        if (!matchWhere(row, where)) continue;
        for (const [k, v] of Object.entries(patch)) {
          if (!cols[k]) continue;
          row[k] = v === undefined ? null : encodeRow(table, { ...decodeRow(table, row), [k]: v })[k];
        }
      }
      persist();
    },

    delete(table, where) {
      const next = {};
      for (const [id, row] of Object.entries(tables[table])) {
        if (!matchWhere(row, where)) next[id] = row;
      }
      tables[table] = next;
      persist();
    },

    deleteAll(table) {
      tables[table] = {};
      persist();
    },

    get(table, where) {
      for (const row of Object.values(tables[table])) {
        if (matchWhere(row, where)) return decodeRow(table, row);
      }
      return null;
    },

    all(table, where) {
      const out = [];
      for (const row of Object.values(tables[table])) {
        if (matchWhere(row, where)) out.push(decodeRow(table, row));
      }
      return out;
    },

    close() {
      if (dirty) persist();
    },
  };

  return engine;
}
