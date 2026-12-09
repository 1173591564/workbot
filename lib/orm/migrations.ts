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
  blocks: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  blockDetails: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
};

export function sqliteCreateStatements(onlyTables?: string[]) {
  const stmts: string[] = [];
  const filter = onlyTables ? new Set(onlyTables) : null;
  for (const [table, def] of Object.entries(TABLES)) {
    if (filter && !filter.has(table)) continue;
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
      // 1. 建出 v3 新表与索引（仅限新引入表，避免在老库补列前对已有表建新索引）
      for (const sql of sqliteCreateStatements(['usageLogs', 'memoryCheckpoints', 'searchChunks'])) engine.exec(sql);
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
      // 幂等建出跨会话用户画像/偏好记忆独立表与索引（仅建新表，避免在 v6 补列前触碰老库 searchChunks）
      for (const sql of sqliteCreateStatements(['userProfileFacts'])) engine.exec(sql);
    },
  },
  {
    version: 6,
    name: 'retrieval_v4_blocks_and_details',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      // 1. 老库升 v6 先幂等补齐 searchChunks(blockId/turnIndex/sliceType) 与 userProfileFacts(sourceBlockId)，再建索引
      const chunkCols: Array<[string, string]> = [
        ['blockId', 'TEXT'],
        ['turnIndex', 'INTEGER'],
        ['sliceType', 'TEXT'],
      ];
      for (const [col, defSql] of chunkCols) {
        try {
          engine.exec(`ALTER TABLE searchChunks ADD COLUMN ${ident(col)} ${defSql}`);
        } catch (err) {
          if (!/duplicate column/i.test(errorMessage(err))) throw err;
        }
      }
      engine.exec('CREATE INDEX IF NOT EXISTS searchChunks_blockId ON searchChunks (blockId)');
      try {
        engine.exec('ALTER TABLE userProfileFacts ADD COLUMN sourceBlockId TEXT');
      } catch (err) {
        if (!/duplicate column/i.test(errorMessage(err))) throw err;
      }
      engine.exec('CREATE INDEX IF NOT EXISTS userProfileFacts_sourceBlockId ON userProfileFacts (sourceBlockId)');
      // 2. 幂等建出 blocks 与 blockDetails 新表及索引
      for (const sql of sqliteCreateStatements(['blocks', 'blockDetails'])) engine.exec(sql);
    },
  },
  {
    version: 7,
    name: 'retrieval_v4_dynamic_versioning_and_utility',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      // 1. blocks 表增量补列（效用偏置与失活版本链，绝不触碰 searchChunks 与 Int8 向量）
      const blockCols: Array<[string, string]> = [
        ['utilityBias', 'REAL DEFAULT 0'],
        ['utilityCount', 'INTEGER DEFAULT 0'],
        ['hubNoiseCount', 'INTEGER DEFAULT 0'],
        ['lastHelpfulAt', 'INTEGER'],
        ['supersededByBlockId', 'TEXT'],
      ];
      for (const [col, defSql] of blockCols) {
        try {
          engine.exec(`ALTER TABLE blocks ADD COLUMN ${ident(col)} ${defSql}`);
        } catch (err) {
          if (!/duplicate column/i.test(errorMessage(err))) throw err;
        }
      }
      // 2. userProfileFacts 表增量补列（版本状态、演变历史与效用计数）
      const profileCols: Array<[string, string]> = [
        ['status', "TEXT DEFAULT 'active'"],
        ['supersededBy', 'TEXT'],
        ['historyJson', 'TEXT'],
        ['utilityBias', 'REAL DEFAULT 0'],
        ['utilityCount', 'INTEGER DEFAULT 0'],
        ['helpfulCount', 'INTEGER DEFAULT 0'],
        ['lastHelpfulAt', 'INTEGER'],
      ];
      for (const [col, defSql] of profileCols) {
        try {
          engine.exec(`ALTER TABLE userProfileFacts ADD COLUMN ${ident(col)} ${defSql}`);
        } catch (err) {
          if (!/duplicate column/i.test(errorMessage(err))) throw err;
        }
      }
      engine.exec("UPDATE userProfileFacts SET status = 'active' WHERE status IS NULL");
      engine.exec('CREATE INDEX IF NOT EXISTS userProfileFacts_status ON userProfileFacts (status)');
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
