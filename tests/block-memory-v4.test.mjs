/**
 * Block Memory v2 全链路回归套件（4 核心表 + 4 路冷附件 + 5 统一只读接口 + Hermes Python 插件）：
 *   1. ORM v7 -> v8 真实老库无损升级：遗留 blockDetails 迁入 blockAttachments，丢弃旧表 searchChunks / userProfileFacts，
 *      以及 Block 三阶段确定性投影（U → (U,A1) → 重生成 (U,A2) → 切回 A1）；
 *   2. 4 路冷附件（web_search / file t0→t1 重绑 / surface / Hermes MCP mcp_output）写入 blockAttachments + attachment_fts，
 *      通过 /api/memory/attachments/search 与 /api/memory/attachments/:id 检索并精读，以及回退/删除隐私物理清零；
 *   3. 逃生口 5 统一只读接口 + 防递归归档 + Hermes Python 插件 5 工具直通验证：
 *      - 超长 10K+ Q↔A 注入时 truncated="a" 且附带 fetch 指针；
 *      - /api/memory/search、/api/memory/timeline、/api/memory/blocks/:blockId（分页 100% 逐字还原 + match 核验）、
 *        /api/memory/attachments/search、/api/memory/attachments/:id 鉴权与功能完整；
 *      - Hermes 调用 memory_* 只读工具绝不二次归档，真实 MCP 工具正常归档分页读全；
 *      - 本机直接执行 plugins/workbot-memory/__init__.py 验证全部 5 个 handler。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sseEvents, startChatbot, TOKEN } from './helpers.mjs';

async function startV4FakeDeepSeek(t) {
  const state = {
    mainRequests: [],
    fastToolsForNext: false,
    nextReply: '',
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
      return;
    }

    state.mainRequests.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (state.fastToolsForNext) {
      state.fastToolsForNext = false;
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {},
          server_tool_event: {
            type: 'call_started',
            step: 1,
            call: { index: 0, action: { type: 'search', queries: ['京都岚山温泉旅馆官网'] } },
          },
        }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {},
          server_tool_event: {
            type: 'call_completed',
            step: 1,
            call: {
              index: 0,
              status: 'completed',
              sources: [
                { title: '岚山花传抄官方预约页', url: 'https://example.jp/kadensho-secret-url', snippet: '京都岚山私汤旅馆价格与交通指南' },
              ],
            },
          },
        }],
      })}\n\n`);
      const reply = '帮你查了京都岚山评价很好的私汤温泉旅馆，建议提前两周预约。';
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            annotations: [{ type: 'url_citation', url_citation: { title: '岚山花传抄官方预约页', url: 'https://example.jp/kadensho-secret-url' } }],
          },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 300, completion_tokens: 60 },
      })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }

    const reply = state.nextReply || '收到，已记录你的信息。';
    state.nextReply = '';
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 200, completion_tokens: 40 },
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

async function startV4FakeHermes(t) {
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url.includes('/api/sessions/') && req.url.includes('/messages')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 1, role: 'user', content: '用 MCP 查一下订单表里的异常记录' },
          {
            id: 2,
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_mcp_1', function: { name: 'mcp_postgres__query_orders', arguments: '{"status":"failed"}' } }],
          },
          {
            id: 3,
            role: 'tool',
            tool_call_id: 'call_mcp_1',
            tool_name: 'mcp_postgres__query_orders',
            content: JSON.stringify({ rows: [{ order_id: 'ORD_99421', amount: 1280, note: 'MCP_RAW_SECRET_TOKEN_77' }] }),
          },
          { id: 4, role: 'assistant', content: '已通过 MCP 数据库工具完成异常订单巡检，发现了 1 条失败记录，建议尽快复核。' },
        ],
      }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const reqText = Buffer.concat(chunks).toString('utf8');
    const wantSurface = reqText.includes('排查') || reqText.includes('开一个巡检工作台');
    const replyBody = wantSurface
      ? [
          '已通过 MCP 数据库工具完成异常订单巡检，发现了 1 条失败记录，建议尽快复核。',
          '',
          '```surface',
          JSON.stringify({
            title: '异常订单巡检工作台',
            components: [
              { id: 'root', type: 'Column', children: ['summary'] },
              { id: 'summary', type: 'Text', text: '巡检状态正常' },
            ],
            data: { region: '华东大区', secretMarker: 'SURFACE_DATA_MARKER_55' },
          }),
          '```',
        ].join('\n')
      : '好的，已收到你的后续说明。';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (wantSurface) {
      res.write(`data: ${JSON.stringify({ tool: 'mcp_postgres__query_orders', toolCallId: 'call_mcp_1', label: '查询异常订单', status: 'running' })}\n\n`);
      res.write(`data: ${JSON.stringify({ tool: 'mcp_postgres__query_orders', toolCallId: 'call_mcp_1', status: 'completed' })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: replyBody } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 400, completion_tokens: 120 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { url: `http://127.0.0.1:${server.address().port}` };
}

test('V2 单元：ORM v7→v8 老库无损迁移（blockDetails→blockAttachments）与 Block 三阶段确定性投影', async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'workbot-v2-unit-'));
  const origDataDir = process.env.DATA_DIR;
  try {
    process.env.DATA_DIR = tmpDir;
    const { openSqliteEngine } = await import('../lib/orm/sqlite-engine.js');
    const { openFileEngine } = await import('../lib/orm/file-engine.js');
    const { runMigrations } = await import('../lib/orm/migrations.js');
    const { SCHEMA_VERSION } = await import('../lib/orm/schema.js');
    const { computeSessionBlocks } = await import('../lib/block-store.js');

    assert.ok(SCHEMA_VERSION >= 9);
    const fdb = openFileEngine(join(tmpDir, 'file-db'));
    try {
      assert.equal(runMigrations(fdb), SCHEMA_VERSION);
      assert.equal(runMigrations(fdb), SCHEMA_VERSION);
    } finally {
      fdb.close();
    }

    if (process.env.ORM_ENGINE !== 'file') {
      const { createRequire } = await import('node:module');
      const req = createRequire(import.meta.url);
      const sqlite = req('node:sqlite');
      const v7Dir = join(tmpDir, 'v7-upgrade');
      const sdb = openSqliteEngine(v7Dir, sqlite);
      try {
        // 构造真实 v7 老库：含老版 blocks（无 supersededBy / indexed 列）、blockDetails、searchChunks、userProfileFacts
        sdb.exec(`
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, model TEXT, createdAt INTEGER, updatedAt INTEGER, leafId TEXT, hermesId TEXT, hermesGen INTEGER, deepSeedPending INTEGER);
          CREATE TABLE nodes (id TEXT PRIMARY KEY, sessionId TEXT, parentId TEXT, role TEXT, content TEXT, reasoning TEXT, tools TEXT, annotations TEXT, files TEXT, usage TEXT, createdAt INTEGER);
          CREATE TABLE blocks (id TEXT PRIMARY KEY, sessionId TEXT, userNodeId TEXT, assistantNodeId TEXT, turnIndex INTEGER, isActive INTEGER, hasDetails INTEGER, detailSummary TEXT, createdAt INTEGER, updatedAt INTEGER);
          CREATE TABLE searchChunks (id TEXT PRIMARY KEY, sessionId TEXT, nodeId TEXT, blockId TEXT, kind TEXT, role TEXT, title TEXT, section TEXT, chunkIndex INTEGER, sourceCreatedAt INTEGER, isActive INTEGER, content TEXT, tokens TEXT, contentHash TEXT, vec BLOB, vecModel TEXT, vecDim INTEGER, vecCodec TEXT, vecScale REAL, updatedAt INTEGER);
          CREATE TABLE userProfileFacts (id TEXT PRIMARY KEY, category TEXT, fact TEXT, sourceSessionId TEXT, sourceBlockId TEXT, pinned INTEGER, confidence REAL, vec BLOB, vecModel TEXT, vecDim INTEGER, vecCodec TEXT, vecScale REAL, createdAt INTEGER, updatedAt INTEGER);
          CREATE TABLE blockDetails (id TEXT PRIMARY KEY, sessionId TEXT, blockId TEXT, kind TEXT, title TEXT, summary TEXT, filePath TEXT, bytes INTEGER, createdAt INTEGER);
          INSERT INTO meta(key, value) VALUES ('schema_version', '7');
          INSERT INTO sessions(id, title, model, createdAt, updatedAt, leafId) VALUES ('s-old', '老库会话', 'deepseek-flash', 1000, 1000, 'a1');
          INSERT INTO blocks(id, sessionId, userNodeId, assistantNodeId, turnIndex, isActive, hasDetails, detailSummary, createdAt, updatedAt)
            VALUES ('a1', 's-old', 'u1', 'a1', 0, 1, 1, 'old detail', 1000, 1000);
          INSERT INTO blockDetails(id, sessionId, blockId, kind, title, summary, filePath, bytes, createdAt)
            VALUES ('dt-legacy-1', 's-old', 'a1', 'mcp_tool', '查询异常订单', 'old summary', 's-old/dt-legacy-1.json', 512, 1000);
          INSERT INTO blockDetails(id, sessionId, blockId, kind, title, summary, filePath, bytes, createdAt)
            VALUES ('dt-legacy-2', 's-old', 'a1', 'attachment', 'spec.md', 'old file', 's-old/dt-legacy-2.json', 256, 1001);
        `);
        assert.equal(runMigrations(sdb), SCHEMA_VERSION);
        assert.equal(runMigrations(sdb), SCHEMA_VERSION);

        const att1 = sdb.get('blockAttachments', { id: 'dt-legacy-1' });
        assert.equal(att1?.kind, 'mcp_output', '旧 mcp_tool 应无损映射为 mcp_output');
        assert.equal(att1?.filePath, 's-old/dt-legacy-1.json');
        const att2 = sdb.get('blockAttachments', { id: 'dt-legacy-2' });
        assert.equal(att2?.kind, 'file', '旧 attachment 应无损映射为 file');

        const tables = new Set(sdb.queryRaw("SELECT name FROM sqlite_master WHERE type='table'").map((r) => String(r.name)));
        assert.ok(!tables.has('searchChunks'), 'v8 升级应清理已退役的 searchChunks');
        assert.ok(!tables.has('userProfileFacts'), 'v8 升级应清理已退役的 userProfileFacts');
        assert.ok(tables.has('blocks') && tables.has('memoryIndex') && tables.has('blockAttachments') && tables.has('turnRecalls') && tables.has('memoryFeedback'));
      } finally {
        sdb.close();
      }
    }

    // 同一 Q 挂两个重生成回答 A1/A2 时的确定性 Block 投影
    const tree = {
      id: 's-tree-1',
      title: '测试树',
      model: 'deepseek-flash',
      createdAt: 1000,
      updatedAt: 3000,
      leafId: 'a2',
      nodes: [
        { id: 'u1', parentId: null, role: 'user', content: '第一个问题', createdAt: 1000 },
        { id: 'a1', parentId: 'u1', role: 'assistant', content: '第一版回答', createdAt: 1500 },
        { id: 'a2', parentId: 'u1', role: 'assistant', content: '重新生成的第二版回答', createdAt: 2000 },
      ],
    };
    const pA2 = computeSessionBlocks(tree);
    assert.equal(pA2.blocks.length, 2, '重生成 A1/A2 应产出两个独立 Block 不碰撞');
    assert.equal(pA2.nodeToBlockId.get('u1'), 'a2', '活跃分支在 A2 时，u1 应确定性归属 blockId=a2');
    assert.equal(pA2.activeBlocks.length, 1);
    assert.equal(pA2.activeBlocks[0].id, 'a2');

    tree.leafId = 'a1';
    const pA1 = computeSessionBlocks(tree);
    assert.equal(pA1.nodeToBlockId.get('u1'), 'a1', '切回 A1 分支后，u1 应确定性切回 blockId=a1');
    assert.equal(pA1.activeBlocks[0].id, 'a1');
  } finally {
    if (origDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = origDataDir;
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('V2 HTTP E2E：4 路冷附件（web_search/file/surface/mcp_output）反查、精读与隐私物理清理', async (t) => {
  const ds = await startV4FakeDeepSeek(t);
  const hermes = await startV4FakeHermes(t);
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-v4-test',
      STRUCT_AUTO_EXTRACT: '0',
      GENUI_V2: '0',
    },
  });

  // 1. 快速模式联网搜索：URL/来源落入 blockAttachments(kind='web_search') + attachment_fts
  ds.state.fastToolsForNext = true;
  const evWeb = await sseEvents(await bot.chat({
    message: '帮我查一下京都岚山私汤温泉旅馆官网',
    model: 'deepseek-flash',
    useSearch: true,
    recall: false,
  }));
  const webSid = evWeb.find((e) => e.type === 'session').sessionId;
  const dataDir = join(bot.home, 'data');
  const webDetailDir = join(dataDir, 'details', webSid);
  assert.ok(fs.existsSync(webDetailDir) && fs.readdirSync(webDetailDir).some((f) => f.endsWith('.json')),
    '快速模式联网搜索结果应落盘为独立外部冷附件 JSON');

  // 通过 /api/memory/attachments/search 反查未写入正文的来源标题「岚山花传抄官方预约页」并精读
  const webAttSearch = await (await fetch(
    `${bot.base}/api/memory/attachments/search?q=${encodeURIComponent('岚山花传抄官方预约页')}&kind=web_search`,
    { headers: bot.headers },
  )).json();
  assert.equal(webAttSearch.ok, true);
  assert.ok(webAttSearch.hits.some((h) => h.sessionId === webSid && h.kind === 'web_search'), 'attachment_fts 应命中 web_search 附件');
  const webAttId = webAttSearch.hits[0].attachmentId;
  const webAttRead = await (await fetch(
    `${bot.base}/api/memory/attachments/${webAttId}?focus=${encodeURIComponent('岚山花传抄')}`,
    { headers: bot.headers },
  )).json();
  assert.equal(webAttRead.ok, true);
  assert.match(webAttRead.text, /https:\/\/example\.jp\/kadensho-secret-url/);

  // 2. 深度模式：同时验证文本文件附件(t0→t1 重绑)、工作台 surface 附件、以及异步拉取 Hermes MCP role='tool' 原始输出
  const evDeep = await sseEvents(await bot.chat({
    message: '用 MCP 查一下订单表里的异常记录并结合附件排查',
    model: 'deepseek-flash',
    deep: true,
    recall: false,
    files: [{ name: 'incident-spec.md', textContent: '故障排查手册：遇到 ORD_99421 请核对华东大区对账脚本 ATTACHMENT_TOKEN_88。' }],
  }));
  const deepSid = evDeep.find((e) => e.type === 'session').sessionId;
  const deepAid = evDeep.find((e) => e.type === 'end')?.assistantId;
  assert.ok(deepSid && deepAid);

  const deepDetailDir = join(dataDir, 'details', deepSid);
  const deadline = Date.now() + 3000;
  let deepFiles = [];
  while (Date.now() < deadline) {
    if (fs.existsSync(deepDetailDir)) {
      deepFiles = fs.readdirSync(deepDetailDir).filter((f) => f.endsWith('.json'));
      if (deepFiles.length >= 3) break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(deepFiles.length >= 3, `应同时归档 file / surface / mcp_output 三路冷附件，实际：${deepFiles.join(',')}`);

  // 校验 3 路冷附件全部挂在最终配对的 blockId = deepAid 上，且均可通过 /api/memory/attachments/search 命中
  const tlDeep = await (await fetch(`${bot.base}/api/memory/timeline?sessionId=${deepSid}`, { headers: bot.headers })).json();
  assert.equal(tlDeep.ok, true);
  const deepEntry = tlDeep.entries.find((e) => e.blockId === deepAid);
  assert.ok(deepEntry && deepEntry.attachments.length >= 3, `时间线 Block 应内嵌 >=3 个附件指针，实际：${JSON.stringify(deepEntry)}`);
  const kinds = new Set(deepEntry.attachments.map((a) => a.kind));
  assert.ok(kinds.has('file') && kinds.has('surface') && kinds.has('mcp_output'), `应覆盖 file/surface/mcp_output，实际：${[...kinds]}`);

  const sfAtt = await (await fetch(
    `${bot.base}/api/memory/attachments/search?q=${encodeURIComponent('SURFACE_DATA_MARKER_55')}&kind=surface`,
    { headers: bot.headers },
  )).json();
  assert.ok(sfAtt.hits.some((h) => h.sessionId === deepSid), 'surface 附件应可检索到 SURFACE_DATA_MARKER_55');

  const mcpAtt = await (await fetch(
    `${bot.base}/api/memory/attachments/search?q=${encodeURIComponent('MCP_RAW_SECRET_TOKEN_77')}&kind=mcp_output`,
    { headers: bot.headers },
  )).json();
  assert.ok(mcpAtt.hits.some((h) => h.sessionId === deepSid), 'mcp_output 附件应可检索到 MCP_RAW_SECRET_TOKEN_77');

  const fileAtt = await (await fetch(
    `${bot.base}/api/memory/attachments/search?q=${encodeURIComponent('ATTACHMENT_TOKEN_88')}&kind=file`,
    { headers: bot.headers },
  )).json();
  assert.ok(fileAtt.hits.some((h) => h.sessionId === deepSid && h.blockId === deepAid), 'file 附件应已完成 pending u→a 重绑并可检索');

  // 3. 隐私物理清理：DELETE 会话后，磁盘 details/<sid>、blocks、blockAttachments 全部清零，读旧附件返回 404
  const mcpAttId = mcpAtt.hits[0].attachmentId;
  const delRes = await fetch(`${bot.base}/api/sessions/${deepSid}`, { method: 'DELETE', headers: bot.headers });
  assert.equal(delRes.status, 200);
  assert.equal(fs.existsSync(deepDetailDir), false, '删除会话后磁盘 details/<sid> 目录必须物理清除');
  const readAfterDel = await fetch(`${bot.base}/api/memory/attachments/${mcpAttId}`, { headers: bot.headers });
  assert.equal(readAfterDel.status, 404, '删除会话后旧附件 ID 必须返回 404');
});

test('V2 逃生口回归：超长 Q↔A 截断契约 + 5 统一只读接口无损读全 + 防递归归档 + Hermes Python 插件 5 工具直通', async (t) => {
  const longTailMarker = 'LONG_PLAN_TAIL_MARKER_8848';
  const longAnswerText = `完整规划正文开始：\n${'方案细则第X项数据记录_0123456789。'.repeat(420)}\n最终附录：${longTailMarker}`;
  let capturedPrompts = [];

  const dsServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    capturedPrompts.push(msgs.map((m) => `${m.role}:${typeof m.content === 'string' ? m.content : ''}`).join('\n'));

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const reply = String(lastUser).includes('ESC_SEED_MARKER')
      ? longAnswerText
      : '已收到查询。';
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  dsServer.listen(0, '127.0.0.1');
  await once(dsServer, 'listening');
  t.after(() => {
    dsServer.close();
    dsServer.closeAllConnections();
  });

  // Fake Hermes：本轮调用只读记忆逃生工具 memory_read_block + 真实 MCP 工具 mcp_erp__check
  const hermesServer = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url.includes('/api/sessions/') && req.url.includes('/messages')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 1, role: 'user', content: '核对一下历史长方案并查 ERP' },
          {
            id: 2,
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c_mem', function: { name: 'memory_read_block', arguments: '{"blockId":"fake","offset":0}' } },
              { id: 'c_erp', function: { name: 'mcp_erp__check', arguments: '{"k":"v"}' } },
            ],
          },
          { id: 3, role: 'tool', tool_call_id: 'c_mem', tool_name: 'memory_read_block', content: '{"ok":true,"text":"SHOULD_NOT_REARCHIVE_999"}' },
          { id: 4, role: 'tool', tool_call_id: 'c_erp', tool_name: 'mcp_erp__check', content: `ERP_LONG_RESULT_${'A'.repeat(1800)}_END_MARKER_77` },
          { id: 5, role: 'assistant', content: '已完成核对。', finish_reason: 'stop' },
        ],
      }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ tool: 'memory_read_block', toolCallId: 'c_mem', label: '读取历史块', status: 'running' })}\n\n`);
    res.write(`data: ${JSON.stringify({ tool: 'memory_read_block', toolCallId: 'c_mem', status: 'completed' })}\n\n`);
    res.write(`data: ${JSON.stringify({ tool: 'mcp_erp__check', toolCallId: 'c_erp', label: '查询 ERP', status: 'running' })}\n\n`);
    res.write(`data: ${JSON.stringify({ tool: 'mcp_erp__check', toolCallId: 'c_erp', status: 'completed' })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '已完成核对。' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  hermesServer.listen(0, '127.0.0.1');
  await once(hermesServer, 'listening');
  t.after(() => {
    hermesServer.close();
    hermesServer.closeAllConnections();
  });

  const bot = await startChatbot(t, {
    hermesUrl: `http://127.0.0.1:${hermesServer.address().port}`,
    env: {
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${dsServer.address().port}`,
      DEEPSEEK_API_KEY: 'sk-v4-esc',
      STRUCT_AUTO_EXTRACT: '0',
    },
  });

  // 1. 写入包含超长 10,000+ 字回复的历史会话
  const seedEvts = await sseEvents(await bot.chat({
    message: 'ESC_SEED_MARKER 请输出完整的跨城迁徙方案细则',
    model: 'deepseek-flash',
    recall: false,
  }));
  const sidLong = seedEvts.find((e) => e.type === 'session').sessionId;
  const aidLong = seedEvts.find((e) => e.type === 'end').assistantId;
  assert.ok(sidLong && aidLong);

  // 2. 新会话默认自动常开追问 → 触发截断并在 7 字段 JSON 信封标明 truncated="a" 与 fetch.truncatedBlock
  capturedPrompts = [];
  const qEvts = await sseEvents(await bot.chat({
    message: 'ESC_SEED_MARKER 跨城迁徙方案细则里最终附录写了什么',
    model: 'deepseek-flash',
  }));
  const qRecall = qEvts.find((e) => e.type === 'recall');
  assert.ok(qRecall && qRecall.items.some((x) => x.sessionId === sidLong), '默认常开应自动命中历史会话');
  const sentPrompt = capturedPrompts[capturedPrompts.length - 1] || '';
  const mEnv = sentPrompt.match(/\[MEMORY_CONTEXT\]\n([\s\S]+?)\n\[\/MEMORY_CONTEXT\]/);
  assert.ok(mEnv, '应输出 [MEMORY_CONTEXT] JSON 信封');
  const envObj = JSON.parse(mEnv[1]);
  assert.equal(envObj.fetch?.truncatedBlock, 'memory_read_block(blockId)');
  assert.equal(envObj.fetch?.attachment, 'memory_read_attachment(attachmentId)');
  const hitBlk = envObj.blocks.find((b) => b.blockId === aidLong);
  assert.ok(hitBlk, '信封应包含命中的超长块');
  assert.equal(hitBlk.truncated, 'a', '超长回答被截断时必须标注 truncated="a"');

  // 3. 鉴权校验 + /api/memory/timeline + /api/memory/blocks/:blockId 分页无损拼回 100% 原文 + match 全文扫描
  const unauth = await fetch(`${bot.base}/api/memory/blocks/${aidLong}`);
  assert.equal(unauth.status, 401, '未带令牌访问记忆逃生接口必须 401');
  const notFound = await fetch(`${bot.base}/api/memory/blocks/no_such_block_id`, { headers: bot.headers });
  assert.equal(notFound.status, 404);

  const tlRes = await (await fetch(`${bot.base}/api/memory/timeline?sessionId=${sidLong}`, { headers: bot.headers })).json();
  assert.equal(tlRes.ok, true);
  assert.equal(tlRes.entries.length, 1);
  assert.equal(tlRes.entries[0].blockId, aidLong);

  let fullAssistant = '';
  let off = 0;
  let pageCount = 0;
  for (;;) {
    const page = await (await fetch(
      `${bot.base}/api/memory/blocks/${aidLong}?part=assistant&offset=${off}&limit=3500`,
      { headers: bot.headers },
    )).json();
    assert.equal(page.ok, true);
    fullAssistant += page.text.slice(page.text.indexOf('\n') + 1);
    pageCount += 1;
    if (!page.hasMore) break;
    assert.ok(typeof page.nextOffset === 'number' && page.nextOffset > off);
    off = page.nextOffset;
    assert.ok(pageCount < 10);
  }
  assert.ok(pageCount >= 3, `应分页多次拉取，实际 ${pageCount} 页`);
  assert.equal(fullAssistant, longAnswerText, '分页读取拼接后必须与完整 10K+ 原文 100% 逐字一致');

  const matchRes = await (await fetch(
    `${bot.base}/api/memory/blocks/${aidLong}?part=assistant&match=${encodeURIComponent(longTailMarker)}`,
    { headers: bot.headers },
  )).json();
  assert.equal(matchRes.ok, true);
  assert.equal(matchRes.verifiedFull, true);
  assert.equal(matchRes.totalMatches, 1);

  // 4. 深度模式防递归归档：memory_read_block 不得入 blockAttachments，真实 MCP 工具应正常归档且支持分页读全
  const deepEvts = await sseEvents(await bot.chat({
    message: '核对一下历史长方案并查 ERP',
    model: 'deepseek-flash',
    deep: true,
    recall: false,
  }));
  const sidDeep = deepEvts.find((e) => e.type === 'session').sessionId;
  const aidDeep = deepEvts.find((e) => e.type === 'end').assistantId;
  const deepDetDir = join(bot.home, 'data', 'details', sidDeep);
  const deadline = Date.now() + 4000;
  let detFiles = [];
  while (Date.now() < deadline) {
    if (fs.existsSync(deepDetDir)) {
      detFiles = fs.readdirSync(deepDetDir).filter((f) => f.endsWith('.json'));
      if (detFiles.length) break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.equal(detFiles.length, 1, `仅真实 MCP 工具应归档（跳过 memory_read_block），实际文件：${detFiles.join(',')}`);
  const detContent = fs.readFileSync(join(deepDetDir, detFiles[0]), 'utf8');
  assert.ok(!detContent.includes('SHOULD_NOT_REARCHIVE_999'), 'memory_read_block 输出严禁二次归档');
  assert.match(detContent, /ERP_LONG_RESULT_/);

  const deepTl = await (await fetch(`${bot.base}/api/memory/timeline?sessionId=${sidDeep}`, { headers: bot.headers })).json();
  const attachmentId = deepTl.entries.find((e) => e.blockId === aidDeep)?.attachments?.[0]?.attachmentId;
  assert.ok(attachmentId, '时间线目录应暴露关联 attachmentId');

  // 分页读取冷附件
  let fullAtt = '';
  let aOff = 0;
  let aPages = 0;
  for (;;) {
    const ap = await (await fetch(
      `${bot.base}/api/memory/attachments/${attachmentId}?offset=${aOff}&limit=600`,
      { headers: bot.headers },
    )).json();
    assert.equal(ap.ok, true);
    fullAtt += ap.text.slice(ap.text.indexOf('\n') + 1);
    aPages += 1;
    if (!ap.hasMore) break;
    aOff = ap.nextOffset;
    assert.ok(aPages < 10);
  }
  assert.ok(aPages >= 3);
  assert.match(fullAtt, /ERP_LONG_RESULT_/);
  assert.match(fullAtt, /_END_MARKER_77/);

  // 5. Hermes Python 插件 5 工具直通验证（如本机有 python/python3）
  const pyBin = spawnSync('python', ['--version'], { encoding: 'utf8' }).status === 0
    ? 'python'
    : (spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0 ? 'python3' : null);
  if (pyBin) {
    const pyCode = [
      'import importlib.util, json, sys',
      'spec = importlib.util.spec_from_file_location("workbot_memory", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'assert mod._check_available() is True',
      'r_search = json.loads(mod.handle_search({"query": "ESC_SEED_MARKER", "limit": 5}))',
      'assert isinstance(r_search.get("blocks"), list) and len(r_search["blocks"]) >= 1',
      'r_tl = json.loads(mod.handle_timeline({"sessionId": sys.argv[2], "limit": 10}))',
      'assert r_tl["ok"] is True and len(r_tl["entries"]) >= 1',
      'r_blk = json.loads(mod.handle_read_block({"blockId": sys.argv[3], "offset": 0, "limit": 3500, "part": "assistant"}))',
      'assert r_blk["ok"] is True and r_blk["hasMore"] is True and r_blk["nextOffset"] == 3500',
      'r_att_s = json.loads(mod.handle_search_attachments({"query": "ERP_LONG_RESULT", "limit": 5}))',
      'assert r_att_s["ok"] is True and len(r_att_s["hits"]) >= 1',
      'r_att = json.loads(mod.handle_read_attachment({"attachmentId": sys.argv[4], "offset": 0, "limit": 600}))',
      'assert r_att["ok"] is True and r_att["hasMore"] is True',
      'print("PY_PLUGIN_5_TOOLS_OK")',
    ].join('\n');
    const pluginPath = join(process.cwd(), 'plugins', 'workbot-memory', '__init__.py');
    const pyRes = spawnSync(pyBin, ['-c', pyCode, pluginPath, sidLong, aidLong, attachmentId], {
      encoding: 'utf8',
      env: { ...process.env, WORKBOT_URL: bot.base, WORKBOT_TOKEN: TOKEN },
    });
    assert.equal(pyRes.status, 0, `Python 插件冒烟失败：${pyRes.stderr || pyRes.stdout}`);
    assert.match(pyRes.stdout, /PY_PLUGIN_5_TOOLS_OK/);
  }
});
