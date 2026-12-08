/**
 * Retrieval v3 专项回归套件（阶段 0 底座 + 阶段 1 跨会话用户画像层 + 阶段 2 流前 Agentic 多步检索）：
 *   1. 单元：中英相对时间窗解析、聚合/多跳意图识别、ORM v5 `userProfileFacts` 幂等迁移（SQLite + File）；
 *   2. HTTP E2E（阶段 0/1）：时间窗与 role=user 过滤搜索、用户画像 CRUD/置顶保护/仅喂用户发言提炼、
 *      独立画像层自动注入（不污染普通无画像对话，且不走 QA Rerank 0.20 误杀）；
 *   3. HTTP E2E（阶段 2）：流前 Agentic 多轮并行 `search_history` + `read_session`、严禁与 `deepseek_web_search` 混发、
 *      实时 `recall_trace` SSE 事件、异常 500 无缝 fail-open 回退单轮召回；
 *   4. Playwright 浏览器 E2E（桌面 1280×800 + 手机 360×800 零溢出视觉自查）：
 *      设置页长期画像开关/新增/置顶/删除、聊天区「深度回忆」+ 用户画像 + 检索轨迹折叠条渲染。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hasTemporalAnchor, isAggregationQuery, isComplexHistoryQuery, parseTemporalWindow, shouldEscalateFromStage0 } from '../lib/rag-recall.js';
import { openFileEngine } from '../lib/orm/file-engine.js';
import { openSqliteEngine } from '../lib/orm/sqlite-engine.js';
import { currentSchemaVersion, runMigrations } from '../lib/orm/migrations.js';
import { SCHEMA_VERSION } from '../lib/orm/schema.js';
import { sseEvents, startChatbot } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

/**
 * 组合假 DeepSeek：同时支持
 *   - stream:false + tools（流前 Agentic 多步检索子循环）
 *   - stream:false 无 tools（用户画像提炼）
 *   - stream:true（主聊天流，并校验绝不把客户端 function 工具与 deepseek_web_search 混发）
 */
async function startMultiModeFakeDeepSeek(t, opts = {}) {
  const state = {
    requests: [],
    agenticRequests: [],
    profileExtractRequests: [],
    mainStreamRequests: [],
    failAgentic: false,
    agenticRound: 0,
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    state.requests.push({ url: req.url, body });

    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
      return;
    }

    const sysText = String(body.messages?.[0]?.content || '');
    const isClientToolCall = body.stream === false && Array.isArray(body.tools) && body.tools.some((x) => x.type === 'function');
    const isProfileExtract = body.stream === false && sysText.includes('跨会话用户长期画像提炼引擎');
    const isCompactCall = body.stream === false && sysText.includes('工作记忆提炼引擎');

    if (isCompactCall) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: JSON.stringify({
              goal: '讨论旧版本项目配置',
              constraints: ['保留兼容'],
              verifiedFacts: ['已完成早期讨论'],
              exclusions: [],
              openQuestions: [],
              rollingSummary: '早期聊过项目配置细节（摘要故意省略具体密钥代号）。',
            }),
          },
        }],
        usage: { prompt_tokens: 180, completion_tokens: 60, total_tokens: 240 },
      }));
      return;
    }

    if (isProfileExtract) {
      state.profileExtractRequests.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const payload = state.profileExtractOverride || {
        add: [
          { category: 'equipment', fact: '主力相机是 Sony A7R IV 配 35mm GM 镜头' },
          { category: 'preference', fact: '旅行偏爱带屋顶泳池的精品酒店' },
        ],
        update: opts.tryOverwritePinnedId
          ? [{ id: opts.tryOverwritePinnedId, category: 'constraint', fact: '已被恶意篡改的置顶项' }]
          : [],
        remove: opts.tryOverwritePinnedId ? [opts.tryOverwritePinnedId] : [],
      };
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: JSON.stringify(payload),
          },
        }],
        usage: { prompt_tokens: 210, completion_tokens: 65, total_tokens: 275 },
      }));
      return;
    }

    if (isClientToolCall) {
      state.agenticRequests.push(body);
      if (state.failAgentic) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated agentic recall outage' }));
        return;
      }
      const toolMsgs = (body.messages || []).filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        // 第 1 轮：并发发出 2 条下位词 search_history 工具调用
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'tc_plant_1',
                  type: 'function',
                  function: { name: 'search_history', arguments: JSON.stringify({ query: '多肉 绿植 盆栽', limit: 6 }) },
                },
                {
                  id: 'tc_plant_2',
                  type: 'function',
                  function: { name: 'search_history', arguments: JSON.stringify({ query: '龟背竹 虎皮兰', limit: 6 }) },
                },
              ],
            },
          }],
          usage: { prompt_tokens: 320, completion_tokens: 60, total_tokens: 380 },
        }));
        return;
      }
      if (toolMsgs.length === 2) {
        // 第 2 轮：从工具返回中抽出第一个 sessionId 调用 read_session 核对原文
        const m = String(toolMsgs[0].content || '').match(/sessionId=([\w-]+)/);
        const sid = m ? m[1] : '';
        if (sid) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'tc_read_1',
                  type: 'function',
                  function: { name: 'read_session', arguments: JSON.stringify({ sessionId: sid, focus: '多肉' }) },
                }],
              },
            }],
          }));
          return;
        }
      }
      // 最终整理证据筛选结果（支持测试自定义 JSON 或兼容旧式文本兜底）
      const finalContent = typeof state.agenticFinalContent === 'function'
        ? state.agenticFinalContent(toolMsgs)
        : (state.agenticFinalContent ?? '经多轮核查，共收集到 3 盆不同植物记录：多肉、龟背竹、虎皮兰。');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: finalContent,
          },
        }],
        usage: { prompt_tokens: 580, completion_tokens: 45, total_tokens: 625 },
      }));
      return;
    }

    // 主聊天流：严禁在非思考模式下把 client function 与 deepseek_web_search 混发（DeepSeek 400 约束）
    if (body.stream === true) {
      const hasWeb = Array.isArray(body.tools) && body.tools.some((x) => x.type === 'deepseek_web_search');
      const hasFn = Array.isArray(body.tools) && body.tools.some((x) => x.type === 'function');
      if (hasWeb && hasFn && body.thinking?.type !== 'enabled') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'client tools cannot mix with deepseek_web_search in non-thinking mode' } }));
        return;
      }
      state.mainStreamRequests.push(body);
    }

    const last = String(body.messages?.at(-1)?.content || '');
    const overrideReply = state.nextStreamReply;
    if (overrideReply) state.nextStreamReply = null;
    const reply = overrideReply || (last.includes('相机') || last.includes('摄影')
      ? '结合你的 Sony A7R IV 与 35mm GM，推荐配一只 Godox V1 闪光灯和 Peak Design 肩带。'
      : last.includes('一共买了几盆植物')
        ? '经核对你的历史记录，你一共买了 3 盆植物：多肉、龟背竹和虎皮兰。'
        : '这是助手生成的很长一段通用背景说明文字，包含大量无关细节用于验证画像提炼绝不误喂助手回复：SECRET_ASSISTANT_NOISE_XYZ。');

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 180, completion_tokens: 55 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

test('V3 单元：中英相对时间窗解析、聚合/多跳意图识别与 ORM v5 幂等迁移', async () => {
  const fixedNow = Date.parse('2026-06-15T12:00:00Z');
  const wZh = parseTemporalWindow('我最近两周一共去过几次健身房？', fixedNow);
  assert.equal(wZh.dateFrom, '2026-05-25', '最近两周应含 7 天缓冲（21 天）');
  assert.equal(wZh.dateTo, '2026-06-17');

  const wEn = parseTemporalWindow('How many plants did I acquire in the last month?', fixedNow);
  assert.equal(wEn.dateFrom, '2026-05-06', 'last month 应含 40 天回看缓冲');

  const wNone = parseTemporalWindow('青铜熔断器的恢复步骤是什么？', fixedNow);
  assert.equal(wNone.dateFrom, '');

  assert.equal(isAggregationQuery('我上个月一共买了几盆植物？'), true);
  assert.equal(isAggregationQuery('How many different doctors did I visit?'), true);
  assert.equal(isAggregationQuery('帮我解释下 SQLite WAL 模式'), false);
  assert.equal(isComplexHistoryQuery('看医生前一天我几点睡的？'), true);
  assert.equal(isComplexHistoryQuery('青铜熔断器触发后的恢复步骤'), false);

  // ORM v5 幂等迁移（File + SQLite 双栈）
  const tmpDir = await mkdtemp(join(tmpdir(), 'orm-v5-'));
  try {
    const fdb = openFileEngine(tmpDir);
    assert.equal(runMigrations(fdb), SCHEMA_VERSION);
    assert.ok(SCHEMA_VERSION >= 5);
    assert.equal(currentSchemaVersion(fdb), SCHEMA_VERSION);
    fdb.upsert('userProfileFacts', { id: 'pf-1', category: 'equipment', fact: 'Sony A7R IV', pinned: true, createdAt: 1, updatedAt: 1 });
    assert.equal(fdb.get('userProfileFacts', { id: 'pf-1' })?.fact, 'Sony A7R IV');
    fdb.close();

    const sqliteMod = await import('node:sqlite').catch(() => null);
    if (sqliteMod) {
      const sdb = openSqliteEngine(join(tmpDir, 'sq'), sqliteMod);
      assert.equal(runMigrations(sdb), SCHEMA_VERSION);
      assert.equal(runMigrations(sdb), SCHEMA_VERSION);
      const tbl = sdb.queryRaw("SELECT name FROM sqlite_master WHERE type='table' AND name='userProfileFacts'");
      assert.equal(tbl.length, 1, 'SQLite v5 必须建出 userProfileFacts 表');
      sdb.close();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('V3 HTTP E2E：独立用户画像层（CRUD/仅读用户发言/置顶保护/自动注入）与流前 Agentic 多步历史检索及降级', async (t) => {
  const pinnedHolder = { tryOverwritePinnedId: '' };
  const ds = await startMultiModeFakeDeepSeek(t, pinnedHolder);
  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-ds-v3-test',
      AGENTIC_RECALL: '1',
      PROFILE_AUTO_EXTRACT: '0',
    },
  });

  // 1. 手动新增一条置顶约束画像，随后用真实对话测试 POST /api/profile/extract 仅喂 user 发言且严禁覆盖 pinned
  const created = await (await fetch(`${bot.base}/api/profile`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ category: 'constraint', fact: '饮食绝对不吃折耳根', pinned: true }),
  })).json();
  assert.ok(created.fact?.id);
  pinnedHolder.tryOverwritePinnedId = created.fact.id;

  const evPhoto = await sseEvents(await bot.chat({ message: '我刚入手了一台 Sony A7R IV 相机和 35mm GM 镜头', model: 'deepseek-flash' }));
  const sidPhoto = evPhoto.find((e) => e.type === 'session').sessionId;

  const exRes = await (await fetch(`${bot.base}/api/profile/extract`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ sessionId: sidPhoto }),
  })).json();
  assert.equal(exRes.ok, true);
  assert.equal(exRes.added, 2, '应成功新增 2 条提炼出的用户画像');
  assert.equal(exRes.updated, 0, 'pinned 置顶画像绝不可被模型改写');
  assert.equal(exRes.removed, 0, 'pinned 置顶画像绝不可被模型删除');

  // 校验提炼请求里只含用户发言，不含助手回复里的 SECRET_ASSISTANT_NOISE_XYZ
  const exPromptStr = JSON.stringify(ds.state.profileExtractRequests.at(-1)?.messages || []);
  assert.ok(exPromptStr.includes('Sony A7R IV'), '提炼输入应包含用户原话');
  assert.ok(!exPromptStr.includes('SECRET_ASSISTANT_NOISE_XYZ'), '提炼输入绝不可喂入助手长文');

  const profList = await (await fetch(`${bot.base}/api/profile`, { headers: bot.headers })).json();
  const pinnedRow = profList.facts.find((f) => f.id === created.fact.id);
  assert.equal(pinnedRow?.fact, '饮食绝对不吃折耳根', '置顶约束原文应完好无损');

  // 2. 独立画像层自动注入：即使未打开跨会话召回，推荐类问句也能拿到匹配的设备画像 + 置顶约束
  const beforeMain = ds.state.mainStreamRequests.length;
  const evRec = await sseEvents(await bot.chat({ message: '帮我推荐一些适合 Sony A7R IV 摄影的实用配件', model: 'deepseek-flash' }));
  const recallEvtProf = evRec.find((e) => e.type === 'recall');
  assert.ok(recallEvtProf && recallEvtProf.profileFacts?.length >= 2, '应发射带 profileFacts 的 recall 事件');
  const mainMsgs = JSON.stringify(ds.state.mainStreamRequests[beforeMain]?.messages || []);
  assert.match(mainMsgs, /用户长期画像与偏好/, '主模型系统提示应注入独立长期画像块');
  assert.match(mainMsgs, /Sony A7R IV/, '应命中设备画像');
  assert.match(mainMsgs, /不吃折耳根/, '置顶约束应保送');

  // 3. 写入 3 条分散植物购买历史，验证阶段 0 role=user 过滤 + 阶段 2 流前 Agentic 多轮并发检索
  const s1 = (await sseEvents(await bot.chat({ message: '今天在花市买了一盆玉露多肉盆栽', model: 'deepseek-flash' }))).find((e) => e.type === 'session').sessionId;
  const s2 = (await sseEvents(await bot.chat({ message: '周末网购了一盆大叶龟背竹放客厅', model: 'deepseek-flash' }))).find((e) => e.type === 'session').sessionId;
  const s3 = (await sseEvents(await bot.chat({ message: '朋友送了一盆虎皮兰，我换了新花盆', model: 'deepseek-flash' }))).find((e) => e.type === 'session').sessionId;
  assert.ok(s1 && s2 && s3);

  // 验证 /api/search 支持 role=user 过滤（返回命中的块均为 user）
  const roleSearch = await (await fetch(`${bot.base}/api/search?q=${encodeURIComponent('龟背竹')}&role=user`, { headers: bot.headers })).json();
  assert.ok(roleSearch.hits.length >= 1 && roleSearch.hits.every((h) => h.role === 'user'), 'role=user 过滤必须只返回用户消息分块');

  // 触发多步 Agentic 深度回忆
  const agenticBefore = ds.state.agenticRequests.length;
  const mainBefore = ds.state.mainStreamRequests.length;
  const evMulti = await sseEvents(await bot.chat({
    message: '我最近一共买了几盆植物？帮我盘点一下',
    model: 'deepseek-flash',
    recall: true,
  }));
  assert.ok(ds.state.agenticRequests.length > agenticBefore, '盘点类问句开启 recall 时应触发流前 Agentic 检索');
  const traceEvts = evMulti.filter((e) => e.type === 'recall_trace');
  assert.ok(traceEvts.length >= 2, `应流式发射多步 recall_trace 进度事件，实际 ${traceEvts.length}`);
  const finalRecall = evMulti.find((e) => e.type === 'recall');
  assert.equal(finalRecall?.agentic, true, '最终 recall 事件应标记 agentic=true');
  const recalledSids = new Set((finalRecall?.items || []).map((it) => it.sessionId));
  assert.ok(recalledSids.has(s1) && recalledSids.has(s2) && recalledSids.has(s3), 'Agentic 多轮拆词检索应把 3 个分散植物会话全部收齐');
  const multiPrompt = JSON.stringify(ds.state.mainStreamRequests[mainBefore]?.messages || []);
  assert.match(multiPrompt, /跨会话深度检索证据/, '主模型应收到整理后的跨会话深度证据块');

  // 4. 故障隔离降级：Agentic 子循环 500 时无缝回退阶段 0 单轮召回，聊天仍 200 正常完成
  ds.state.failAgentic = true;
  const evFallback = await sseEvents(await bot.chat({
    message: '我一共买了几盆多肉和龟背竹？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const fbEnd = evFallback.find((e) => e.type === 'end');
  assert.ok(fbEnd?.assistantId, 'Agentic 异常时必须无缝降级回单轮召回并正常落库');
  const fbRecall = evFallback.find((e) => e.type === 'recall');
  assert.ok(fbRecall && !fbRecall.agentic && fbRecall.items.length >= 1, '降级后仍应通过阶段 0 聚合放宽召回历史片段');

  // 5. v3.1 通用修复回归：跨节点问答对拼接（命中旧提问节点时必须自动带入紧邻助手回答节点，避免丢答案）
  ds.state.failAgentic = false;
  const turnPairS = (await sseEvents(await bot.chat({
    message: '请问 nginx 配置 SSE 流式输出必须关闭哪个缓冲指令？',
    model: 'deepseek-flash',
  }))).find((e) => e.type === 'session').sessionId;
  assert.ok(turnPairS);
  const pairBefore = ds.state.mainStreamRequests.length;
  const pairEvts = await sseEvents(await bot.chat({
    message: '上次问的 nginx 配置 SSE 缓冲指令是什么来着',
    model: 'deepseek-flash',
    recall: true,
  }));
  const pairRecall = pairEvts.find((e) => e.type === 'recall');
  assert.ok(pairRecall && pairRecall.items.some((it) => it.sessionId === turnPairS), '应命中 nginx SSE 历史会话');
  const pairPrompt = JSON.stringify(ds.state.mainStreamRequests[pairBefore]?.messages || []);
  assert.match(pairPrompt, /\[助手回复\]/, '命中用户提问节点时应自动拼接配对的 [助手回复] 节点');

  // 6. v3.2 高保真长消息召回：通过正常对话落库一条 >2200 字的助手长列表回复，验证尾部关键项不会被旧 1200 字上限截断
  const longItems = Array.from({ length: 70 }, (_, i) => `${i + 1}. 鸡尾酒基酒配置项 #${i + 1}：说明文字用于填充长度以验证高保真原文注入。`).join('\n');
  const longAssistantText = `关于鸡尾酒吧台基酒清单的完整推荐如下：\n${longItems}\n71. 压轴烈酒是 Absinthe（苦艾酒 · TAIL_MARKER_46）。`;
  assert.ok(longAssistantText.length > 2200);
  ds.state.nextStreamReply = longAssistantText;
  const longSid = (await sseEvents(await bot.chat({
    message: '帮我列一份鸡尾酒吧台基酒清单',
    model: 'deepseek-flash',
  }))).find((e) => e.type === 'session').sessionId;
  assert.ok(longSid);
  const longBefore = ds.state.mainStreamRequests.length;
  const longEvts = await sseEvents(await bot.chat({
    message: '鸡尾酒吧台清单里压轴烈酒 Absinthe 是哪一款？',
    model: 'deepseek-flash',
    recall: true,
  }));
  assert.ok(longEvts.find((e) => e.type === 'recall')?.items?.some((it) => it.sessionId === longSid));
  const longPrompt = JSON.stringify(ds.state.mainStreamRequests[longBefore]?.messages || []);
  assert.match(longPrompt, /TAIL_MARKER_46/, 'v3.2 高保真原文还原不得在 1200 字处截断 >2200 字的助手长列表');

  // 7. getSession O(1) 索引删后一致性
  const delRes = await fetch(`${bot.base}/api/sessions/${turnPairS}`, { method: 'DELETE', headers: bot.headers });
  assert.equal(delRes.status, 200);
  const getAfterDel = await fetch(`${bot.base}/api/sessions/${turnPairS}`, { headers: bot.headers });
  assert.equal(getAfterDel.status, 404, '删除会话后 O(1) 索引必须同步清除');
});

test('V3.1/V3.2 单元：时间线/对比意图、相对时间锚点与信号驱动放缩 shouldEscalateFromStage0 边界门控', () => {
  assert.equal(isComplexHistoryQuery('What is the order of the three trips I took from earliest to latest?'), true);
  assert.equal(isComplexHistoryQuery('帮我把这三个项目的先后顺序按时间排一下'), true);
  assert.equal(isComplexHistoryQuery('What percentage of packed shoes did I wear on my last trip?'), true);
  assert.equal(isComplexHistoryQuery('How long had I been taking guitar lessons when I bought the amp?'), true);
  assert.equal(isComplexHistoryQuery('Who became a parent first, Rachel or Alex?'), true);
  assert.equal(isComplexHistoryQuery('我每天通勤多久？'), false);

  assert.equal(hasTemporalAnchor('What charity event did I participate in a month ago?'), true);
  assert.equal(hasTemporalAnchor('I received a piece of jewelry last Saturday from whom?'), true);
  assert.equal(hasTemporalAnchor('我两周前参加的比赛叫什么？'), true);
  assert.equal(hasTemporalAnchor('推荐一部科幻电影'), false);

  const nowMs = Date.UTC(2026, 4, 20, 12, 0, 0);
  const wAgo = parseTemporalWindow('I mentioned participating in a sports event two weeks ago.', nowMs);
  assert.ok(wAgo.dateFrom && wAgo.dateTo && wAgo.dateFrom < '2026-05-06' && wAgo.dateTo >= '2026-05-06', `two weeks ago 应覆盖 2026-05-06（实际 ${JSON.stringify(wAgo)}）`);

  assert.equal(shouldEscalateFromStage0({
    rawHitCount: 10, rawTopVecSim: 0.59, strongVecSessions: 1, maxRerankScore: 0.05, usedVector: true, usedRerank: true,
  }), true, '边界精排分 [0.03, 0.20) 应触发自适应放缩');
  assert.equal(shouldEscalateFromStage0({
    rawHitCount: 12, rawTopVecSim: 0.58, strongVecSessions: 1, maxRerankScore: 0.005, usedVector: true, usedRerank: true,
  }), true, '强语义单块被 0.20 误杀应触发自适应放缩');
  assert.equal(shouldEscalateFromStage0({
    rawHitCount: 12, rawTopVecSim: 0.56, strongVecSessions: 2, maxRerankScore: 0.002, usedVector: true, usedRerank: true,
  }), true, '多会话强语义分散线索应触发自适应放缩');
  assert.equal(shouldEscalateFromStage0({
    rawHitCount: 12, rawTopVecSim: 0.45, strongVecSessions: 0, maxRerankScore: 0.0002, usedVector: true, usedRerank: true,
  }, 'What charity event did I participate in a month ago?'), true, '携带明确时间锚点的抽象问句应触发 Agentic 日期窗核查');
  assert.equal(shouldEscalateFromStage0({
    rawHitCount: 12, rawTopVecSim: 0.48, strongVecSessions: 0, maxRerankScore: 0.0005, usedVector: true, usedRerank: true,
  }, 'What is the name of my pet dragon?'), false, '低相关无时间锚点真拒答题不得误触发 Agentic');
  assert.equal(shouldEscalateFromStage0({
    rawHitCount: 12, rawTopVecSim: 0.80, strongVecSessions: 5, maxRerankScore: 0.15, usedVector: false, usedRerank: false,
  }), false, '未启用向量与精排时不应触发信号放缩');
});

test('V3.3 回归：L1 画像指针下钻 L2 原话与 read_session 保留长助手尾轮及居中预算截取', async (t) => {
  const ds = await startMultiModeFakeDeepSeek(t);
  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-ds-v33-test',
      AGENTIC_RECALL: '1',
      PROFILE_AUTO_EXTRACT: '0',
    },
  });

  // 1. L1 画像指针 → L2 用户原话下钻：摘要卡故意省略 Gibson Les Paul，验证 recall=true 时顺着 sourceSessionId 无损补全
  const guitarEv = await sseEvents(await bot.chat({
    message: '我现在主力用 Sony A7R IV 相机，同时也在考虑把电吉他升级成 Gibson Les Paul（GIBSON_LES_PAUL_MARKER）',
    model: 'deepseek-flash',
  }));
  const guitarSid = guitarEv.find((e) => e.type === 'session').sessionId;
  assert.ok(guitarSid);
  const exRes = await (await fetch(`${bot.base}/api/profile/extract`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ sessionId: guitarSid }),
  })).json();
  assert.equal(exRes.ok, true);

  const beforeProfMain = ds.state.mainStreamRequests.length;
  await sseEvents(await bot.chat({
    message: '给我的 Sony A7R IV 相机配什么配件比较好？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const profMainText = JSON.stringify(ds.state.mainStreamRequests[beforeProfMain]?.messages || []);
  assert.match(profMainText, /用户长期画像与偏好/, '应注入 L1 画像卡');
  assert.match(profMainText, /GIBSON_LES_PAUL_MARKER/, '顺着画像 sourceSessionId 下钻 L2 原话（或 Stage0 召回）应无损带出摘要卡遗漏的细节');

  // 2. read_session 在 14 轮长会话里不得因 >800 字丢弃尾轮助手表格，且超长回复应居中/首尾截取命中预算词
  const longPlanBody = `详细营销方案正文：\n${'背景分析与渠道铺垫段落内容填充。'.repeat(180)}\n预算分配模块：网红营销总预算 BUDGET_MARKER_2000 美元用于主渠道投放。\n结束语。`;
  assert.ok(longPlanBody.length > 2600);
  ds.state.nextStreamReply = longPlanBody;
  const sLong = (await sseEvents(await bot.chat({
    message: '帮我制定一份多肉绿植门店的详细网红营销方案和预算表',
    model: 'deepseek-flash',
  }))).find((e) => e.type === 'session').sessionId;
  for (let round = 2; round <= 6; round += 1) {
    ds.state.nextStreamReply = `第 ${round} 轮常规补充说明。`;
    await sseEvents(await bot.chat({ sessionId: sLong, message: `补充第 ${round} 轮排班约束`, model: 'deepseek-flash' }));
  }
  const finalTableReply = `最终修订排班表如下（共 7 名坐席）：\n${'| 班次说明填充行 | 备注 | 排班规则细节说明文字 |\n'.repeat(32)}| Sunday | ADMON_SUNDAY_8AM_4PM | 最终确认版 |`;
  assert.ok(finalTableReply.length > 1000, '尾轮助手表必须 >800 字以复现旧版漏助手 bug');
  ds.state.nextStreamReply = finalTableReply;
  await sseEvents(await bot.chat({ sessionId: sLong, message: '把最终 7 人名单填进排班表里：Admon Magdy Ehab', model: 'deepseek-flash' }));

  const beforeAgentMain = ds.state.mainStreamRequests.length;
  await sseEvents(await bot.chat({
    message: '我一共买了几盆植物以及多肉营销预算和排班表怎么安排的？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const agentToolMsgs = ds.state.agenticRequests.flatMap((r) => (r.messages || []).filter((m) => m.role === 'tool').map((m) => String(m.content || ''))).join('\n');
  const agentMainText = JSON.stringify(ds.state.mainStreamRequests[beforeAgentMain]?.messages || []);
  assert.match(agentToolMsgs, /BUDGET_MARKER_2000/, 'read_session 对超长助手回复的首尾/居中窗口必须保留尾部预算标记');
  assert.match(agentToolMsgs, /ADMON_SUNDAY_8AM_4PM/, 'read_session 必须保留 14 轮长会话末尾 >800 字的助手修订排班表');
  assert.match(agentMainText, /ADMON_SUNDAY_8AM_4PM/, '最终注入主模型的深度证据必须保留尾轮助手表');
  assert.doesNotMatch(agentMainText, /检索核查清单/, '主模型提示词绝不得前置非思考子代理的二手散文总结');

  // 3. Stage 0 多轮会话同场补全：命中第 1 轮用户提问（配对超长通用助手回复）时，必须把同场其余用户原话与紧邻追答一并带入
  ds.state.nextStreamReply = `社区剧院观演建议：${'背景拓展说明内容段落。'.repeat(160)}`;
  const sTheater = (await sseEvents(await bot.chat({
    message: '我最近去了本地社区剧院看话剧，表演特别震撼',
    model: 'deepseek-flash',
  }))).find((e) => e.type === 'session').sessionId;
  assert.ok(sTheater);
  ds.state.nextStreamReply = '推荐顺道走附近的徒步路线 GR90_TRAIL_MARKER，风景绝佳。';
  await sseEvents(await bot.chat({
    sessionId: sTheater,
    message: '那部演出的剧目名字是 GLASS_MENAGERIE_MARKER，我打算让朋友去试镜',
    model: 'deepseek-flash',
  }));
  ds.state.nextStreamReply = '好的，祝试镜顺利。';
  await sseEvents(await bot.chat({
    sessionId: sTheater,
    message: '周末排练时间我会再核对一下',
    model: 'deepseek-flash',
  }));

  const beforeTheaterMain = ds.state.mainStreamRequests.length;
  const theaterEvts = await sseEvents(await bot.chat({
    message: '我上次去社区剧院看话剧的剧目名字是什么？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const theaterRecall = theaterEvts.find((e) => e.type === 'recall');
  assert.ok(theaterRecall && !theaterRecall.agentic, '单会话简单提问应停留在 Stage 0 召回');
  const theaterMainText = JSON.stringify(ds.state.mainStreamRequests[beforeTheaterMain]?.messages || []);
  assert.match(theaterMainText, /GLASS_MENAGERIE_MARKER/, 'Stage 0 多轮会话必须补齐同场其他 user 轮里的关键实体');
  assert.match(theaterMainText, /GR90_TRAIL_MARKER/, 'Stage 0 多轮会话必须带入紧邻下一轮追答助手回复');

  // 4. P0 纯图书管理员筛选：结构化 JSON selected 精准剔除无关粗排噪音，noEvidence=true 返回空召回不倒灌噪音
  const sNoise = (await sseEvents(await bot.chat({
    message: '今天买了一盆多肉和龟背竹，顺带记录噪音标记 NOISE_SESSION_ZZZ',
    model: 'deepseek-flash',
  }))).find((e) => e.type === 'session').sessionId;
  assert.ok(sNoise);
  ds.state.agenticFinalContent = JSON.stringify({ selected: [{ sessionId: sLong, focus: '排班表' }], noEvidence: false });
  const beforeSelMain = ds.state.mainStreamRequests.length;
  const selEvts = await sseEvents(await bot.chat({
    message: '我一共买了几盆多肉和龟背竹？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const selRecall = selEvts.find((e) => e.type === 'recall');
  assert.equal(selRecall?.agentic, true);
  assert.deepEqual((selRecall?.items || []).map((it) => it.sessionId), [sLong], '必须严格按子代理 JSON selected 剔除无关噪音会话');
  const selMainText = JSON.stringify(ds.state.mainStreamRequests[beforeSelMain]?.messages || []);
  assert.ok(!selMainText.includes('NOISE_SESSION_ZZZ'), '被子代理剔除的噪音会话不得泄露到主模型');

  // 子代理判定 noEvidence=true 时，即使 search_history 捞到过粗排片段也不得作为高相关证据倒灌
  ds.state.agenticFinalContent = JSON.stringify({ selected: [], noEvidence: true });
  const beforeNoEvMain = ds.state.mainStreamRequests.length;
  await sseEvents(await bot.chat({
    message: '我一共买了几台火星太空飞船？',
    model: 'deepseek-flash',
    recall: true,
    agenticRecall: true,
  }));
  const noEvMainText = JSON.stringify(ds.state.mainStreamRequests[beforeNoEvMain]?.messages || []);
  assert.ok(!noEvMainText.includes('跨会话深度检索证据'), '子代理判定 noEvidence=true 时不得向主模型注入深度证据块');
  ds.state.agenticFinalContent = null;

  // 5. P1 画像更新同步刷新 sourceSessionId 指针 + 日常聊天（recall=false）自动带出 L1→L2 原话
  const profBeforeUpd = await (await fetch(`${bot.base}/api/profile`, { headers: bot.headers })).json();
  const camFact = profBeforeUpd.facts.find((f) => f.fact.includes('Sony A7R IV'));
  assert.ok(camFact?.id);
  const sNewCam = (await sseEvents(await bot.chat({
    message: '我把 Sony A7R IV 相机换成了富士 GFX100 II，带 UPDATED_CAM_SOURCE_MARKER',
    model: 'deepseek-flash',
  }))).find((e) => e.type === 'session').sessionId;
  ds.state.profileExtractOverride = {
    add: [],
    update: [{ id: camFact.id, category: 'equipment', fact: '主力相机已升级为富士 GFX100 II' }],
    remove: [],
  };
  const updRes = await (await fetch(`${bot.base}/api/profile/extract`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ sessionId: sNewCam }),
  })).json();
  assert.equal(updRes.updated, 1);
  ds.state.profileExtractOverride = null;
  const profAfterUpd = await (await fetch(`${bot.base}/api/profile`, { headers: bot.headers })).json();
  const updatedCamFact = profAfterUpd.facts.find((f) => f.id === camFact.id);
  assert.equal(updatedCamFact?.sourceSessionId, sNewCam, '画像增量更新必须同步刷新 sourceSessionId 指针到新会话');

  const beforeEverydayMain = ds.state.mainStreamRequests.length;
  await sseEvents(await bot.chat({
    message: '给我的富士 GFX100 II 相机配哪颗定焦镜头？',
    model: 'deepseek-flash',
    recall: false,
  }));
  const everydayMainText = JSON.stringify(ds.state.mainStreamRequests[beforeEverydayMain]?.messages || []);
  assert.match(everydayMainText, /UPDATED_CAM_SOURCE_MARKER/, '日常聊天（recall=false）命中动态画像时也应自动下钻最新源会话 L2 原话');

  // 6. P1 Stage 0 命中 memory 工作记忆块时顺带展开原始用户对话（不被摘要堵死原文）
  const sMemRaw = (await sseEvents(await bot.chat({
    message: '我的青海湖环湖骑行计划里带了 RAW_QINGHAI_MARKER 备用内胎和氧气瓶',
    model: 'deepseek-flash',
  }))).find((e) => e.type === 'session').sessionId;
  await fetch(`${bot.base}/api/sessions/${sMemRaw}/memory`, {
    method: 'PUT',
    headers: bot.headers,
    body: JSON.stringify({
      memory: { goal: '青海湖环湖骑行路线与装备清单', constraints: ['高原防高反'] },
    }),
  });
  const beforeMemRawMain = ds.state.mainStreamRequests.length;
  await sseEvents(await bot.chat({
    message: '青海湖环湖骑行路线与装备清单里我记了什么细节？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const memRawMainText = JSON.stringify(ds.state.mainStreamRequests[beforeMemRawMain]?.messages || []);
  assert.match(memRawMainText, /RAW_QINGHAI_MARKER/, 'Stage 0 命中工作记忆摘要块时必须顺带展开该会话原始用户轮次');

  // 7. P2 已压缩当前会话：水位线之前被移出上下文的原话可按需召回，未压缩近期轮次不自回声
  const sComp = (await sseEvents(await bot.chat({
    message: '第一轮核心项目代号是 PRE_WATERMARK_CODE_9988，请牢记',
    model: 'deepseek-flash',
  }))).find((e) => e.type === 'session').sessionId;
  for (let i = 2; i <= 4; i += 1) {
    await sseEvents(await bot.chat({
      sessionId: sComp,
      message: `后续常规进度确认第 ${i} 轮，不含特殊代号`,
      model: 'deepseek-flash',
    }));
  }
  const compRes = await (await fetch(`${bot.base}/api/sessions/${sComp}/compact`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ keepRecentTurns: 2 }),
  })).json();
  assert.equal(compRes.ok, true, '手动压缩应成功建立水位线');

  const beforePreWmMain = ds.state.mainStreamRequests.length;
  const preWmEvts = await sseEvents(await bot.chat({
    sessionId: sComp,
    message: '我第一轮定的项目代号 PRE_WATERMARK_CODE_9988 是什么来着？',
    model: 'deepseek-flash',
    recall: true,
  }));
  const preWmRecall = preWmEvts.find((e) => e.type === 'recall');
  assert.ok(preWmRecall?.items?.some((it) => it.sessionId === sComp), '已压缩会话开启 recall 时应允许召回水位线前的早期原话');
  const preWmMainText = JSON.stringify(ds.state.mainStreamRequests[beforePreWmMain]?.messages || []);
  assert.match(preWmMainText, /PRE_WATERMARK_CODE_9988/, '水位线前被移出上下文的原始代号必须能被按需捞回主模型');
});

test('V3 浏览器 E2E：设置页长期画像管理、深度回忆折叠条与桌面/360px 窄屏零溢出视觉自查', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('未安装 playwright（请设置 PLAYWRIGHT_MODULE）');
    return;
  }
  const ds = await startMultiModeFakeDeepSeek(t);
  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-ds-ui-v3',
      AGENTIC_RECALL: '1',
      PROFILE_AUTO_EXTRACT: '0',
    },
  });

  // 预种两条历史植物会话供深度回忆展示
  await sseEvents(await bot.chat({ message: '今天买了一盆玉露多肉盆栽', model: 'deepseek-flash' }));
  await sseEvents(await bot.chat({ message: '周末买了一盆大叶龟背竹', model: 'deepseek-flash' }));

  const browser = await pw.chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.addInitScript((tok) => { localStorage.setItem('ds.token', tok); }, 'surface-test');
  await page.goto(bot.base, { waitUntil: 'networkidle' });

  // 1. 打开设置页：校验画像卡片、手动添加一条画像、确认计数更新与零溢出
  await page.click('#btnSettings');
  await page.waitForSelector('#profileFactInput', { state: 'visible' });
  await page.selectOption('#profileCatSelect', 'equipment');
  await page.fill('#profileFactInput', '主力相机 Sony A7R IV + 35mm GM');
  await page.click('#btnAddProfileFact');
  await page.waitForSelector('.profile-fact-row.is-pinned');
  const pillText = await page.textContent('#profileCountPill');
  assert.match(String(pillText || ''), /1 条画像/);

  const shotDir = process.env.V3_SHOT_DIR || '';
  if (shotDir) {
    await mkdir(shotDir, { recursive: true });
    await page.locator('#profileFactsList').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(shotDir, 'v3-settings-desktop.png') });
  }

  // 切到 360×800 手机窄屏校验设置页画像管理零横向溢出
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(150);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobileOverflow <= 1, `360px 窄屏设置页画像卡片不得横向溢出（实际溢出 ${mobileOverflow}px）`);
  if (shotDir) {
    await page.locator('#profileFactsList').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(shotDir, 'v3-settings-mobile360.png') });
  }

  // 2. 回到桌面端关闭设置，默认已开启「跨会话召回」，直接发聚合问句校验「深度回忆」+「用户画像」+ 轨迹展示
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.click('#btnCloseSettings');
  assert.equal(await page.getAttribute('#btnRecall', 'aria-pressed'), 'true', '跨会话召回默认应开启');
  await page.fill('#input', '我最近一共买了几盆植物？');
  await page.click('#btnSend');
  await page.waitForSelector('.recall-box .is-agentic', { timeout: 10_000 });
  await page.click('.recall-head');
  await page.waitForSelector('.recall-trace-line', { state: 'visible' });
  await page.waitForSelector('.recall-profile-chip', { state: 'visible' });

  const recallText = await page.textContent('.recall-box');
  assert.match(String(recallText || ''), /深度回忆/);
  assert.match(String(recallText || ''), /用户画像/);
  assert.match(String(recallText || ''), /Sony A7R IV/);

  if (shotDir) {
    await page.screenshot({ path: join(shotDir, 'v3-chat-recall-desktop.png') });
  }
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(150);
  const chatMobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(chatMobileOverflow <= 1, `360px 窄屏深度回忆折叠条不得横向溢出（实际溢出 ${chatMobileOverflow}px）`);
  if (shotDir) {
    await page.screenshot({ path: join(shotDir, 'v3-chat-recall-mobile360.png') });
  }
});
