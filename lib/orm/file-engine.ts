/**
 * 无 node:sqlite 时的同构引擎：内存表 + 原子 JSON 落盘。
 * 形状是「多表多行」，不是旧的 sessions.json 整棵树。
 */
import { errorMessage } from '../errors.js';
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
      console.warn('[orm] 读取失败：' + errorMessage(err) + '；已隔离到 ' + corruptTo);
    } catch {
      console.warn('[orm] 读取失败，使用空库：', errorMessage(err));
    }
    tables = emptyTables();
  }

  let txDepth = 0;
  let snapshot = null;
  let dirty = false;
  // 嵌套事务毒药：见 sqlite-engine 同名机制
  let txError = null;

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
      const outermost = txDepth === 0;
      if (outermost) { snapshot = clone(tables); txError = null; }
      txDepth += 1;
      let out;
      try {
        out = fn();
      } catch (err) {
        txDepth -= 1;
        if (outermost) {
          tables = snapshot;
          snapshot = null;
          dirty = false;
          txError = null;
        } else if (!txError) {
          txError = err;
        }
        throw err;
      }
      txDepth -= 1;
      if (outermost) {
        const poison = txError;
        txError = null;
        if (poison) {
          tables = snapshot;
          snapshot = null;
          dirty = false;
          throw poison;
        }
        snapshot = null;
        // persist 失败上抛但 txDepth 已归零——机制不残；
        // 且文件引擎是全量快照写出，下一次写入自然补回
        if (dirty) persist();
      }
      return out;
    },

    insert(table, row) {
      const encoded = encodeRow(table, row);
      const pk = pkOf(table);
      const id = encoded[pk];
      if (id == null) throw new Error(`orm: ${table} 缺少主键 ${pk}`);
      // 与 sqlite 语义对齐：重复主键必须显式走 upsert——
      // 静默覆盖会把"本以为插入失败"的数据悄悄换掉
      if (Object.hasOwn(tables[table], id)) throw new Error(`orm: ${table} 主键冲突 ${id}`);
      tables[table][id] = encoded;
      persist();
    },

    upsert(table, row) {
      const encoded = encodeRow(table, row);
      const pk = pkOf(table);
      const id = encoded[pk];
      if (id == null) throw new Error(`orm: ${table} 缺少主键 ${pk}`);
      tables[table][id] = encoded;
      persist();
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
