/**
 * Memory v2 核心检索与增量去重回归套件（CONTRACT-V2）：
 *   1. 单元：中英相对时间窗解析、演进意图识别、ORM v8 四核心表（blocks / memoryIndex / blockAttachments / turnRecalls）双引擎幂等迁移；
 *   2. HTTP E2E：
 *      - 阶段 2 异步结构化提取（POST /api/memory/extract：寒暄零成本门控 indexed=2 + {entities, triggers} + 泛词拦截）；
 *      - 三路确定性召回（Entity B-tree / Trigger / Content），严格 7 字段同构 JSON 信封附着在 user 消息，零内部字段泄露；
 *      - 窗口级 turnRecalls 增量去重与前缀 KV 缓存保活（多轮不重注、历史轮信封原样回放、重生成复用、开新分支重算、L0 压缩水位线重置）；
 *      - 快速模式 5 统一只读工具客户端闭环（memory_read_block 读截断原文/reasoning）+ DeepSeek 非思考模式严禁与联网工具混发（400 守卫）；
 *   3. Playwright 浏览器 E2E（桌面 1280×800 + 手机 360×800 零溢出自查）：
 *      - 设置页结构化记忆索引状态徽章 `#structIndexPill`、自动提取开关与「立即提取」按钮；
 *      - 聊天区跨会话召回折叠条渲染与 360px 零横向溢出。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hasEvolutionIntent, parseTemporalWindow } from '../lib/recall.js';
import { openFileEngine } from '../lib/orm/file-engine.js';
import { openSqliteEngine } from '../lib/orm/sqlite-engine.js';
import { currentSchemaVersion, runMigrations } from '../lib/orm/migrations.js';
import { SCHEMA_VERSION } from '../lib/orm/schema.js';
import { sseEvents, startChatbot, TOKEN } from './helpers.mjs';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright'].filter(Boolean)) {
    try { return require(id); } catch { /* next */ }
  }
  return null;
}

/**
 * 多模式假 DeepSeek：
 *   - stream:false + 结构化索引提取器 -> 返回 { entities, triggers }
 *   - stream:false + 工作记忆提炼引擎 -> 返回 L0 WorkingMemory JSON
 *   - stream:true 主流：严格校验 DeepSeek 官方 400 约束（非思考模式严禁混发 client function 工具与 deepseek_web_search），
 *     并按需触发 1 轮 memory_read_block 客户端只读工具调用闭环。
 */
async function startV2FakeDeepSeek(t) {
  const state = {
    requests: [],
    extractRequests: [],
    mainStreamRequests: [],
    triggerToolCallOnNext: false,
    nextReply: '',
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
    const isStructExtract = body.stream === false && sysText.includes('结构化索引提取器');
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

    if (isStructExtract) {
      state.extractRequests.push(body);
      const userPrompt = String(body.messages?.[1]?.content || '');
      let out = { entities: [], triggers: [] };
      if (userPrompt.includes('Sony A7R IV') || userPrompt.includes('GFX100')) {
        out = {
          entities: ['Sony A7R IV', '35mm GM', '代码', '服务器'], // 含两个泛词用于校验代码侧过滤
          triggers: ['推荐全画幅相机镜头或摄影配件', '挑选旅行随身摄影器材组合'],
        };
      } else if (userPrompt.includes('玉露多肉') || userPrompt.includes('龟背竹')) {
        out = {
          entities: ['玉露多肉', '龟背竹'],
          triggers: ['询问家里养了哪些室内绿植盆栽'],
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: { role: 'assistant', content: JSON.stringify(out) },
        }],
        usage: { prompt_tokens: 160, completion_tokens: 45, total_tokens: 205 },
      }));
      return;
    }

    // 主聊天流：严禁将 client function 工具与 deepseek_web_search / deepseek_read_url 混发
    // （非思考模式官方报 400；思考模式官方静默屏蔽联网工具导致联网彻底失效）
    if (body.stream === true) {
      const hasWeb = Array.isArray(body.tools)
        && body.tools.some((x) => x.type === 'deepseek_web_search' || x.type === 'deepseek_read_url');
      const hasFn = Array.isArray(body.tools) && body.tools.some((x) => x.type === 'function');
      if (hasWeb && hasFn) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'client tools must not mix with deepseek_web_search / deepseek_read_url' } }));
        return;
      }
      state.mainStreamRequests.push(body);

      const toolMsgs = (body.messages || []).filter((m) => m.role === 'tool');
      // 快速模式客户端只读工具闭环：若本轮要求触发工具且尚无 tool 结果，先发 memory_read_block 调用
      if (state.triggerToolCallOnNext && hasFn && toolMsgs.length === 0) {
        const targetBlockId = state.triggerToolCallOnNext;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'tc_read_blk_1',
                type: 'function',
                function: {
                  name: 'memory_read_block',
                  arguments: JSON.stringify({ blockId: targetBlockId, part: 'reasoning' }),
                },
              }],
            },
          }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 210, completion_tokens: 30 },
        })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }

      if (toolMsgs.length > 0) {
        state.triggerToolCallOnNext = false;
        const toolResult = String(toolMsgs.at(-1)?.content || '');
        const verified = toolResult.includes('SECRET_REASONING_PROOF_777')
          ? '已通过 memory_read_block 核验到历史思考记录 SECRET_REASONING_PROOF_777。'
          : '未在工具返回中找到预期标记。';
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: verified } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 280, completion_tokens: 45 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
    }

    const last = String(body.messages?.at(-1)?.content || '');
    const overrideReply = state.nextReply;
    if (overrideReply) state.nextReply = '';
    const reply = overrideReply || (last.includes('摄影') || last.includes('相机')
      ? '结合你的 Sony A7R IV 与 35mm GM，推荐配一只 Godox V1 闪光灯。'
      : last.includes('好谢谢') || last === '好的谢谢'
        ? '不客气！'
        : '收到，已记录你的配置与偏好说明。');

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (last.includes('RECORD_REASONING_SEED')) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '内部推理核验：SECRET_REASONING_PROOF_777 端口绑定 127.0.0.1。' } }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 180, completion_tokens: 55 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, state };
}

test('V2 单元：中英相对时间窗解析、演进意图识别与 ORM v8 四表双引擎幂等迁移', async () => {
  const fixedNow = Date.parse('2026-06-15T12:00:00Z');
  const wZh = parseTemporalWindow('我最近两周一共去过几次健身房？', fixedNow);
  assert.equal(wZh.dateFrom, '2026-05-25', '最近两周应含 7 天缓冲（21 天）');
  assert.equal(wZh.dateTo, '2026-06-17');

  const wEn = parseTemporalWindow('How many plants did I acquire in the last month?', fixedNow);
  assert.equal(wEn.dateFrom, '2026-05-06', 'last month 应含 40 天回看缓冲');

  const wNone = parseTemporalWindow('青铜熔断器的恢复步骤是什么？', fixedNow);
  assert.equal(wNone.dateFrom, '');

  assert.equal(hasEvolutionIntent('我们之前为什么换掉旧方案，以前用的是什么？'), true);
  assert.equal(hasEvolutionIntent('What did we originally use before we switched?'), true);
  assert.equal(hasEvolutionIntent('帮我写一个二分查找函数'), false);

  // ORM v8 幂等迁移（File + SQLite 双栈）
  const tmpDir = await mkdtemp(join(tmpdir(), 'orm-v8-'));
  try {
    const fdb = openFileEngine(tmpDir);
    try {
      assert.equal(runMigrations(fdb), SCHEMA_VERSION);
      assert.ok(SCHEMA_VERSION >= 9);
      assert.equal(currentSchemaVersion(fdb), SCHEMA_VERSION);
      fdb.upsert('blocks', { id: 'b1', sessionId: 's1', userNodeId: 'u1', assistantNodeId: 'b1', isActive: 1, supersededBy: null, indexed: 0, createdAt: 100 });
      fdb.upsert('turnRecalls', { userNodeId: 'u1', sessionId: 's1', blockIdsJson: '["b0"]', payloadJson: '{"blocks":[]}' });
      assert.equal(fdb.get('blocks', { id: 'b1' })?.userNodeId, 'u1');
      assert.equal(fdb.get('turnRecalls', { userNodeId: 'u1' })?.sessionId, 's1');
    } finally {
      fdb.close();
    }

    const sqliteMod = await import('node:sqlite').catch(() => null);
    if (sqliteMod) {
      const sdb = openSqliteEngine(join(tmpDir, 'sq'), sqliteMod);
      try {
        assert.equal(runMigrations(sdb), SCHEMA_VERSION);
        assert.equal(runMigrations(sdb), SCHEMA_VERSION);
        const tables = new Set(
          sdb.queryRaw("SELECT name FROM sqlite_master WHERE type='table'").map((r) => String(r.name)),
        );
        for (const t of ['blocks', 'memoryIndex', 'blockAttachments', 'turnRecalls', 'memory_fts', 'attachment_fts']) {
          assert.ok(tables.has(t), `SQLite v8 必须建出 ${t}`);
        }
        assert.ok(!tables.has('userProfileFacts'), 'v8 不应再建已移除的 userProfileFacts 表');
        assert.ok(!tables.has('searchChunks'), 'v8 不应再建已移除的 searchChunks 表');
      } finally {
        sdb.close();
      }
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('V2 HTTP E2E：结构化提取、三路召回 7 字段 JSON、turnRecalls 增量去重、L0 压缩重置与快速模式只读工具闭环', async (t) => {
  const ds = await startV2FakeDeepSeek(t);
  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-ds-v2-test',
      STRUCT_AUTO_EXTRACT: '0',
    },
  });

  // 1. 种入两条会话：一条实体/器材信息（带 reasoning）、一条纯寒暄（应触发零成本门控 indexed=2）
  const evCam = await sseEvents(await bot.chat({
    message: 'RECORD_REASONING_SEED 我刚入手了一台 Sony A7R IV 相机和 35mm GM 镜头',
    model: 'deepseek-flash',
    recall: false,
  }));
  const sidCam = evCam.find((e) => e.type === 'session').sessionId;
  const blkCam = evCam.find((e) => e.type === 'end').assistantId;

  const evChat = await sseEvents(await bot.chat({
    message: '好的谢谢',
    model: 'deepseek-flash',
    recall: false,
  }));
  const sidChat = evChat.find((e) => e.type === 'session').sessionId;

  // 手动触发结构化提取队列：寒暄零 LLM 跳过（skipped>=1），相机块产出 entities/triggers 且过滤掉「代码/服务器」泛词
  const exRes = await (await fetch(`${bot.base}/api/memory/extract`, {
    method: 'POST',
    headers: bot.headers,
    body: JSON.stringify({ limit: 10 }),
  })).json();
  assert.equal(exRes.ok, true);
  assert.ok(exRes.processed >= 1, `应提取相机块，实际 ${JSON.stringify(exRes)}`);
  assert.ok(exRes.skipped >= 1, `纯寒暄块应零成本跳过，实际 ${JSON.stringify(exRes)}`);
  assert.equal(exRes.entitiesAdded, 2, '泛词「代码/服务器」必须被拦截，只保留 2 个有效实体');
  assert.equal(exRes.triggersAdded, 2);
  assert.ok(sidChat && ds.state.extractRequests.length === 1, '纯寒暄块绝不可触发 LLM 调用');

  // 2. 新会话发问：校验严格 7 字段同构 JSON 信封挂在 user 消息、不含内部 trigger/channel 字段
  const beforeRec = ds.state.mainStreamRequests.length;
  const evRec1 = await sseEvents(await bot.chat({
    message: '给我的 Sony A7R IV 推荐一些适合旅行的配件',
    model: 'deepseek-flash',
    useSearch: true, // 非思考 + 联网搜索开启 -> 同时验证 DeepSeek 400 守卫（绝不混发 client tools）
    thinking: false,
  }));
  const sidRec = evRec1.find((e) => e.type === 'session').sessionId;
  const uRec1 = evRec1.find((e) => e.type === 'user').id;
  const recallEvt1 = evRec1.find((e) => e.type === 'recall');
  assert.ok(recallEvt1 && recallEvt1.items.some((x) => x.blockId === blkCam), '应召回 Sony A7R IV 历史块');
  const req1Msgs = ds.state.mainStreamRequests[beforeRec].messages;
  assert.ok(!req1Msgs.filter((m) => m.role === 'system').some((m) => String(m.content).includes('[MEMORY_CONTEXT]')));
  const u1Content = String(req1Msgs.at(-1)?.content || '');
  const mEnv = u1Content.match(/\[MEMORY_CONTEXT\]\n([\s\S]+?)\n\[\/MEMORY_CONTEXT\]/);
  assert.ok(mEnv, '应在 user 消息附着 [MEMORY_CONTEXT] JSON 信封');
  const payload1 = JSON.parse(mEnv[1]);
  assert.deepEqual(Object.keys(payload1.blocks[0]).sort(), ['a', 'attachments', 'blockId', 'date', 'q', 'status', 'truncated']);
  assert.ok(!mEnv[1].includes('matchedTriggerText') && !mEnv[1].includes('triggerScore'), '绝不可向主模型泄露检索内部字段');

  // 3. 同一会话第 2 轮再问同一实体：turnRecalls 增量去重阻止重复注入 blkCam，且第 1 轮历史信封原样回放保 KV 缓存
  const beforeTurn2 = ds.state.mainStreamRequests.length;
  const evRec2 = await sseEvents(await bot.chat({
    sessionId: sidRec,
    message: '那 Sony A7R IV 选 35mm GM 滤镜要注意什么口径',
    model: 'deepseek-flash',
  }));
  const recallEvt2 = evRec2.find((e) => e.type === 'recall');
  assert.ok(!recallEvt2 || !recallEvt2.items.some((x) => x.blockId === blkCam), '窗口内已注入过的 blkCam 不得重复注入');
  const req2Msgs = ds.state.mainStreamRequests[beforeTurn2].messages;
  const replayedU1 = req2Msgs.find((m) => m.role === 'user');
  assert.equal(String(replayedU1?.content || ''), u1Content, '第 1 轮 user 消息的 [MEMORY_CONTEXT] 信封必须字节级原样回放以保前缀 KV 缓存');

  // 4. 重生成第 1 轮（regenFrom=uRec1）：直接复用该 userNode 已落账的 turnRecalls 信封
  const beforeRegen = ds.state.mainStreamRequests.length;
  await sseEvents(await bot.chat({
    sessionId: sidRec,
    regenFrom: uRec1,
    model: 'deepseek-flash',
  }));
  const regenU1 = ds.state.mainStreamRequests[beforeRegen].messages.find((m) => m.role === 'user');
  assert.equal(String(regenU1?.content || ''), u1Content, '重生成必须复用原轮 turnRecalls 信封');

  // 5. 从根节点另起新分支（parentId=null）：脱离旧分支窗口后，可以再次召回 blkCam
  const evBranch = await sseEvents(await bot.chat({
    sessionId: sidRec,
    parentId: null,
    message: '重新聊聊我的 Sony A7R IV 镜头升级方案',
    model: 'deepseek-flash',
  }));
  const branchRecall = evBranch.find((e) => e.type === 'recall');
  assert.ok(branchRecall && branchRecall.items.some((x) => x.blockId === blkCam), '切到根新分支后窗口清空，应重新允许召回 blkCam');

  // 5b. 联网搜索 + 思考模式同时开启时：只发官方服务端联网工具，绝不混发 client function tools（防服务端静默屏蔽联网）
  const beforeWebReq = ds.state.mainStreamRequests.length;
  await sseEvents(await bot.chat({
    message: '帮我查一下今天的汇率新闻',
    model: 'deepseek-flash',
    thinking: true,
    useSearch: true,
    recall: true,
  }));
  const webReqTools = ds.state.mainStreamRequests[beforeWebReq]?.tools || [];
  assert.ok(webReqTools.some((x) => x.type === 'deepseek_web_search'), '开启联网+思考时必须携带 deepseek_web_search');
  assert.ok(!webReqTools.some((x) => x.type === 'function'), '开启联网时严禁混发 client function tools，避免 DeepSeek 服务端静默吞掉联网工具');

  // 6. 快速模式 5 统一只读工具客户端闭环（关闭本轮联网时自动释放 MEMORY_TOOLS，调用 memory_read_block 读 reasoning）
  ds.state.triggerToolCallOnNext = blkCam;
  const evToolLoop = await sseEvents(await bot.chat({
    message: '帮我查一下之前 Sony A7R IV 那条回答的思考过程里记了什么核验码',
    model: 'deepseek-flash',
    thinking: true,
    useSearch: false,
  }));
  const toolDoneText = evToolLoop.filter((e) => e.type === 'content').map((e) => e.text).join('');
  assert.match(toolDoneText, /SECRET_REASONING_PROOF_777/, '快速模式主模型应能调用 memory_read_block(part=reasoning) 并拿到完整推理原文');

  // 7. 已压缩当前会话：水位线之前被移出上下文的原话不再位于 visibleBlockIds，可按需召回
  const sComp = (await sseEvents(await bot.chat({
    message: '第一轮核心项目代号是 PRE_WATERMARK_CODE_9988，请牢记',
    model: 'deepseek-flash',
    recall: false,
  }))).find((e) => e.type === 'session').sessionId;
  for (let i = 2; i <= 4; i += 1) {
    await sseEvents(await bot.chat({
      sessionId: sComp,
      message: `后续常规进度确认第 ${i} 轮，不含特殊代号`,
      model: 'deepseek-flash',
      recall: false,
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
  assert.ok(preWmRecall?.items?.some((it) => it.sessionId === sComp), '已压缩会话应允许召回水位线前的早期原话');
  const preWmMainText = JSON.stringify(ds.state.mainStreamRequests[beforePreWmMain]?.messages || []);
  assert.match(preWmMainText, /PRE_WATERMARK_CODE_9988/, '水位线前被移出上下文的原始代号必须能被按需捞回主模型');
});

test('V2 浏览器 E2E：设置页结构化索引卡片、手动提取、召回折叠条与桌面/360px 窄屏零溢出自查', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip('未安装 playwright（请设置 PLAYWRIGHT_MODULE）');
    return;
  }
  const ds = await startV2FakeDeepSeek(t);
  const bot = await startChatbot(t, {
    env: {
      DEEPSEEK_BASE_URL: ds.baseUrl,
      DEEPSEEK_API_KEY: 'sk-ds-ui-v2',
      STRUCT_AUTO_EXTRACT: '0',
    },
  });

  // 预种两条历史绿植/相机对话
  await sseEvents(await bot.chat({ message: '今天买了一盆玉露多肉盆栽和大叶龟背竹', model: 'deepseek-flash', recall: false }));
  await sseEvents(await bot.chat({ message: '我刚入手了一台 Sony A7R IV 相机和 35mm GM 镜头', model: 'deepseek-flash', recall: false }));

  const browser = await pw.chromium.launch();
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.addInitScript((tok) => { localStorage.setItem('ds.token', tok); }, TOKEN);
  await page.goto(bot.base, { waitUntil: 'networkidle' });

  // 1. 打开设置页：校验结构化记忆索引状态徽章并点击「立即提取」
  await page.click('#btnSettings');
  await page.click('[data-settings-tab="memory"]');
  await page.waitForSelector('#structIndexPill', { state: 'visible' });
  await page.waitForSelector('#btnExtractStructNow', { state: 'visible' });
  await page.click('#btnExtractStructNow');
  await page.waitForFunction(
    () => /\d+ 触发 · \d+ 实体/.test(document.getElementById('structIndexPill')?.textContent || '')
      && !(document.getElementById('structIndexPill')?.textContent || '').startsWith('0 触发 · 0 实体'),
    { timeout: 8_000 },
  );

  const shotDir = process.env.V3_SHOT_DIR || '';
  if (shotDir) {
    await mkdir(shotDir, { recursive: true });
    await page.locator('#structIndexPill').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(shotDir, 'v2-settings-desktop.png') });
  }

  // 切到 360×800 手机窄屏校验设置页无横向溢出
  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(150);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobileOverflow <= 1, `360px 窄屏设置页不得横向溢出（实际溢出 ${mobileOverflow}px）`);

  // 2. 回到桌面端关闭设置，发送跨会话问题并校验召回折叠条渲染与 360px 零溢出
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.click('#btnCloseSettings');
  await page.click('#btnNew');
  assert.equal(await page.getAttribute('#btnRecall', 'aria-pressed'), 'true', '跨会话召回默认应开启');
  await page.fill('#input', '给我的 Sony A7R IV 推荐一些适合旅行的摄影配件');
  await page.click('#btnSend');
  await page.waitForSelector('.recall-box .recall-head', { timeout: 10_000 });
  await page.click('.recall-box .recall-head');
  await page.waitForSelector('.recall-box.open .recall-item', { state: 'visible' });

  await page.setViewportSize({ width: 360, height: 800 });
  await page.waitForTimeout(150);
  const chatMobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(chatMobileOverflow <= 1, `360px 窄屏召回折叠条不得横向溢出（实际溢出 ${chatMobileOverflow}px）`);
  assert.deepEqual(pageErrors, [], `页面不应有 JS 异常：${pageErrors.join(' | ')}`);
});
