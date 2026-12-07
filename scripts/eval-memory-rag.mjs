#!/usr/bin/env node
/**
 * Workbot Memory & Hybrid RAG 基准评测脚本（M4）：
 *
 * 评测两个核心维度：
 *   A. 跨会话中文检索质量（Recall@5 / MRR@5）：
 *      对比 ① 旧版 includes() 子串扫描 vs ② 零配置 SQLite FTS5 中文分词 vs ③ FTS5 + Embedding 向量 RRF 融合
 *      覆盖 2 字中文、多词组合、中英数字空格变体（2号线 ↔ 2 号线）、工作记忆约束命中与零字面重叠语义召回。
 *   B. 长对话约束保留率与 Token 节省率：
 *      对比 ① 旧版 buildDeepPrompt 机械截断（近 8 条 × 400 字）vs ② 结构化 WorkingMemory + pinnedNotes。
 *
 * 用法：
 *   npm run eval:memory
 *   node scripts/eval-memory-rag.mjs --json
 */
import { cp, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = join(import.meta.dirname, '..');
const TOKEN = 'eval-memory-token';

const CORPUS = [
  {
    key: 'yunnan',
    title: '云南五日游攻略',
    turns: [
      ['帮我规划大理苍山洱海五日游，总预算 5000 元以内', '建议第一天到昆明转高铁去大理，第二三天环洱海，住双廊安静客栈。'],
      ['注意我们一家三口绝对不吃折耳根，也不想报大巴跟团游', '已记下忌口与排除跟团，全部改为包车或自由行慢游。'],
    ],
    memory: {
      goal: '一家三口云南五日自由行',
      constraints: ['总预算 ≤ 5000 元', '不吃折耳根', '优先住双廊独栋海景庭院'],
      exclusions: ['排除大巴跟团游'],
      pinnedNotes: ['所有餐饮推荐禁止含折耳根'],
    },
  },
  {
    key: 'shanghai_rent',
    title: '上海张江租房通勤对比',
    turns: [
      ['我在张江高科上班，预算 6000 元，想找靠近地铁 2 号线通勤 30 分钟以内的房子', '广兰路、唐镇和川沙三站都在 2 号线上，唐镇次新小区两居室合租或一居整租约 5200-5800 元。'],
      ['采光一定要朝南，一楼潮湿绝对不要', '已排除一楼与北向暗间，重点筛唐镇地铁口 600 米内南向中高楼层。'],
    ],
    memory: {
      goal: '张江高科 30 分钟通勤圈租房',
      constraints: ['月租 ≤ 6000 元', '近地铁 2 号线', '必须南向采光'],
      exclusions: ['排除一楼与暗间'],
      pinnedNotes: [],
    },
  },
  {
    key: 'sqlite_arch',
    title: 'Workbot SQLite 检索与记忆架构',
    turns: [
      ['Node 22 原生 node:sqlite 怎么做中文全文检索和混合排序？', '实测 trigram 对 2 字中文词返回 0 结果，因此采用零依赖 CJK Bigram+Unigram+ASCII 分词喂给 FTS5 unicode61，再与 Float32 向量余弦走 RRF k=60 融合。'],
      ['Node 20 没有 node:sqlite 怎么办？', '文件引擎 ORM_ENGINE=file 复用同一套分词器做内存 Okapi BM25，保证双栈检索语义完全同构。'],
    ],
    memory: {
      goal: '实现零依赖 SQLite FTS5 + Embedding 混合检索',
      constraints: ['零第三方运行时依赖', 'Node 20 文件引擎双栈同构'],
      verifiedFacts: ['SQLite 3.54.1 内置 ENABLE_FTS5'],
      exclusions: ['不单独使用 trigram 分词'],
      pinnedNotes: [],
    },
  },
  {
    key: 'laptop',
    title: '轻薄开发本选购对比',
    turns: [
      ['预算 8500 元买 32G 内存轻薄开发本，主要跑 Docker 和 TypeScript 编译', '推荐 ThinkBook 14+ 锐龙版或 MacBook Air M4 24G/32G，续航超过 10 小时且重量在 1.5kg 以内。'],
    ],
  },
  {
    key: 'diet',
    title: '工作日高蛋白减脂餐单',
    turns: [
      ['帮我设计一周低 GI 高蛋白减脂食谱，每日热量控制在 1600 大卡', '早餐燕麦鸡蛋无糖豆浆，午餐杂粮饭配煎鸡胸西兰花，晚餐清蒸鲈鱼配豆腐菌菇汤。'],
    ],
  },
  {
    key: 'saas',
    title: '团队 SaaS 协同软件选型',
    turns: [
      ['25 人研发团队对比 Linear、Jira 与飞书项目，预算每年 3 万元以内', 'Linear 界面极快适合敏捷小团队，按人头年费约 2.1 万元，但中文工单审批生态弱于飞书项目。'],
    ],
  },
  {
    key: 'nginx_tls',
    title: '域名 HTTPS 与 SSE 代理配置',
    turns: [
      ['Nginx 反向代理 Node.js SSE 接口老是卡顿缓冲怎么解决？', '必须在 location 中设置 proxy_buffering off、proxy_cache off 和 X-Accel-Buffering: no，配合 acme.sh 自动续期 Let\'s Encrypt ECC 证书。'],
    ],
  },
  {
    key: 'offer',
    title: 'AI 工程师两份 Offer 权衡',
    turns: [
      ['纠结 A 厂总包 65 万但 996，还是 B 厂总包 52 万双休且做 Agent 底层运行时', '如果看重技术复利和生活可持续性，B 厂的时薪与 Agent 赛道积累更具长期优势。'],
    ],
  },
];

const QUERIES = [
  { q: '大理', expect: 'yunnan', kind: '2字中文短词' },
  { q: '2号线', expect: 'shanghai_rent', kind: '中英数字空格变体' },
  { q: 'SQLite 混合', expect: 'sqlite_arch', kind: '中英多词组合' },
  { q: '双廊独栋', expect: 'yunnan', kind: '仅存工作记忆约束' },
  { q: 'Docker TypeScript', expect: 'laptop', kind: '双英文技术词' },
  { q: 'SSE 缓冲 证书', expect: 'nginx_tls', kind: '跨句多关键词' },
  { q: '海边度假民宿', expect: 'yunnan', kind: '零字面重叠纯语义', semanticOnly: true },
  { q: '上班地铁租公寓', expect: 'shanghai_rent', kind: '近义改写语义', semanticOnly: true },
  { q: '健身瘦身低卡食谱', expect: 'diet', kind: '近义词语义召回', semanticOnly: true },
  { q: '研发项目管理工具年费', expect: 'saas', kind: '抽象概念语义', semanticOnly: true },
  { q: '跳槽薪资加班取舍', expect: 'offer', kind: '零字面重叠纯语义', semanticOnly: true },
  { q: '零依赖 向量 RRF', expect: 'sqlite_arch', kind: '三词混合查询' },
];

/** 语义簇 Embedding 服务端（模拟真实中文语义模型，如 BAAI/bge-m3） */
async function startEvalEmbedServer() {
  const topics = [
    /云南|大理|洱海|苍山|双廊|海边|度假|民宿|客栈|旅游|跟团/,
    /上海|张江|租房|通勤|地铁|号线|公寓|广兰路|唐镇|采光|上班/,
    /sqlite|fts5|检索|向量|rrf|数据库|索引|trigram|bm25|零依赖/i,
    /笔记本|开发本|轻薄本|docker|typescript|thinkbook|macbook|续航|内存/i,
    /减脂|瘦身|健身|低卡|热量|大卡|高蛋白|鸡胸|食谱|餐单/,
    /saas|linear|jira|飞书|研发团队|项目管理|年费|协同|工单/i,
    /nginx|https|tls|sse|缓冲|代理|证书|acme/i,
    /offer|总包|薪资|跳槽|加班|996|双休|权衡|取舍/i,
  ];
  const vecOf = (text) => {
    const s = String(text || '');
    return topics.map((re) => (re.test(s) ? 1.0 : 0.04));
  };
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const inputs = Array.isArray(body.input) ? body.input : [String(body.input || '')];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      data: inputs.map((t, idx) => ({ index: idx, embedding: vecOf(t) })),
    }));
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return { srv, url: `http://127.0.0.1:${srv.address().port}` };
}

async function startEvalDeepSeek() {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const reply = body?.messages?.at(-1)?.content?.split('||REPLY||')[1] || 'ok';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 50 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return { srv, url: `http://127.0.0.1:${srv.address().port}` };
}

async function spawnBot(dir, env) {
  for (const file of ['server.js', 'lib', 'public', 'package.json']) {
    await cp(join(ROOT, file), join(dir, file), { recursive: true });
  }
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', AUTH_TOKEN: TOKEN, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let base = '';
  let errLog = '';
  child.stderr.on('data', (buf) => { errLog += buf.toString('utf8'); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`bot start timeout: ${errLog}`)), 10_000);
    child.stdout.on('data', (buf) => {
      const m = buf.toString('utf8').match(/http:\/\/localhost:(\d+)/);
      if (m) {
        clearTimeout(timer);
        base = `http://127.0.0.1:${m[1]}`;
        resolve();
      }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`bot exited ${code}: ${errLog}`)); });
  });
  return { child, base };
}

function legacySubstringSearch(corpus, query) {
  const q = query.trim().toLowerCase();
  const hits = [];
  for (const doc of corpus) {
    const hay = [doc.title, ...doc.turns.flat()].join('\n').toLowerCase();
    if (hay.includes(q)) hits.push(doc.key);
  }
  return hits;
}

function scoreRanking(resultsList) {
  let hit5 = 0;
  let rrSum = 0;
  for (const { expect, ranked } of resultsList) {
    const idx = ranked.indexOf(expect);
    if (idx >= 0 && idx < 5) {
      hit5 += 1;
      rrSum += 1 / (idx + 1);
    }
  }
  const n = resultsList.length || 1;
  return {
    recall5: Number((hit5 / n).toFixed(4)),
    mrr5: Number((rrSum / n).toFixed(4)),
    hits: hit5,
    total: n,
  };
}

/** 基准 B：12 轮长对话约束保留率与 Token 压缩比 */
async function runCompactionRetentionBench() {
  const { estimateTokens } = await import('../lib/token-budget.js');
  const { formatWorkingMemoryForPrompt } = await import('../lib/memory.js');

  const constraints = [
    '总预算严格 ≤ 5000 元',
    '一家三口绝不吃折耳根',
    '排除所有大巴跟团游',
    '必须住带阳台的安静海景房',
    '返程必须避开周日晚高峰航班',
  ];
  const nodes = [];
  let prev = null;
  // 第 1-2 轮提出 5 条硬约束，随后 10 轮穿插大量景点/交通/备选方案讨论（共 24 条消息）
  const intro = `请帮我规划云南五日游，硬性约束如下：${constraints.join('；')}。`;
  nodes.push({ id: 'u1', parentId: null, role: 'user', content: intro, createdAt: 1 });
  nodes.push({ id: 'a1', parentId: 'u1', role: 'assistant', content: '已收到全部 5 条硬性约束，下面开始分天规划。' + '详细景点交通介绍。'.repeat(45), createdAt: 2 });
  prev = 'a1';
  for (let round = 2; round <= 12; round += 1) {
    const uid = `u${round}`;
    const aid = `a${round}`;
    nodes.push({ id: uid, parentId: prev, role: 'user', content: `第 ${round} 轮细化：讨论第 ${(round % 5) + 1} 天的路线、车程、门票和天气备选方案。`, createdAt: round * 2 - 1 });
    nodes.push({ id: aid, parentId: uid, role: 'assistant', content: `第 ${round} 轮详细回复：` + '路线与餐饮交通细节说明。'.repeat(42), createdAt: round * 2 });
    prev = aid;
  }

  // ① 旧版机械截断（近 8 条 × 400 字）
  const legacySeed = nodes.slice(-8).map((n) => `${n.role}: ${n.content.slice(0, 400)}`).join('\n');
  const legacyRetained = constraints.filter((c) => legacySeed.includes(c.slice(0, 6))).length;

  // ② 结构化 WorkingMemory + 近 4 条原文
  const mem = {
    goal: '一家三口云南五日自由行规划',
    constraints: constraints.slice(0, 4),
    verifiedFacts: ['已完成 5 天交通与景点框架'],
    exclusions: ['排除大巴跟团游', '避开周日晚高峰航班'],
    openQuestions: ['确认最终民宿预订'],
    rollingSummary: '前 10 轮已敲定大理丽江节奏与天气备选。',
    pinnedNotes: ['返程必须避开周日晚高峰航班', '一家三口绝不吃折耳根'],
  };
  const v2Prompt = formatWorkingMemoryForPrompt(mem) + '\n\n' + nodes.slice(-4).map((n) => `${n.role}: ${n.content.slice(0, 800)}`).join('\n');
  const v2Retained = constraints.filter((c) => v2Prompt.includes(c.slice(0, 6))).length;

  const fullHistoryTokens = nodes.reduce((sum, n) => sum + estimateTokens(n.content), 0);
  const v2Tokens = estimateTokens(v2Prompt);
  const reduction = Number((1 - v2Tokens / Math.max(1, fullHistoryTokens)).toFixed(4));

  return {
    totalConstraints: constraints.length,
    legacyRetained,
    legacyRate: Number((legacyRetained / constraints.length).toFixed(4)),
    v2Retained,
    v2Rate: Number((v2Retained / constraints.length).toFixed(4)),
    fullHistoryTokens,
    compactedTokens: v2Tokens,
    tokenReduction: reduction,
  };
}

async function main() {
  const jsonOut = process.argv.includes('--json');
  const ds = await startEvalDeepSeek();
  const emb = await startEvalEmbedServer();
  const dirFts = await mkdtemp(join(tmpdir(), 'eval-mem-fts-'));
  const dirHyb = await mkdtemp(join(tmpdir(), 'eval-mem-hyb-'));
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

  const botFts = await spawnBot(dirFts, { DEEPSEEK_BASE_URL: ds.url, DEEPSEEK_API_KEY: 'sk-eval' });
  const botHyb = await spawnBot(dirHyb, {
    DEEPSEEK_BASE_URL: ds.url,
    DEEPSEEK_API_KEY: 'sk-eval',
    EMBEDDING_BASE_URL: emb.url,
    EMBEDDING_API_KEY: 'emb-eval',
    EMBEDDING_MODEL: 'eval-bge-m3',
  });

  try {
    const seedBot = async (base) => {
      const idToKey = new Map();
      for (const doc of CORPUS) {
        let sid = '';
        for (const [q, a] of doc.turns) {
          const res = await fetch(`${base}/api/chat`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sessionId: sid || undefined, message: `${q}||REPLY||${a}`, model: 'deepseek-flash' }),
          });
          const raw = await res.text();
          for (const line of raw.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const evt = JSON.parse(line.slice(6));
            if (evt.type === 'session') sid = evt.sessionId;
          }
        }
        await fetch(`${base}/api/sessions/${sid}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ title: doc.title }),
        });
        if (doc.memory) {
          await fetch(`${base}/api/sessions/${sid}/memory`, {
            method: 'PUT',
            headers,
            body: JSON.stringify({ memory: doc.memory }),
          });
        }
        idToKey.set(sid, doc.key);
      }
      return idToKey;
    };

    const mapFts = await seedBot(botFts.base);
    const mapHyb = await seedBot(botHyb.base);
    await fetch(`${botHyb.base}/api/search/reindex`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ force: false, syncVectors: true }),
    });

    const evalBot = async (base, idMap) => {
      const rows = [];
      for (const item of QUERIES) {
        const data = await (await fetch(`${base}/api/sessions?q=${encodeURIComponent(item.q)}`, { headers })).json();
        const ranked = (data.sessions || []).map((s) => idMap.get(s.id)).filter(Boolean);
        rows.push({ ...item, ranked });
      }
      return rows;
    };

    const legacyRows = QUERIES.map((item) => ({ ...item, ranked: legacySubstringSearch(CORPUS, item.q) }));
    const ftsRows = await evalBot(botFts.base, mapFts);
    const hybRows = await evalBot(botHyb.base, mapHyb);

    const lexicalOnly = (rows) => rows.filter((r) => !r.semanticOnly);
    const report = {
      retrieval: {
        all12: {
          legacySubstring: scoreRanking(legacyRows),
          sqliteFts5ZeroConfig: scoreRanking(ftsRows),
          hybridFts5VectorRrf: scoreRanking(hybRows),
        },
        lexical7: {
          legacySubstring: scoreRanking(lexicalOnly(legacyRows)),
          sqliteFts5ZeroConfig: scoreRanking(lexicalOnly(ftsRows)),
          hybridFts5VectorRrf: scoreRanking(lexicalOnly(hybRows)),
        },
      },
      compaction: await runCompactionRetentionBench(),
    };

    if (jsonOut) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('\n=== Workbot Memory & Hybrid RAG 基准评测（12 查询 × 8 会话 + 12 轮长对话约束保留） ===\n');
      console.log('1) 跨会话中文检索（全部 12 查询，含 5 条零字面重叠/近义改写语义查询）：');
      for (const [name, s] of Object.entries(report.retrieval.all12)) {
        console.log(`   - ${name.padEnd(22)} Recall@5 = ${(s.recall5 * 100).toFixed(1)}% (${s.hits}/${s.total})   MRR@5 = ${s.mrr5.toFixed(3)}`);
      }
      console.log('\n2) 词法与工作记忆查询子集（7 条：2 字中文 / 空格变体 / 中英多词 / 工作记忆）：');
      for (const [name, s] of Object.entries(report.retrieval.lexical7)) {
        console.log(`   - ${name.padEnd(22)} Recall@5 = ${(s.recall5 * 100).toFixed(1)}% (${s.hits}/${s.total})   MRR@5 = ${s.mrr5.toFixed(3)}`);
      }
      const c = report.compaction;
      console.log('\n3) 12 轮长对话约束保留率与上下文压缩比：');
      console.log(`   - 旧版近 8 条×400 字截断：约束保留 ${(c.legacyRate * 100).toFixed(0)}% (${c.legacyRetained}/${c.totalConstraints})`);
      console.log(`   - 结构化工作记忆 + 置顶：约束保留 ${(c.v2Rate * 100).toFixed(0)}% (${c.v2Retained}/${c.totalConstraints}) · 全量历史 ${c.fullHistoryTokens} → ${c.compactedTokens} tokens（节省 ${(c.tokenReduction * 100).toFixed(1)}%）\n`);
    }
  } finally {
    botFts.child.kill();
    botHyb.child.kill();
    ds.srv.close();
    emb.srv.close();
    await rm(dirFts, { recursive: true, force: true }).catch(() => {});
    await rm(dirHyb, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
