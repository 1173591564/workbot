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
