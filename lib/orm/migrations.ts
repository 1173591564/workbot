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

function tableExists(engine: Db, name: string): boolean {
  if (engine.kind !== 'sqlite' || !engine.queryRaw) return false;
  const rows = engine.queryRaw(
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1",
    name,
  ) as Array<{ ok: number }>;
  return rows.length > 0;
}

/** SQLite 外键：文件引擎不执行，由应用层同样删行。 */
const SQLITE_FKS: Record<string, string[]> = {
  nodes: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  surfaces: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  actions: ['FOREIGN KEY (surfaceId) REFERENCES surfaces(id) ON DELETE CASCADE'],
  surfaceHistory: ['FOREIGN KEY (surfaceId) REFERENCES surfaces(id) ON DELETE CASCADE'],
  memoryCheckpoints: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  blocks: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  memoryIndex: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  blockAttachments: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
  turnRecalls: ['FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE'],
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
      for (const sql of sqliteCreateStatements(['usageLogs', 'memoryCheckpoints'])) engine.exec(sql);
      try {
        engine.exec('ALTER TABLE nodes ADD COLUMN usage TEXT');
      } catch (err) {
        if (!/duplicate column/i.test(errorMessage(err))) throw err;
      }
    },
  },
  {
    version: 4,
    name: 'retrieval_v2_chunks',
    up(engine: Db) {
      if (engine.kind !== 'sqlite' || !tableExists(engine, 'searchChunks')) return;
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
    },
  },
  {
    version: 5,
    name: 'user_profile_facts',
    up(_engine: Db) {
      // Deprecated in v8 (memory-manage v2 removes L1 userProfileFacts).
    },
  },
  {
    version: 6,
    name: 'retrieval_v4_blocks_and_details',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      for (const sql of sqliteCreateStatements(['blocks'])) engine.exec(sql);
    },
  },
  {
    version: 7,
    name: 'vnext_tips_superseded_and_feedback_traces',
    up(_engine: Db) {
      // Superseded cleanly by v8 four-table contract.
    },
  },
  {
    version: 8,
    name: 'memory_v2_four_tables',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      // 1. Ensure v2 `blocks` columns (`supersededBy`, `indexed`) exist BEFORE creating indexes on older v6/v7 `blocks` tables
      if (tableExists(engine, 'blocks')) {
        const blockCols: Array<[string, string]> = [
          ['supersededBy', 'TEXT'],
          ['indexed', 'INTEGER DEFAULT 0'],
        ];
        for (const [col, defSql] of blockCols) {
          try {
            engine.exec(`ALTER TABLE blocks ADD COLUMN ${ident(col)} ${defSql}`);
          } catch (err) {
            if (!/duplicate column/i.test(errorMessage(err))) throw err;
          }
        }
      }

      // 2. Create v2 core tables & indexes (works identically on fresh DBs and upgrades from v5/v6/v7)
      for (const sql of sqliteCreateStatements(['blocks', 'memoryIndex', 'blockAttachments', 'turnRecalls'])) {
        engine.exec(sql);
      }
      if (engine.queryRaw) {
        const cols = (engine.queryRaw('PRAGMA table_info(blocks)') as Array<{ name?: string }>).map((r) => String(r.name || ''));
        if (cols.includes('supersededByBlockId')) {
          engine.exec('UPDATE blocks SET supersededBy = supersededByBlockId WHERE supersededBy IS NULL AND supersededByBlockId IS NOT NULL');
        }
      }
      engine.exec('UPDATE blocks SET indexed = 0 WHERE indexed IS NULL');

      engine.exec('CREATE INDEX IF NOT EXISTS idx_blocks_session_active ON blocks (sessionId, isActive, createdAt)');
      engine.exec('CREATE INDEX IF NOT EXISTS idx_blocks_extract_queue ON blocks (indexed, isActive, createdAt)');
      engine.exec('CREATE INDEX IF NOT EXISTS idx_memoryIndex_entity ON memoryIndex (kind, text, isActive, createdAt DESC)');
      engine.exec('CREATE INDEX IF NOT EXISTS idx_memoryIndex_block ON memoryIndex (blockId)');
      engine.exec('CREATE INDEX IF NOT EXISTS idx_blockAttachments_block ON blockAttachments (blockId)');
      engine.exec('CREATE INDEX IF NOT EXISTS idx_turnRecalls_session ON turnRecalls (sessionId)');

      // 3. Create FTS5 virtual tables for v2
      engine.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(index_id UNINDEXED, block_id UNINDEXED, session_id UNINDEXED, kind UNINDEXED, tokens, tokenize='unicode61 remove_diacritics 2')",
      );
      engine.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS attachment_fts USING fts5(attachment_id UNINDEXED, session_id UNINDEXED, block_id UNINDEXED, kind UNINDEXED, title_tok, delta_tok, body_tok, tokenize='unicode61 remove_diacritics 2')",
      );

      // 4. Lossless one-time migration of legacy `blockDetails` -> `blockAttachments`
      if (tableExists(engine, 'blockDetails') && engine.queryRaw && engine.runRaw) {
        const bdCols = new Set(
          (engine.queryRaw('PRAGMA table_info(blockDetails)') as Array<{ name?: string }>).map((r) => String(r.name || '')),
        );
        const toolNameSel = bdCols.has('toolName') ? 'toolName' : "'' AS toolName";
        const rows = engine.queryRaw(
          `SELECT id, sessionId, blockId, kind, ${toolNameSel}, title, filePath, bytes, createdAt FROM blockDetails`,
        ) as Array<Record<string, unknown>>;
        for (const r of rows) {
          const id = String(r.id || '').trim();
          const sid = String(r.sessionId || '').trim();
          const bid = String(r.blockId || '').trim();
          if (!id || !sid || !bid) continue;
          const rawKind = String(r.kind || '').toLowerCase();
          const kind = rawKind === 'tool_call' ? 'tool_output'
            : rawKind === 'mcp_tool' ? 'mcp_output'
            : rawKind === 'attachment' ? 'file'
            : (rawKind === 'web_search' || rawKind === 'surface' || rawKind === 'tool_output' || rawKind === 'mcp_output' || rawKind === 'file')
              ? rawKind
              : 'tool_output';
          const toolName = String(r.toolName || '').trim();
          const rawTitle = String(r.title || toolName || kind).replace(/\s+/g, ' ').trim();
          const title = toolName && !rawTitle.toLowerCase().startsWith(toolName.toLowerCase())
            ? `${toolName}: ${rawTitle}`.slice(0, 160)
            : rawTitle.slice(0, 160);
          engine.runRaw(
            'INSERT OR IGNORE INTO blockAttachments (id, sessionId, blockId, kind, title, filePath, bytes, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            id,
            sid,
            bid,
            kind,
            title,
            String(r.filePath || ''),
            Number(r.bytes || 0) || 0,
            Number(r.createdAt || 0) || Date.now(),
          );
        }
      }

      // 5. Drop retired v1 memory tables now that migration is complete
      for (const legacyTable of ['searchChunks', 'search_fts', 'userProfileFacts', 'detail_fts', 'blockDetails']) {
        try { engine.exec(`DROP TABLE IF EXISTS ${ident(legacyTable)}`); } catch { /* ignore */ }
      }
    },
  },
  {
    version: 9,
    name: 'memory_feedback_v21',
    up(engine: Db) {
      if (engine.kind !== 'sqlite') return;
      for (const sql of sqliteCreateStatements(['memoryFeedback'])) engine.exec(sql);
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
