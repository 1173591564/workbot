/**
 * Retrieval v4 回归套件（Session → Block(Q↔A) → Slices[] + ExternalDetails[]）：
 *   1. Block 确定性三阶段生命周期（U 待回复 → (U,A1) → 重生成 (U,A2) → 切回 A1），校验 searchChunks.blockId 跟踪活跃分支且绝不抹掉已有向量；
 *   2. 同 Block 多切片归并去重 + turnIndex 确定性同场邻块展开（不再靠下标猜测）；
 *   3. Tier 3 外部细节冷库全 4 路写入：
 *      - 快速模式联网搜索 tools/annotations；
 *      - 深度模式文本附件（t0 挂 U → t1 自动重绑至 A）；
 *      - GenUI 工作台 surface 创建与补丁（激活 kind='surface' 槽位）；
 *      - Hermes /api/sessions/:id/messages 返回 role='tool' MCP 原始输出 + 图书管理员 read_detail 懒加载与 [非实时] 标签；
 *   4. 隐私清理零孤儿：truncatePathFrom 回退与 DELETE 会话同步删除 blockDetails 行与磁盘 data/details/ 物理 JSON 文件；
 *   5. L1 画像 sourceBlockId 精确指针下钻 + SQLite / ORM_ENGINE=file 双引擎同构。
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
import { sseEvents, startChatbot, streamText, TOKEN } from './helpers.mjs';

async function startV4FakeDeepSeek(t) {
  const state = {
    mainRequests: [],
    agenticRequests: [],
    fastToolsForNext: false,
    agenticAbstainNext: false,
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

    const sysText = String(body.messages?.[0]?.content || '');
    const isProfileExtract = body.stream === false && sysText.includes('跨会话用户长期画像提炼引擎');
    const isAgentic = body.stream === false && Array.isArray(body.tools) && body.tools.some((x) => x.type === 'function');

    if (isProfileExtract) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: JSON.stringify({
              add: [{ category: 'equipment', fact: '主力录音麦克风是 Shure SM7B 动圈麦' }],
              update: [],
              remove: [],
            }),
          },
        }],
        usage: { prompt_tokens: 180, completion_tokens: 45, total_tokens: 225 },
      }));
      return;
    }

    if (isAgentic) {
      state.agenticRequests.push(body);
      const toolMsgs = (body.messages || []).filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'tc_v4_s1',
                type: 'function',
                function: {
                  name: 'search_history',
                  arguments: JSON.stringify({
                    query: state.agenticAbstainNext ? '火星独角兽 采购' : '订单 MCP 数据库 查询',
                    role: 'all',
                    limit: 6,
                  }),
                },
              }],
            },
          }],
        }));
        return;
      }
      if (state.agenticAbstainNext) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: JSON.stringify({ selected: [], noEvidence: true }),
            },
          }],
        }));
        return;
      }
      if (toolMsgs.length === 1) {
        const sidMatch = String(toolMsgs[0].content || '').match(/sessionId=([\w-]+)/);
        const sid = sidMatch ? sidMatch[1] : '';
        if (sid) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'tc_v4_r1',
                  type: 'function',
                  function: { name: 'read_session', arguments: JSON.stringify({ sessionId: sid, focus: 'MCP' }) },
                }],
              },
            }],
          }));
          return;
        }
      }
      if (toolMsgs.length === 2) {
        // 从 read_session 返回的 [外部细节指针: detailId=...] 中挑出 mcp_tool 细节并调用 read_detail
        const m = String(toolMsgs[1].content || '').match(/detailId=([\w-]+) \| blockId=[\w-]+ \| mcp_tool/);
        const detId = m ? m[1] : '';
        if (detId) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'tc_v4_d1',
                  type: 'function',
                  function: { name: 'read_detail', arguments: JSON.stringify({ detailId: detId, focus: 'ORD_99421' }) },
                }],
              },
            }],
          }));
          return;
        }
      }
      const sidMatch = String(toolMsgs[0]?.content || '').match(/sessionId=([\w-]+)/);
      const detMatch = String(toolMsgs[1]?.content || '').match(/detailId=([\w-]+) \| blockId=[\w-]+ \| mcp_tool/);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify({
              selected: sidMatch ? [{ sessionId: sidMatch[1], detailIds: detMatch ? [detMatch[1]] : [], focus: 'ORD_99421' }] : [],
              noEvidence: !sidMatch,
            }),
          },
        }],
      }));
      return;
    }

    // 主聊天流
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
    // 推送工具进度事件 + 最终回复正文（仅在首轮排查/巡检请求时附带轻量 surface 工作台）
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

test('V4 单元：Block 三阶段生命周期（待回复→配对→重生成→切回分支）同步 blockId 且零抹除向量', async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'workbot-v4-unit-'));
  const origDataDir = process.env.DATA_DIR;
  try {
    process.env.DATA_DIR = tmpDir;
    const { openSqliteEngine } = await import('../lib/orm/sqlite-engine.js');
    const { openFileEngine } = await import('../lib/orm/file-engine.js');
    const { runMigrations } = await import('../lib/orm/migrations.js');
    const { SCHEMA_VERSION } = await import('../lib/orm/schema.js');
    const { computeSessionBlocks } = await import('../lib/block-store.js');

    // 验证 SQLite 与 File 引擎双双幂等升到 SCHEMA_VERSION=6
    const fdb = openFileEngine(join(tmpDir, 'file-db'));
    assert.equal(runMigrations(fdb), SCHEMA_VERSION);

    // 验证真实 v5 老库升级到 v6：不炸 no such column: blockId，且已有向量与画像行零丢失
    if (process.env.ORM_ENGINE !== 'file') {
      const { createRequire } = await import('node:module');
      const req = createRequire(import.meta.url);
      const sqlite = req('node:sqlite');
      const v5Dir = join(tmpDir, 'v5-upgrade');
      const sdb = openSqliteEngine(v5Dir, sqlite);
      try {
        sdb.exec(`
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
          CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, model TEXT, createdAt INTEGER, updatedAt INTEGER, leafId TEXT, hermesId TEXT, hermesGen INTEGER, deepSeedPending INTEGER);
          CREATE TABLE searchChunks (id TEXT PRIMARY KEY, sessionId TEXT, nodeId TEXT, kind TEXT, role TEXT, title TEXT, section TEXT, chunkIndex INTEGER, sourceCreatedAt INTEGER, isActive INTEGER, content TEXT, tokens TEXT, contentHash TEXT, vec BLOB, vecModel TEXT, vecDim INTEGER, vecCodec TEXT, vecScale REAL, updatedAt INTEGER);
          CREATE TABLE userProfileFacts (id TEXT PRIMARY KEY, category TEXT, fact TEXT, sourceSessionId TEXT, pinned INTEGER, confidence REAL, vec BLOB, vecModel TEXT, vecDim INTEGER, vecCodec TEXT, vecScale REAL, createdAt INTEGER, updatedAt INTEGER);
          INSERT INTO meta(key, value) VALUES ('schema_version', '5');
          INSERT INTO sessions(id, title, model, createdAt, updatedAt, leafId) VALUES ('s-old', '老库会话', 'deepseek-flash', 1000, 1000, 'a1');
          INSERT INTO searchChunks(id, sessionId, nodeId, kind, role, title, section, chunkIndex, sourceCreatedAt, isActive, content, tokens, contentHash, vec, vecModel, vecDim, vecCodec, vecScale, updatedAt)
            VALUES ('s-old:msg:a1:0', 's-old', 'a1', 'message', 'assistant', '老库会话', '', 0, 1000, 1, '老向量内容', '老 向 量', 'h1', X'01020304', 'm1', 4, 'i8', 0.1, 1000);
          INSERT INTO userProfileFacts(id, category, fact, sourceSessionId, pinned, confidence, createdAt, updatedAt)
            VALUES ('pf-old', 'preference', '喜欢浓缩咖啡', 's-old', 1, 0.9, 1000, 1000);
        `);
        assert.equal(runMigrations(sdb), SCHEMA_VERSION);
        assert.equal(runMigrations(sdb), SCHEMA_VERSION);
        const oldChunk = sdb.get('searchChunks', { id: 's-old:msg:a1:0' });
        assert.ok(oldChunk && oldChunk.vec, 'v5 → v6 迁移必须零损耗保留已有向量 BLOB');
        const oldFact = sdb.get('userProfileFacts', { id: 'pf-old' });
        assert.equal(oldFact?.fact, '喜欢浓缩咖啡');
        assert.equal(oldFact?.sourceBlockId ?? null, null);
      } finally {
        sdb.close();
      }
      const freshDb = openSqliteEngine(join(tmpDir, 'sqlite-db'), sqlite);
      try {
        assert.equal(runMigrations(freshDb), SCHEMA_VERSION);
        assert.equal(runMigrations(freshDb), SCHEMA_VERSION);
      } finally {
        freshDb.close();
      }
    }
    assert.ok(SCHEMA_VERSION >= 6, `SCHEMA_VERSION 应 >= 6，实际 ${SCHEMA_VERSION}`);

    // 验证同一 Q 挂两个重生成回答 A1/A2 时的确定性 Block 投影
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
    assert.equal(pA2.activeBlocks[0].turnIndex, 0);

    // 切回分支 A1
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

test('V4 HTTP E2E：4 路 Tier 3 外部细节冷库、read_detail 懒加载、sourceBlockId 精准下钻与隐私物理清理', async (t) => {
  const ds = await startV4FakeDeepSeek(t);
  const hermes = await startV4FakeHermes(t);
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-v4-test',
      AGENTIC_RECALL: '1',
      PROFILE_AUTO_EXTRACT: '0',
      GENUI_V2: '0',
    },
  });

  // 1. 快速模式联网搜索：URL/来源进 Tier 3 冷库，不淹没向量库，且写入极短回执切片可被 Stage 0 召回
  ds.state.fastToolsForNext = true;
  const evWeb = await sseEvents(await bot.chat({
    message: '帮我查一下京都岚山私汤温泉旅馆官网',
    model: 'deepseek-flash',
    useSearch: true,
  }));
  const webSid = evWeb.find((e) => e.type === 'session').sessionId;
  const dataDir = join(bot.home, 'data');
  const webDetailDir = join(dataDir, 'details', webSid);
  assert.ok(fs.existsSync(webDetailDir) && fs.readdirSync(webDetailDir).some((f) => f.endsWith('.json')),
    '快速模式联网搜索结果应落盘为独立外部 JSON 冷文件');

  // 跨会话检索该官网标题（正文里并未写出“岚山花传抄官方预约页”，靠 detail_meta 回执切片命中！）
  const beforeWebRec = ds.state.mainRequests.length;
  await sseEvents(await bot.chat({
    message: '上次你查到的岚山花传抄官方预约页是哪家？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const webRecPrompt = JSON.stringify(ds.state.mainRequests[beforeWebRec]?.messages || []);
  assert.match(webRecPrompt, /岚山花传抄官方预约页/, 'detail_meta 极短回执切片应支持检索到未写入正文的工具来源标题');
  assert.match(webRecPrompt, /非实时/, '工具回执命中时应带非实时历史快照标注');

  // 2. 深度模式：同时验证文本附件(t0→t1 重绑)、工作台 surface 索引、以及异步拉取 Hermes MCP role='tool' 原始输出
  const evDeep = await sseEvents(await bot.chat({
    message: '用 MCP 查一下订单表里的异常记录并结合附件排查',
    model: 'deepseek-flash',
    deep: true,
    files: [{ name: 'incident-spec.md', textContent: '故障排查手册：遇到 ORD_99421 请核对华东大区对账脚本 ATTACHMENT_TOKEN_88。' }],
  }));
  const deepSid = evDeep.find((e) => e.type === 'session').sessionId;
  const deepAid = evDeep.find((e) => e.type === 'end')?.assistantId;
  assert.ok(deepSid && deepAid);

  // 等待异步 archiveHermesTurnDetails 落盘（最多 2s）
  const deepDetailDir = join(dataDir, 'details', deepSid);
  const deadline = Date.now() + 2500;
  let deepFiles = [];
  while (Date.now() < deadline) {
    if (fs.existsSync(deepDetailDir)) {
      deepFiles = fs.readdirSync(deepDetailDir).filter((f) => f.endsWith('.json'));
      if (deepFiles.some((f) => f.startsWith('dt-ht-')) && deepFiles.some((f) => f.startsWith('dt-sf-'))) break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(deepFiles.length >= 3, `应同时归档附件、工作台 surface 与 Hermes MCP 工具冷细节，实际：${deepFiles.join(',')}`);

  // 验证工作台 surface 槽位已激活并可通过 /api/search 搜到
  const sfSearch = await (await fetch(`${bot.base}/api/search?q=${encodeURIComponent('SURFACE_DATA_MARKER_55')}`, { headers: bot.headers })).json();
  assert.ok(sfSearch.hits.some((h) => h.kind === 'surface' && h.sessionId === deepSid), '工作台数据应激活 kind=surface 槽位可检索');

  // 3. 图书管理员三工具连招（search_history → read_session → read_detail）懒加载 MCP 原始输出 ORD_99421 / MCP_RAW_SECRET_TOKEN_77
  const beforeMcpMain = ds.state.mainRequests.length;
  const mcpEvts = await sseEvents(await bot.chat({
    message: '帮我汇总一下之前用 MCP 查到的异常订单细节，总共有几条？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const traces = mcpEvts.filter((e) => e.type === 'recall_trace').map((e) => e.step);
  assert.ok(traces.some((st) => st.tool === 'read_detail'), `图书管理员应触发 read_detail 懒加载外部 MCP 输出，实际 trace=${JSON.stringify(traces)}`);
  const mcpMainPrompt = JSON.stringify(ds.state.mainRequests[beforeMcpMain]?.messages || []);
  assert.match(mcpMainPrompt, /MCP_RAW_SECRET_TOKEN_77/, 'read_detail 选中的外部 MCP 原始返回应完整呈给主模型');
  assert.match(mcpMainPrompt, /历史外部细节快照.*非实时/, '外部细节注入主模型必须携带非实时历史快照标头');

  // 4. L1 画像 sourceBlockId 精确指针：提炼画像后应写入 sourceBlockId 并在推荐问句中精准下钻
  const evMic = await sseEvents(await bot.chat({
    message: '第一轮先随便聊聊天气，今天晴朗',
    model: 'deepseek-flash',
  }));
  const micSid = evMic.find((e) => e.type === 'session').sessionId;
  const evMic2 = await sseEvents(await bot.chat({
    sessionId: micSid,
    message: '我录音室主力麦克风是 Shure SM7B 动圈麦，配 Cloudlifter 话放 BLOCK_EXACT_MARKER_66',
    model: 'deepseek-flash',
  }));
  const micBlock2 = evMic2.find((e) => e.type === 'end')?.assistantId;
  assert.ok(micBlock2);
  const exMic = await (await fetch(`${bot.base}/api/profile/extract`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ sessionId: micSid }),
  })).json();
  assert.equal(exMic.ok, true);
  const micFact = exMic.facts.find((f) => f.fact.includes('Shure SM7B'));
  assert.equal(micFact?.sourceBlockId, micBlock2, '画像提炼应精确记录 sourceBlockId 指向对应 Q↔A Block');

  const beforeMicRec = ds.state.mainRequests.length;
  await sseEvents(await bot.chat({
    message: '给我的 Shure SM7B 麦克风配什么桌面悬臂支架？',
    model: 'deepseek-flash',
  }));
  const micRecPrompt = JSON.stringify(ds.state.mainRequests[beforeMicRec]?.messages || []);
  assert.match(micRecPrompt, /BLOCK_EXACT_MARKER_66/, '日常聊天命中带 sourceBlockId 的画像卡时应精准带出该 Block 原话');

  // 5. 隐私清理零孤儿：删除会话后，磁盘 data/details/<sid>/ 目录必须一并物理删除
  assert.ok(fs.existsSync(deepDetailDir));
  const delRes = await fetch(`${bot.base}/api/sessions/${deepSid}`, { method: 'DELETE', headers: bot.headers });
  assert.equal(delRes.status, 200);
  assert.equal(fs.existsSync(deepDetailDir), false, '删除会话后必须物理清理 data/details/<sessionId>/ 目录不留隐私孤儿');
});

test('V4 收敛回归：noEvidence 禁降级双跑、归档工作台不复活、画像导出导入幂等与崩溃恢复工具归档', async (t) => {
  const ds = await startV4FakeDeepSeek(t);
  const hermes = await startV4FakeHermes(t);
  const bot = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-v4-conv',
      AGENTIC_RECALL: '1',
      PROFILE_AUTO_EXTRACT: '0',
      GENUI_V2: '0',
    },
  });

  // 1. 图书管理员明确 noEvidence=true：严禁落回 Stage 0 倒灌诱饵会话，也严禁二次拉起 Agentic
  // 注：shouldUseAgenticRecall 要求至少 2 个其他历史会话才启用多步检索
  await sseEvents(await bot.chat({
    message: '今天看了一部科幻片里提到了火星独角兽 DECOY_NOISE_MARKER_11，挺逗的',
    model: 'deepseek-flash',
  }));
  await sseEvents(await bot.chat({
    message: '周末去公园散步，顺便喝了一杯冰美式',
    model: 'deepseek-flash',
  }));
  ds.state.agenticAbstainNext = true;
  const beforeAg = ds.state.agenticRequests.length;
  const beforeMain = ds.state.mainRequests.length;
  const absEvts = await sseEvents(await bot.chat({
    message: '我之前一共买了多少只火星独角兽？',
    model: 'deepseek-flash',
    recall: true,
  }));
  ds.state.agenticAbstainNext = false;
  assert.equal(ds.state.agenticRequests.length - beforeAg, 2, 'Agentic 拒答后绝不能被 Stage 0 再次拉起第二轮');
  assert.equal(absEvts.some((e) => e.type === 'recall' && (e.items || []).length > 0), false, 'noEvidence=true 时不应发送非空 recall 项');
  const absMainPrompt = JSON.stringify(ds.state.mainRequests[beforeMain]?.messages || []);
  assert.doesNotMatch(absMainPrompt, /DECOY_NOISE_MARKER_11/, 'noEvidence=true 后严禁由 Stage 0 倒灌粗排诱饵噪声');

  // 2. 归档工作台在同会话再次切分支/发新轮次后必须保持 isActive=0（不被 syncSessionBranchActive 误复活）
  const evSf = await sseEvents(await bot.chat({
    message: '开一个巡检工作台并检查订单',
    model: 'deepseek-flash',
    deep: true,
  }));
  const sfSid = evSf.find((e) => e.type === 'session').sessionId;
  const sfUid = evSf.find((e) => e.type === 'user').id;
  const sfId = evSf.find((e) => e.type === 'end')?.surfaceId;
  assert.ok(sfSid && sfUid && sfId);
  const searchBeforeArchive = await (await fetch(`${bot.base}/api/search?q=${encodeURIComponent('SURFACE_DATA_MARKER_55')}`, { headers: bot.headers })).json();
  assert.ok(searchBeforeArchive.hits.some((h) => h.kind === 'surface' && h.sessionId === sfSid), '活跃工作台应可检索');

  // 通过回退归档旧代际工作台，再在同会话追加新轮次触发 setLeaf + syncSessionBranchActive
  const rwRes = await bot.rewind(sfSid, sfUid);
  assert.equal(rwRes.status, 200);
  const sfAfterRw = await bot.surface(sfId);
  assert.equal(sfAfterRw.surface?.status, 'archived', '回退后旧工作台应已归档');
  await sseEvents(await bot.chat({
    sessionId: sfSid,
    message: '归档后再随便聊一句触发 setLeaf 与 syncSessionBranchActive',
    model: 'deepseek-flash',
    deep: true,
  }));
  const searchAfterArchive = await (await fetch(`${bot.base}/api/search?q=${encodeURIComponent('SURFACE_DATA_MARKER_55')}`, { headers: bot.headers })).json();
  assert.equal(
    searchAfterArchive.hits.some((h) => h.kind === 'surface' && h.sessionId === sfSid),
    false,
    '已归档工作台在后续 setLeaf 后必须保持 isActive=0，不得复活进入搜索结果',
  );

  // 3. L1 长期用户画像随 /api/export 导出并在全新实例 /api/import 中幂等恢复（含 pinned 与 sourceBlockId）
  const evProf = await sseEvents(await bot.chat({
    message: '我主力录音麦是 Shure SM7B，顺便记住这条',
    model: 'deepseek-flash',
  }));
  const profSid = evProf.find((e) => e.type === 'session').sessionId;
  const profBid = evProf.find((e) => e.type === 'end')?.assistantId;
  assert.ok(profSid && profBid);
  const addPinnedRes = await fetch(`${bot.base}/api/profile`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ category: 'constraint', fact: '回复一律用中文并给结论', pinned: true }),
  });
  assert.equal(addPinnedRes.status, 201);
  const exProf = await (await fetch(`${bot.base}/api/profile/extract`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ sessionId: profSid }),
  })).json();
  assert.equal(exProf.ok, true);

  const backup = await bot.exportAll();
  assert.ok(Array.isArray(backup.userProfileFacts) && backup.userProfileFacts.length >= 2, '导出备份必须包含 userProfileFacts');
  assert.ok(backup.userProfileFacts.some((f) => f.pinned === true && f.fact.includes('一律用中文')));
  assert.ok(backup.userProfileFacts.some((f) => f.sourceBlockId === profBid));

  const bot2 = await startChatbot(t, {
    hermesUrl: hermes.url,
    env: { DEEPSEEK_BASE_URL: ds.baseUrl, DEEPSEEK_API_KEY: 'sk-v4-conv2', PROFILE_AUTO_EXTRACT: '0' },
  });
  const imp1 = await bot2.importAll(backup);
  assert.ok(imp1.userProfileFacts && imp1.userProfileFacts.imported >= 2, `首次导入应恢复全部画像，实际：${JSON.stringify(imp1)}`);
  const prof2 = await (await fetch(`${bot2.base}/api/profile`, { headers: bot2.headers })).json();
  assert.ok(prof2.facts.some((f) => f.pinned === true && f.fact.includes('一律用中文')));
  assert.ok(prof2.facts.some((f) => f.sourceBlockId === profBid && f.sourceSessionId === profSid));

  const imp2 = await bot2.importAll(backup);
  assert.equal(imp2.userProfileFacts?.imported, 0, '重复导入同一备份不应产生重复画像');
  assert.ok((imp2.userProfileFacts?.skipped || 0) >= 2);

  // 4. 崩溃恢复路径（SIGKILL mid-run）补回回答时，顺手归档已拉回的 Hermes role='tool' MCP 输出
  let recoverReplyTs = 0;
  let holdRes = null;
  const hangHermes = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url?.includes('/api/sessions/') && req.url?.includes('/messages')) {
      const tsSec = Math.floor((recoverReplyTs || Date.now()) / 1000) + 2;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 1, role: 'user', content: '查一下 ERP 发票状态', timestamp: tsSec - 1 },
          {
            id: 2,
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_rec_1', function: { name: 'mcp_erp__fetch_invoice', arguments: '{"inv":"INV-88"}' } }],
            timestamp: tsSec,
          },
          {
            id: 3,
            role: 'tool',
            tool_call_id: 'call_rec_1',
            tool_name: 'mcp_erp__fetch_invoice',
            content: JSON.stringify({ invoice: 'INV-88', status: 'paid', marker: 'RECOVER_MCP_TOKEN_42' }),
            timestamp: tsSec,
          },
          { id: 4, role: 'assistant', content: '发票 INV-88 已结清。', finish_reason: 'stop', timestamp: tsSec + 1 },
        ],
      }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    // 模拟深度轮在途挂起，等待服务被 SIGKILL
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': keepalive\n\n');
    holdRes = res;
  });
  hangHermes.listen(0, '127.0.0.1');
  await once(hangHermes, 'listening');
  t.after(() => {
    try { holdRes?.end(); } catch { /* ignore */ }
    hangHermes.close();
    hangHermes.closeAllConnections();
  });

  const bot3 = await startChatbot(t, {
    hermesUrl: `http://127.0.0.1:${hangHermes.address().port}`,
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-v4-rec',
      DEEP_RECOVER_POLL_MS: '80',
      PROFILE_AUTO_EXTRACT: '0',
    },
  });
  recoverReplyTs = Date.now();
  const pendingReq = bot3.chat({ message: '查一下 ERP 发票状态', model: 'deepseek-flash', deep: true });
  // 等会话与 user 节点落盘后直接 SIGKILL 模拟进程崩掉
  let recSid = '';
  const waitSessDeadline = Date.now() + 4000;
  while (Date.now() < waitSessDeadline) {
    const list = await (await fetch(`${bot3.base}/api/sessions`, { headers: bot3.headers })).json();
    if (list.sessions?.length) {
      recSid = list.sessions[0].id;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(recSid, '在途深度会话应已落盘');
  await bot3.stop('SIGKILL');
  await pendingReq.catch(() => {});

  // 重启后自动从 Hermes 补回回答，并归档 role='tool' MCP 输出到 data/details/<recSid>/
  await bot3.start();
  const recDetailDir = join(bot3.home, 'data', 'details', recSid);
  const recDeadline = Date.now() + 6000;
  let recFiles = [];
  while (Date.now() < recDeadline) {
    if (fs.existsSync(recDetailDir)) {
      recFiles = fs.readdirSync(recDetailDir).filter((f) => f.startsWith('dt-ht-') && f.endsWith('.json'));
      if (recFiles.length) break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(recFiles.length >= 1, `崩溃恢复后应自动归档 Hermes MCP 工具冷细节，实际目录文件：${recFiles.join(',')}`);
  const recJson = fs.readFileSync(join(recDetailDir, recFiles[0]), 'utf8');
  assert.match(recJson, /RECOVER_MCP_TOKEN_42/, '崩溃恢复归档的冷细节 JSON 应包含完整 MCP 工具返回');
  const recSearch = await (await fetch(`${bot3.base}/api/search?q=${encodeURIComponent('RECOVER_MCP_TOKEN_42')}`, { headers: bot3.headers })).json();
  assert.ok(recSearch.hits.some((h) => h.sessionId === recSid), '崩溃恢复写入的 detail_meta 回执切片应可被搜索命中');
});

test('V4 逃生口回归：超长 Q↔A 截断提示 + /api/memory 分页无损读全 + 防递归归档 + Hermes Python 插件直通', async (t) => {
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
    const reply = String(lastUser).includes('请输出完整的跨城迁徙方案细则')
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

  // Fake Hermes：本轮调用了只读记忆逃生工具 memory_read_block + memory_list_session_blocks + 真实 MCP 工具 mcp_erp__check
  const capturedHermesPrompts = [];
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
              { id: 'c_list', function: { name: 'memory_list_session_blocks', arguments: '{"sessionId":"fake"}' } },
              { id: 'c_srch', function: { name: 'memory_search_details', arguments: '{"query":"fake"}' } },
              { id: 'c_erp', function: { name: 'mcp_erp__check', arguments: '{"k":"v"}' } },
            ],
          },
          { id: 3, role: 'tool', tool_call_id: 'c_mem', tool_name: 'memory_read_block', content: '{"ok":true,"text":"SHOULD_NOT_REARCHIVE_999"}' },
          { id: 31, role: 'tool', tool_call_id: 'c_list', tool_name: 'memory_list_session_blocks', content: '{"ok":true,"blocks":[{"blockId":"SHOULD_NOT_REARCHIVE_LIST_888"}]}' },
          { id: 32, role: 'tool', tool_call_id: 'c_srch', tool_name: 'memory_search_details', content: '{"ok":true,"hits":[{"detailId":"SHOULD_NOT_REARCHIVE_SRCH_777"}]}' },
          { id: 4, role: 'tool', tool_call_id: 'c_erp', tool_name: 'mcp_erp__check', content: `ERP_LONG_RESULT_${'A'.repeat(1800)}_END_MARKER_77` },
          { id: 5, role: 'assistant', content: '已完成核对。', finish_reason: 'stop' },
        ],
      }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const lastMsg = Array.isArray(parsed.messages) ? parsed.messages.at(-1)?.content : '';
      capturedHermesPrompts.push(typeof lastMsg === 'string' ? lastMsg : JSON.stringify(lastMsg || ''));
    } catch { /* ignore */ }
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
      PROFILE_AUTO_EXTRACT: '0',
      AGENTIC_RECALL: '0',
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

  // 2a. 快速模式（无工具）追问 → 保留截断提示与 blockId 链接，但绝不泄露 memory_read_block/memory_read_detail 工具文案
  capturedPrompts = [];
  const qEvts = await sseEvents(await bot.chat({
    message: 'ESC_SEED_MARKER 跨城迁徙方案细则里最终附录写了什么',
    model: 'deepseek-flash',
  }));
  const qRecall = qEvts.find((e) => e.type === 'recall');
  assert.ok(qRecall && qRecall.items.some((x) => x.sessionId === sidLong), '默认常开应自动命中历史会话');
  const sentPrompt = capturedPrompts[capturedPrompts.length - 1] || '';
  assert.match(sentPrompt, /截断提示/, '超长 Q↔A 被截断时应输出截断提示');
  assert.match(sentPrompt, new RegExp(`blockId=${aidLong}`), '截断提示必须附带准确 blockId');
  assert.doesNotMatch(sentPrompt, /memory_read_block|memory_read_detail/, '无工具快速模式不得泄露 memory_read_* 伪工具提示');

  // 2b. 深度模式（Hermes 带工具）追问 → 暴露完整逃生口工具提示 memory_read_block
  const beforeHermesCount = capturedHermesPrompts.length;
  await sseEvents(await bot.chat({
    message: 'ESC_SEED_MARKER 方案细则第X项数据记录里最终附录写了什么',
    model: 'deepseek-flash',
    deep: true,
    recall: true,
  }));
  const deepSentPrompt = capturedHermesPrompts[beforeHermesCount] || '';
  assert.match(deepSentPrompt, /截断提示/);
  assert.match(deepSentPrompt, new RegExp(`blockId=${aidLong}`));
  assert.match(deepSentPrompt, /memory_read_block/, '深度模式（Hermes）必须暴露 memory_read_block 逃生口提示');

  // 3. 鉴权校验 + /api/memory/sessions/:sid/blocks 目录 + /api/memory/blocks/:blockId 分页无损拼回 100% 原文
  const unauth = await fetch(`${bot.base}/api/memory/blocks/${aidLong}`);
  assert.equal(unauth.status, 401, '未带令牌访问记忆逃生接口必须 401');
  const notFound = await fetch(`${bot.base}/api/memory/blocks/no_such_block_id`, { headers: bot.headers });
  assert.equal(notFound.status, 404);

  const idxRes = await (await fetch(`${bot.base}/api/memory/sessions/${sidLong}/blocks`, { headers: bot.headers })).json();
  assert.equal(idxRes.ok, true);
  assert.equal(idxRes.blocks.length, 1);
  assert.equal(idxRes.blocks[0].blockId, aidLong);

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

  // 3b. HTTP ?match= 全文精确核验（命中与 0 命中证伪）
  const blkMatchHit = await (await fetch(
    `${bot.base}/api/memory/blocks/${aidLong}?part=assistant&match=${encodeURIComponent(longTailMarker)}`,
    { headers: bot.headers },
  )).json();
  assert.equal(blkMatchHit.ok, true);
  assert.equal(blkMatchHit.verifiedFull, true);
  assert.ok(blkMatchHit.totalMatches >= 1);
  assert.match(blkMatchHit.text, new RegExp(longTailMarker));

  const blkMatchMiss = await (await fetch(
    `${bot.base}/api/memory/blocks/${aidLong}?part=assistant&match=NON_EXISTENT_AMORTIZ_99`,
    { headers: bot.headers },
  )).json();
  assert.equal(blkMatchMiss.ok, true);
  assert.equal(blkMatchMiss.verifiedFull, true);
  assert.equal(blkMatchMiss.totalMatches, 0);
  assert.match(blkMatchMiss.text, /0 处/);

  // 4. 深度模式防递归归档：memory_read_block 不得入 Tier 3，真实 MCP 工具应正常归档且支持分页读全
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
  assert.equal(detFiles.length, 1, `仅真实 MCP 工具应归档（跳过 memory_read_block 与 memory_list_session_blocks），实际文件：${detFiles.join(',')}`);
  const detContent = fs.readFileSync(join(deepDetDir, detFiles[0]), 'utf8');
  assert.ok(!detContent.includes('SHOULD_NOT_REARCHIVE_999'), 'memory_read_block 输出严禁二次归档进 Tier 3');
  assert.ok(!detContent.includes('SHOULD_NOT_REARCHIVE_LIST_888'), 'memory_list_session_blocks 输出严禁二次归档进 Tier 3');
  assert.ok(!detContent.includes('SHOULD_NOT_REARCHIVE_SRCH_777'), 'memory_search_details 输出严禁二次归档进 Tier 3');
  assert.match(detContent, /ERP_LONG_RESULT_/);

  const deepIdx = await (await fetch(`${bot.base}/api/memory/sessions/${sidDeep}/blocks`, { headers: bot.headers })).json();
  const detailId = deepIdx.blocks.find((b) => b.blockId === aidDeep)?.detailIds?.[0];
  assert.ok(detailId, '会话 Block 目录应暴露关联 detailId');

  // 4b. HTTP /api/memory/details/search 纯关键词全库反查（验证路由优先级不被 /details/:id 吃掉，且支持 SQLite 与 file 兜底引擎）
  const detSearchRes = await fetch(
    `${bot.base}/api/memory/details/search?q=${encodeURIComponent('ERP_LONG_RESULT_')}&limit=5`,
    { headers: bot.headers },
  );
  assert.equal(detSearchRes.status, 200, '/api/memory/details/search 不得被 /details/:id 吞掉成 404');
  const detSearchJson = await detSearchRes.json();
  assert.equal(detSearchJson.ok, true);
  assert.ok(Array.isArray(detSearchJson.hits) && detSearchJson.hits.some((h) => h.detailId === detailId));

  // 分页读取 Tier 3 冷细节
  let fullDet = '';
  let dOff = 0;
  let dPages = 0;
  for (;;) {
    const dp = await (await fetch(
      `${bot.base}/api/memory/details/${detailId}?offset=${dOff}&limit=600`,
      { headers: bot.headers },
    )).json();
    assert.equal(dp.ok, true);
    fullDet += dp.text.slice(dp.text.indexOf('\n') + 1);
    dPages += 1;
    if (!dp.hasMore) break;
    dOff = dp.nextOffset;
    assert.ok(dPages < 10);
  }
  assert.ok(dPages >= 3);
  assert.match(fullDet, /ERP_LONG_RESULT_/);
  assert.match(fullDet, /_END_MARKER_77/);

  // 5. Python 插件直连验证（如本机有 python/python3）
  const pyBin = spawnSync('python', ['--version'], { encoding: 'utf8' }).status === 0
    ? 'python'
    : (spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0 ? 'python3' : null);
  if (pyBin) {
    const pyCode = [
      'import importlib.util, json, os, sys',
      'spec = importlib.util.spec_from_file_location("workbot_memory", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'assert mod._check_available() is True',
      'r1 = json.loads(mod.handle_read_block({"blockId": sys.argv[2], "offset": 0, "limit": 3500, "part": "assistant"}))',
      'assert r1["ok"] is True and r1["hasMore"] is True and r1["nextOffset"] == 3500',
      'r1m = json.loads(mod.handle_read_block({"blockId": sys.argv[2], "part": "assistant", "match": "LONG_PLAN_TAIL_MARKER_8848"}))',
      'assert r1m["ok"] is True and r1m["verifiedFull"] is True and r1m["totalMatches"] >= 1',
      'r2 = json.loads(mod.handle_read_detail({"detailId": sys.argv[3], "offset": 0, "limit": 600}))',
      'assert r2["ok"] is True and r2["hasMore"] is True',
      'r2m = json.loads(mod.handle_read_detail({"detailId": sys.argv[3], "match": "NO_SUCH_FIELD_ZZ"}))',
      'assert r2m["ok"] is True and r2m["verifiedFull"] is True and r2m["totalMatches"] == 0',
      'r3 = json.loads(mod.handle_list_session_blocks({"sessionId": sys.argv[4]}))',
      'assert r3["ok"] is True and len(r3["blocks"]) >= 1',
      'r4 = json.loads(mod.handle_search_details({"query": "ERP_LONG_RESULT_", "limit": 5}))',
      'assert r4["ok"] is True and any(h["detailId"] == sys.argv[3] for h in r4["hits"])',
      'print("PY_PLUGIN_OK")',
    ].join('\n');
    const pluginPath = join(process.cwd(), 'plugins', 'workbot-memory', '__init__.py');
    const pyRes = spawnSync(pyBin, ['-c', pyCode, pluginPath, aidLong, detailId, sidLong], {
      encoding: 'utf8',
      env: { ...process.env, WORKBOT_URL: bot.base, WORKBOT_TOKEN: TOKEN },
    });
    assert.equal(pyRes.status, 0, `Python 插件冒烟失败：${pyRes.stderr || pyRes.stdout}`);
    assert.match(pyRes.stdout, /PY_PLUGIN_OK/);
  }
});
