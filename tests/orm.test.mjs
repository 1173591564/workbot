import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openFileEngine } from '../lib/orm/file-engine.js';
import { migrateLegacyJson, putSession, putSurface, loadSessionsFromDb, loadSurfacesFromDb } from '../lib/orm/migrate.js';
import { runMigrations, currentSchemaVersion } from '../lib/orm/migrations.js';
import { SCHEMA_VERSION } from '../lib/orm/schema.js';
import { persistSessionHead, persistNode, dropNodes } from '../lib/orm/rows.js';

test('orm file engine: insert / get / update / delete / transaction rollback', () => {
  const db = openFileEngine(join(tmpdir(), `orm-${Date.now()}-${Math.random().toString(16).slice(2)}`));
  db.insert('sessions', { id: 's1', title: '一', model: 'deepseek-flash', createdAt: 1, updatedAt: 2 });
  assert.equal(db.get('sessions', { id: 's1' }).title, '一');
  db.update('sessions', { id: 's1' }, { title: '二' });
  assert.equal(db.get('sessions', { id: 's1' }).title, '二');
  assert.throws(() => {
    db.transaction(() => {
      db.update('sessions', { id: 's1' }, { title: '三' });
      throw new Error('boom');
    });
  });
  assert.equal(db.get('sessions', { id: 's1' }).title, '二', '回滚后标题不能变');
  db.delete('sessions', { id: 's1' });
  assert.equal(db.get('sessions', { id: 's1' }), null);
});

test('orm file engine: json columns roundtrip', () => {
  const db = openFileEngine(join(tmpdir(), `orm-json-${Date.now()}`));
  db.insert('nodes', {
    id: 'n1',
    sessionId: 's1',
    role: 'user',
    content: 'hi',
    createdAt: 1,
    tools: [{ tool: 'search', label: '搜' }],
    files: [{ name: 'a.png' }],
  });
  const n = db.get('nodes', { id: 'n1' });
  assert.deepEqual(n.tools, [{ tool: 'search', label: '搜' }]);
  assert.equal(n.files[0].name, 'a.png');
});

test('orm loadSessionsFromDb 按创建时间降序（淘汰语义依赖这个顺序）', () => {
  // 回归：加载曾经原样用 db.all 的顺序（插入序=旧的在前），
  // 重启后 MAX_SESSIONS 淘汰切尾部——切掉的是最新会话而不是最旧
  const db = openFileEngine(join(tmpdir(), `orm-order-${Date.now()}-${Math.random().toString(16).slice(2)}`));
  // 故意按「最旧先插入」的真实写入顺序进库
  for (const [id, createdAt] of [['s-old', 100], ['s-mid', 200], ['s-new', 300]]) {
    db.insert('sessions', { id, title: id, model: 'deepseek-flash', createdAt, updatedAt: createdAt });
  }
  const loaded = loadSessionsFromDb(db);
  assert.deepEqual(loaded.map((s) => s.id), ['s-new', 's-mid', 's-old'], '新的必须在前面——尾部淘汰才切的到最旧会话');
});

test('orm migrates legacy sessions.json and surfaces/*.json once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orm-mig-'));
  await writeFile(join(dir, 'sessions.json'), JSON.stringify({
    sessions: [{
      id: 'sess-1',
      title: '旧对话',
      model: 'deepseek-flash',
      createdAt: 10,
      updatedAt: 20,
      leafId: 'n1',
      nodes: [{ id: 'n1', parentId: null, role: 'user', content: '你好', createdAt: 10 }],
    }],
  }));
  await mkdir(join(dir, 'surfaces'));
  await writeFile(join(dir, 'surfaces', 'sf-0123456789abcdef.json'), JSON.stringify({
    id: 'sf-0123456789abcdef',
    sessionId: 'sess-1',
    anchorNodeId: 'n1',
    title: '简历',
    revision: 1,
    createdAt: 't0',
    updatedAt: 't1',
    status: 'active',
    components: [{ id: 'root', type: 'Column', children: [] }],
    data: { resume: { p1: 'x' } },
    fieldRev: {},
    history: [{ revision: 1, at: 't0', origin: 'created' }],
    actions: [],
  }));

  const db = openFileEngine(dir);
  const r1 = migrateLegacyJson(dir, db);
  assert.equal(r1.sessions, 1);
  assert.equal(r1.surfaces, 1);
  const r2 = migrateLegacyJson(dir, db);
  assert.equal(r2.skipped, true);

  const sessions = loadSessionsFromDb(db);
  assert.equal(sessions[0].title, '旧对话');
  assert.equal(sessions[0].nodes[0].content, '你好');
  const surfaces = loadSurfacesFromDb(db);
  assert.equal(surfaces[0].title, '简历');
  assert.equal(surfaces[0].data.resume.p1, 'x');

  const leftover = await readFile(join(dir, 'sessions.json.migrated'), 'utf8');
  assert.match(leftover, /sess-1/);
});

test('orm putSession replaces nodes instead of appending', () => {
  const db = openFileEngine(join(tmpdir(), `orm-put-${Date.now()}`));
  putSession(db, {
    id: 's',
    title: 't',
    model: 'deepseek-flash',
    createdAt: 1,
    updatedAt: 1,
    leafId: 'a',
    nodes: [{ id: 'a', parentId: null, role: 'user', content: '1', createdAt: 1 }],
  });
  putSession(db, {
    id: 's',
    title: 't',
    model: 'deepseek-flash',
    createdAt: 1,
    updatedAt: 2,
    leafId: 'b',
    nodes: [
      { id: 'a', parentId: null, role: 'user', content: '1', createdAt: 1 },
      { id: 'b', parentId: 'a', role: 'assistant', content: '2', createdAt: 2 },
    ],
  });
  assert.equal(db.all('nodes', { sessionId: 's' }).length, 2);
  putSurface(db, {
    id: 'sf-0123456789abcdef',
    sessionId: 's',
    anchorNodeId: 'b',
    title: 'wb',
    revision: 1,
    createdAt: 't',
    updatedAt: 't',
    status: 'active',
    components: [],
    data: {},
    fieldRev: {},
    history: [{ revision: 1, at: 't', origin: 'created' }],
    actions: [{
      id: 'sa-0123456789abcdef',
      eventId: 'e1',
      name: 'go',
      state: 'done',
      createdAt: 't',
      drafts: [],
    }],
  });
  assert.equal(loadSurfacesFromDb(db)[0].actions[0].name, 'go');
});

test('orm migrations are numbered and idempotent', () => {
  const db = openFileEngine(join(tmpdir(), `orm-migver-${Date.now()}`));
  assert.equal(currentSchemaVersion(db), 0);
  assert.equal(runMigrations(db), SCHEMA_VERSION);
  assert.equal(currentSchemaVersion(db), SCHEMA_VERSION);
  assert.equal(runMigrations(db), SCHEMA_VERSION);
});

test('orm write-through inserts a node once; rollback drops it', () => {
  const db = openFileEngine(join(tmpdir(), `orm-wt-${Date.now()}`));
  runMigrations(db);
  persistSessionHead(db, { id: 's', title: 't', model: 'deepseek-flash', createdAt: 1, updatedAt: 1, leafId: null });
  persistNode(db, 's', { id: 'n1', parentId: null, role: 'user', content: '1', createdAt: 1 });
  persistNode(db, 's', { id: 'n2', parentId: 'n1', role: 'assistant', content: '2', createdAt: 2 });
  persistSessionHead(db, { id: 's', title: 't', model: 'deepseek-flash', createdAt: 1, updatedAt: 2, leafId: 'n2' });
  assert.equal(db.all('nodes', { sessionId: 's' }).length, 2);
  assert.throws(() => {
    db.transaction(() => {
      persistNode(db, 's', { id: 'n3', parentId: 'n2', role: 'user', content: '3', createdAt: 3 });
      throw new Error('nope');
    });
  });
  assert.equal(db.all('nodes', { sessionId: 's' }).length, 2);
  dropNodes(db, ['n2']);
  assert.equal(db.all('nodes', { sessionId: 's' }).length, 1);
});

test('orm 嵌套事务毒药语义：内层失败被吞也不得提交半成品', async (t) => {
  // 回归：surfaces 迁移曾在事务内逐文件 try/catch——内层 putSurface 失败被吞后，
  // 外层 COMMIT 把失败文件的半成品行（actions 写了、history 没写）一并提交
  // 探测哪些引擎在本机可用（node:sqlite 需 node 22+，旧 node 只有文件引擎）
  const sqlite = await import('node:sqlite').catch(() => null);
  const engines = [openFileEngine];
  if (sqlite) {
    const { openSqliteEngine } = await import('../lib/orm/sqlite-engine.js');
    engines.push((dir) => openSqliteEngine(dir, sqlite));
  }
  for (const open of engines) {
    const dir = await mkdtemp(join(tmpdir(), 'orm-poison-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const db = open(dir);
    try {
      runMigrations(db);
      db.insert('sessions', { id: 'ok', title: '好', model: 'deepseek-flash', createdAt: 1, updatedAt: 1 });
      assert.throws(() => {
        db.transaction(() => {
          // 外层吞错——模拟迁移循环里 isolate 后继续下一个文件
          try {
            db.transaction(() => {
              db.update('sessions', { id: 'ok' }, { title: '半成品' });
              throw new Error('内层失败');
            });
          } catch { /* 吞 */ }
        });
      }, /内层失败/, '最外层必须把被吞的内层错误抛出来');
      assert.equal(db.get('sessions', { id: 'ok' }).title, '好', `${db.kind}: 毒药事务不得提交任何写入`);
    } finally {
      db.close?.();
    }
  }
});

test('orm file engine: insert 主键冲突必须抛错（与 sqlite 语义对齐）', () => {
  const db = openFileEngine(join(tmpdir(), `orm-dup-${Date.now()}-${Math.random().toString(16).slice(2)}`));
  db.insert('sessions', { id: 's1', title: '一', model: 'deepseek-flash', createdAt: 1, updatedAt: 1 });
  assert.throws(() => db.insert('sessions', { id: 's1', title: '覆盖', model: 'x', createdAt: 2, updatedAt: 2 }), /主键冲突/);
  assert.equal(db.get('sessions', { id: 's1' }).title, '一', '冲突插入不得覆盖原行');
  db.upsert('sessions', { id: 's1', title: '显式覆盖', model: 'x', createdAt: 2, updatedAt: 2 });
  assert.equal(db.get('sessions', { id: 's1' }).title, '显式覆盖', 'upsert 才是显式覆盖路径');
});
