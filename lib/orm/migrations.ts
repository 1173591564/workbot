/**
 * 编号迁移：启动时按 meta.schema_version 往前跑。
 * 只加新版本，不要改已经发布的 up()。
 */
import { TABLES, SCHEMA_VERSION, sqlType } from './schema.js';
import { errorMessage } from '../errors.js';
import type { Db } from './db.js';

function ident(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`orm: 非法标识符 ${name}`);
  return name;
}

/** SQLite 外键：文件引擎不执行，由应用层同样删行。 */
const SQLITE_FKS: Record<string, string[]> = {
  nodes: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  surfaces: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  actions: ['FOREIGN KEY (surfaceId) REFERENCES surfaces(id) ON DELETE CASCADE'],
  surfaceHistory: ['FOREIGN KEY (surfaceId) REFERENCES surfaces(id) ON DELETE CASCADE'],
  memoryCheckpoints: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  searchChunks: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
};

export function sqliteCreateStatements() {
  const stmts: string[] = [];
  for (const [table, def] of Object.entries(TABLES)) {
    const cols = Object.entries(def.columns)
      .map(([name, type]) => `${ident(name)} ${sqlType(type)}${name === def.pk ? ' PRIMARY KEY' : ''}`);
    const fks = SQLITE_FKS[table] || [];
    stmts.push(`CREATE TABLE IF NOT EXISTS ${ident(table)} (${[...cols, ...fks].join(', ')})`);
    for (const idx of def.indexes || []) {
      const iname = `${table}_${idx.join('_')}`;
      stmts.push(`CREATE INDEX IF NOT EXISTS ${ident(iname)} ON ${ident(table)} (${idx.map(ident).join(', ')})`);
    }
  }
  return stmts;
}

export const MIGRATIONS = [
  {
    version: 1,
    name: 'init_tables',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      for (const sql of sqliteCreateStatements()) engine.exec(sql);
    },
  },
  {
    version: 2,
    name: 'surface_computed_and_trace',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      // 新库跑完 v1 已按最新 TABLES 建出两列；老库从 v1 升 v2 时幂等补列
      for (const col of ['computed', 'buildTrace']) {
        try {
          engine.exec(`ALTER TABLE surfaces ADD COLUMN ${ident(col)} TEXT`);
        } catch (err) {
          if (!/duplicate column/i.test(errorMessage(err))) throw err;
        }
      }
    },
  },
  {
    version: 3,
    name: 'usage_memory_and_search',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      // 1. 建出新表与索引（usageLogs / memoryCheckpoints / searchChunks，均为 IF NOT EXISTS 幂等）
      for (const sql of sqliteCreateStatements()) engine.exec(sql);
      // 2. 老库升 v3 幂等补 nodes.usage 列
      try {
        engine.exec('ALTER TABLE nodes ADD COLUMN usage TEXT');
      } catch (err) {
        if (!/duplicate column/i.test(errorMessage(err))) throw err;
      }
      // 3. FTS5 中文分词虚表（unicode61 配合应用层 CJK Bigram+Unigram+ASCII 分词）
      engine.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(chunk_id UNINDEXED, session_id UNINDEXED, title_tok, content_tok, tokenize='unicode61 remove_diacritics 2')",
      );
    },
  },
  {
    version: 4,
    name: 'retrieval_v2_chunks',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      // 老库从 v3 升 v4 时幂等补齐 Retrieval v2 列（新库跑完 v1/v3 时已由最新 TABLES 建出）
      const extraCols: Array<[string, string]> = [
        ['section', 'TEXT'],
        ['chunkIndex', 'INTEGER DEFAULT 0'],
        ['sourceCreatedAt', 'INTEGER'],
        ['isActive', 'INTEGER DEFAULT 1'],
        ['vecCodec', 'TEXT'],
        ['vecScale', 'REAL'],
      ];
      for (const [col, defSql] of extraCols) {
        try {
          engine.exec(`ALTER TABLE searchChunks ADD COLUMN ${ident(col)} ${defSql}`);
        } catch (err) {
          if (!/duplicate column/i.test(errorMessage(err))) throw err;
        }
      }
      engine.exec('UPDATE searchChunks SET isActive = 1 WHERE isActive IS NULL');
      engine.exec('CREATE INDEX IF NOT EXISTS searchChunks_isActive_sessionId ON searchChunks (isActive, sessionId)');
      engine.exec('CREATE INDEX IF NOT EXISTS searchChunks_vecModel ON searchChunks (vecModel)');
    },
  },
  {
    version: 5,
    name: 'user_profile_facts',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      // 幂等建出跨会话用户画像/偏好记忆独立表与索引（老库从 v4 升级自动补齐）
      for (const sql of sqliteCreateStatements()) engine.exec(sql);
    },
  },
];

if (MIGRATIONS[MIGRATIONS.length - 1].version !== SCHEMA_VERSION) {
  throw new Error('orm: SCHEMA_VERSION 与最后一条迁移不一致');
}

export function currentSchemaVersion(engine: Db): number {
  try {
    const row = engine.get('meta', { key: 'schema_version' });
    return Number(row?.value || 0) || 0;
  } catch {
    return 0;
  }
}

export function runMigrations(engine: Db): number {
  let ver = currentSchemaVersion(engine);
  for (const step of MIGRATIONS) {
    if (step.version <= ver) continue;
    engine.transaction(() => {
      step.up(engine);
      engine.upsert('meta', { key: 'schema_version', value: String(step.version) });
    });
    ver = step.version;
  }
  return ver;
}
