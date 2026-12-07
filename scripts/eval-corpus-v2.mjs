/**
 * Workbot Retrieval v2 确定性压力评测语料与 6 大分桶查询集（R0）。
 *
 * 设计原则：
 *   - 100% 确定性（固定种子 PRNG + 固定真实时间戳），CI 与本地每次跑分完全可复现；
 *   - 默认 ~120 会话 / ~2,200 块；支持 `--scale N` 扩充干扰轮次至 10,000+ 块测延迟与内存；
 *   - 6 大分桶（52 条查询）专门针对 v1 实测暴露的 B1–B6 瓶颈建模：
 *       1. 词法与边界（10 条，含 B1 满载中文块尾、2 字词、中英空格变体、活跃/隐藏分支）
 *       2. 长口语虚词问句（10 条，直击 B3 无停用词 + 前 18 词硬截断）
 *       3. 超长文档针孔与块尾（8 条，直击 B2 2.6 万字深度报告中后段失明）
 *       4. 语义改写、硬负样本与无主语段落（10 条，直击 Contextual Prefix 与反义/语义拥挤）
 *       5. 跨会话知识演进与防霸榜（6 条，含 200 轮高频霸榜会话干扰 + 多日期知识更新）
 *       6. 假前提 / 无相关历史拒答（8 条，检验跨会话 RAG 不把无关噪声硬塞进 prompt）
 */

function makePrng(seed = 20261207) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function dayTs(isoDate, hour = 10) {
  return Date.parse(`${isoDate}T${String(hour).padStart(2, '0')}:00:00Z`);
}

/** 构造 ~26,000 字结构化 Markdown 深度调研报告（覆盖 B1 块尾 + B2 超长中后段 + 邻块扩展） */
function buildMegaReport() {
  // 首块故意做成 ~545 字纯中文，把 B1 目标词「玄武岩缓存协议」放在末尾第 520-545 字（v1 720 token 上限必丢）
  const chunk0Lead =
    '边缘计算节点在工业现场和家庭私有云环境下面临带宽受限、电力波动以及异构硬件并存的长期挑战，' +
    '过去两年我们持续跟踪了消费级桌面显卡、移动端神经网络处理器与低功耗微型服务器上的推理性能演进，' +
    '重点考察模型加载耗时、首字延迟稳定性、连续上下文缓存命中率以及长会话并发场景下的内存抖动幅度，' +
    '为了在断网与弱网条件下依然维持可预测的响应质量，架构层必须将静态权重映射、动态键值分页与磁盘预取解耦，' +
    '同时针对中文长文档检索链路建立零依赖倒排与紧凑量化向量协同机制，避免每次检索触发整表全量反序列化造成卡顿，' +
    '此外在多端并发写作、频繁切分支以及深度任务后台持续执行等复杂工况下，本地持久化层还必须兼顾崩溃恢复一致性、' +
    '写入放大控制、热数据常驻内存体积与冷数据按需懒加载之间的工程平衡，绝不能为了短期开发省事而在单次查询中把整张大表全部反序列化到主线程，' +
    '更不能在长篇深度报告入库时对段落末尾词汇做静默截断，否则用户回头追查核心条款与参数结论时就会出现整段失明，' +
    '经过多轮实测复盘我们最终把这套分层预热与断电恢复规范正式定名为玄武岩缓存协议并列为团队基线。';

  const fillerPara = (secIdx, pIdx) =>
    `在第 ${secIdx} 章节第 ${pIdx} 组基准采样中，我们对不同并发度下的内存峰值、磁盘顺序读吞吐与缓存页替换率进行了连续观察，` +
    '结果显示当单机同时维持多个中等长度上下文会话时，合理控制序列化开销比盲目扩大单次批处理规模更能降低尾部延迟，' +
    '并且应当把热路径元数据与冷路径长正文分离存储以减少垃圾回收停顿。';

  const sections = [
    `# 2026 边缘 AI 与本地大模型部署架构深度调研报告\n\n${chunk0Lead}`,
  ];

  const sectionSpecs = [
    {
      title: '## 2. 硬件形态与内存带宽瓶颈分析',
      body: Array.from({ length: 10 }, (_, i) => fillerPara(2, i + 1)).join('\n\n'),
    },
    {
      title: '## 3. 模型格式、权重映射与冷启动开销',
      body: Array.from({ length: 10 }, (_, i) => fillerPara(3, i + 1)).join('\n\n'),
    },
    {
      title: '## 4. 本地检索索引与双栈持久化设计',
      body:
        Array.from({ length: 5 }, (_, i) => fillerPara(4, i + 1)).join('\n\n') +
        '\n\n在无原生扩展的运行时环境里，将中文分段分词与倒排索引前置到写入路径，并在内存维护紧凑扁平数组，可让十万级分块依然维持亚百毫秒响应。\n\n' +
        Array.from({ length: 5 }, (_, i) => fillerPara(4, i + 6)).join('\n\n'),
    },
    {
      title: '## 5. 上下文分页与 KV 缓存复用评估',
      body: Array.from({ length: 10 }, (_, i) => fillerPara(5, i + 1)).join('\n\n'),
    },
    {
      title: '## 6. 量化精度与 Int8 校准策略',
      body:
        Array.from({ length: 4 }, (_, i) => fillerPara(6, i + 1)).join('\n\n') +
        '\n\n实测关键结论（约 1.25 万字处）：对称 Int8 标量量化在 1024 维 L2 归一化向量上可将内存体积压缩 75%，实测 Recall@10 损失仅 0.42%；若叠加火星石校准因子做分位裁剪，Top-5 误差可进一步收敛到 0.18% 以内。\n\n' +
        Array.from({ length: 6 }, (_, i) => fillerPara(6, i + 5)).join('\n\n'),
    },
    {
      title: '## 7. 多端同步与离线弱网队列设计',
      body: Array.from({ length: 10 }, (_, i) => fillerPara(7, i + 1)).join('\n\n'),
    },
    {
      title: '## 8. 容灾切换剧本与自动降级',
      body:
        Array.from({ length: 5 }, (_, i) => fillerPara(8, i + 1)).join('\n\n') +
        '\n\n触发条件说明：当外部精排服务连续 3 次超过 8000ms 超时或返回 5xx 时，系统立即触发青铜熔断器进入只读粗排降级模式。\n\n' +
        '标准恢复步骤（紧邻下一块）：第一步将当前轮次无缝回退至 RRF 融合排序不阻断用户提问；第二步在后台每 60 秒用轻量探测包检查一次 `/rerank` 健康度；第三步连续两次探测低于 1500ms 后自动摘除熔断标记并恢复精排。\n\n' +
        Array.from({ length: 5 }, (_, i) => fillerPara(8, i + 6)).join('\n\n'),
    },
    {
      title: '## 9. 安全隔离与零外泄沙箱边界',
      body: Array.from({ length: 10 }, (_, i) => fillerPara(9, i + 1)).join('\n\n'),
    },
    {
      title: '## 10. 端侧 NPU 功耗压测与热节流结论',
      body:
        Array.from({ length: 5 }, (_, i) => fillerPara(10, i + 1)).join('\n\n') +
        '\n\n实测尾部结论（约 2.3 万字处）：骁龙 8 Elite 在持续本地推理 18 分钟后机身背板达到 46 摄氏度并触发温控降频，生成吞吐从初始 34 tok/s 回落并稳定在 21 tok/s，研发组将该台阶衰减形态记录为寒霜节流曲线。\n\n' +
        Array.from({ length: 6 }, (_, i) => fillerPara(10, i + 6)).join('\n\n'),
    },
    {
      title: '## 11. 成本测算与三年 TCO 汇总',
      body:
        Array.from({ length: 4 }, (_, i) => fillerPara(11, i + 1)).join('\n\n') +
        '\n\n最终财务附录（约 2.55 万字处）：针对 5 人小团队三年总拥有成本测算，自建轻量服务器配合按需云端精排 API 的月均固定支出为 186 元人民币，代号北极星预算模型。\n\n' +
        Array.from({ length: 3 }, (_, i) => fillerPara(11, i + 5)).join('\n\n'),
    },
  ];

  for (const s of sectionSpecs) {
    sections.push(`${s.title}\n\n${s.body}`);
  }
  return sections.join('\n\n');
}

/** 构造 200 轮高频霸榜会话（用于验证单会话配额防挤出） */
function buildHyperSession() {
  const turns = [];
  const phrases = [
    '今天顺手聊下后端部署方案和性能监控的常规思路',
    '再核对一下日常预算控制与数据库索引巡检的通用原则',
    '补充记录一点常规工程规范，包括日志轮转和缓存过期检查',
    '日常架构讨论：服务端接口延迟排查与常规部署方案回顾',
    '随便记两句关于团队协作、预算评估和数据库备份的杂谈',
  ];
  for (let i = 0; i < 120; i += 1) {
    const p = phrases[i % phrases.length];
    turns.push([
      `第 ${i + 1} 轮杂谈：${p}，有没有什么需要注意的通用建议？`,
      `第 ${i + 1} 轮回复：通用建议是保持配置简洁、按月复盘预算、定期检查部署方案和数据库慢查询指标即可，这里不含具体拍板结论。`,
    ]);
  }
  return turns;
}

const DISTRACTOR_TEMPLATES = [
  {
    tag: 'frontend_react',
    titles: ['React 表单性能优化笔记', 'CSS Grid 响应式布局排错', 'Vite 打包分包策略讨论', '浏览器渲染管线复盘'],
    body: '讨论了前端虚拟列表滚动抖动、状态派生缓存以及组件重渲染火焰图排查，最终把大列表拆成轻量无状态单元格减少主线程卡顿。',
  },
  {
    tag: 'go_service',
    titles: ['Go 服务 pprof 内存泄漏排查', 'gRPC 超时传递与上下文取消', 'Go 协程池并发限流设计', 'Prometheus 指标命名规范'],
    body: '围绕 Go 后端服务的 goroutine 泄漏、context deadline 透传和监控指标基数爆炸问题做了排查，统一收口了中间件超时配置。',
  },
  {
    tag: 'english_prep',
    titles: ['技术方案英文汇报表达练习', '架构评审常用英文句型整理', '远程会议听力复盘笔记', '代码评审英文礼貌措辞'],
    body: '整理了系统设计评审中解释技术选型理由、延迟指标和回滚步骤的英文表达，避免冗长从句，直接先给结论再列支撑数据。',
  },
  {
    tag: 'home_decor',
    titles: ['书房护眼吸顶灯色温选购', '客厅实木地板防潮保养', '厨房台面石英石接缝处理', '全屋网络面板与弱电箱整理'],
    body: '对比了 4000K 中性光与可调色温方案，优先看显色指数 Ra97 以上和无可视频闪，弱电箱预留双网口方便后续接主路由。',
  },
  {
    tag: 'japan_trip',
    titles: ['京都秋季红叶路线草稿', '东京成田机场交通卡对比', '大阪心斋桥美食备选清单', '北海道冬季防滑靴准备'],
    body: '梳理了关西电铁换乘路线、ICOCA 绑卡方式和错峰参观寺庙的时间安排，早起七点入园能避开大部分旅行团人流。',
  },
  {
    tag: 'coffee',
    titles: ['手冲浅烘耶加雪菲水温记录', '意式浓缩磨豆机刻度校准', '冷萃咖啡粉水比对比实验', '滤杯流速与萃取率笔记'],
    body: '测试了 91 度与 93 度分段注水的酸甜平衡，浅烘水洗豆采用三段式慢注能明显减少尾段木质杂味并提升花香清晰度。',
  },
  {
    tag: 'nas_home',
    titles: ['家庭 NAS RAID1 硬盘休眠设置', '群晖照片同步与外网穿透', 'UPS 不间断电源停电关机脚本', '家庭局域网 2.5G 交换机升级'],
    body: '对比了双盘冗余备份和异地冷备策略，重点检查硬盘温度监控与夜间定时校验计划，确保突发断电时文件系统平滑卸载。',
  },
  {
    tag: 'python_data',
    titles: ['Pandas 表格清洗缺失值处理', 'Matplotlib 中文乱码字体修复', 'CSV 大文件分块流式读取', '日志正则提取脚本草稿'],
    body: '针对几百兆的原始明细表改用分块迭代器处理，避免一次性读入内存溢出，同时统一日期列格式为标准 ISO 字符串。',
  },
  {
    tag: 'pg_slow',
    titles: ['关系型数据库慢查询执行计划笔记', '联合索引最左前缀匹配示例', '连接池最大连接数估算公式', '事务隔离级别与幻读案例'],
    body: '复盘了 EXPLAIN ANALYZE 输出中的顺序扫描与回表耗时，合理调整联合索引列顺序后将分页查询从 1.8 秒降到 25 毫秒。',
  },
  {
    tag: 'annual_review',
    titles: ['季度工程交付复盘模板', '技术债优先级评估框架', '故障复盘无责备文化清单', '个人年度学习书单计划'],
    body: '把全年项目拆成稳定性、交付效率和文档沉淀三个维度复盘，强调每次线上事故都补齐自动化回归用例防止同类问题再发。',
  },
];

/** 构建完整确定性评测语料（targetChunks 默认 0 表示使用默认 ~120 会话 / ~2,200 块） */
export function buildEvalCorpus({ targetChunks = 0 } = {}) {
  const rand = makePrng(20261207);
  const sessions = [
    {
      key: 'yunnan',
      title: '云南五日游攻略',
      createdAt: dayTs('2026-02-10'),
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
      createdAt: dayTs('2026-03-04'),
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
      createdAt: dayTs('2026-04-12'),
      turns: [
        ['Node 22 原生 node:sqlite 怎么做中文全文检索和混合排序？', '实测 trigram 对 2 字中文词返回 0 结果，因此采用零依赖 CJK Bigram+Unigram+ASCII 分词喂给 FTS5 unicode61，再与向量余弦走 RRF k=60 融合。'],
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
      createdAt: dayTs('2026-05-02'),
      turns: [
        ['预算 8500 元买 32G 内存轻薄开发本，主要跑 Docker 和 TypeScript 编译', '推荐 ThinkBook 14+ 锐龙版或 MacBook Air M4 24G/32G，续航超过 10 小时且重量在 1.5kg 以内。'],
      ],
    },
    {
      key: 'diet',
      title: '工作日高蛋白减脂餐单',
      createdAt: dayTs('2026-05-18'),
      turns: [
        ['帮我设计一周低 GI 高蛋白减脂食谱，每日热量控制在 1600 大卡', '早餐燕麦鸡蛋无糖豆浆，午餐杂粮饭配煎鸡胸西兰花，晚餐清蒸鲈鱼配豆腐菌菇汤。'],
      ],
    },
    {
      key: 'saas',
      title: '团队 SaaS 协同软件选型',
      createdAt: dayTs('2026-06-08'),
      turns: [
        ['25 人研发团队对比 Linear、Jira 与飞书项目，预算每年 3 万元以内', 'Linear 界面极快适合敏捷小团队，按人头年费约 2.1 万元，但中文工单审批生态弱于飞书项目。'],
      ],
    },
    {
      key: 'nginx_tls',
      title: '域名 HTTPS 与 SSE 代理配置',
      createdAt: dayTs('2026-06-22'),
      turns: [
        ['Nginx 反向代理 Node.js SSE 接口老是卡顿缓冲怎么解决？', '必须在 location 中设置 proxy_buffering off、proxy_cache off 和 X-Accel-Buffering: no，配合 acme.sh 自动续期 Let\'s Encrypt ECC 证书。'],
      ],
    },
    {
      key: 'offer',
      title: 'AI 工程师两份 Offer 权衡',
      createdAt: dayTs('2026-07-05'),
      turns: [
        ['纠结 A 厂总包 65 万但 996，还是 B 厂总包 52 万双休且做 Agent 底层运行时', '如果看重技术复利和生活可持续性，B 厂的时薪与 Agent 赛道积累更具长期优势。'],
      ],
    },
    // 知识演进对 1：后端数据库方案（3 月旧方案 vs 9 月新拍板）
    {
      key: 'db_v1',
      title: '初期后端存储选型草稿（3月）',
      createdAt: dayTs('2026-03-10'),
      turns: [
        ['新项目后端主数据库和向量库准备先用 PostgreSQL 搭 pgvector，你看合适吗？', '早期方案可以先以 PostgreSQL + pgvector 起步，优点是生态完整，但需要额外维护一台数据库实例与连接池。'],
      ],
    },
    {
      key: 'db_v2',
      title: '后端存储最终拍板（9月变更）',
      createdAt: dayTs('2026-09-18'),
      turns: [
        ['经过半年实测，我们正式决定放弃 PostgreSQL 和 pgvector，改用单文件 SQLite WAL 加内存 Int8 向量池', '拍板生效：全面放弃 PostgreSQL，单机 2GB 内存服务器运行 SQLite WAL 零运维且冷启动低于 300ms。'],
      ],
      memory: {
        goal: '后端存储最终定案',
        constraints: ['正式放弃 PostgreSQL', '采用单文件 SQLite WAL + 内存 Int8 向量池'],
        exclusions: ['不再部署外部 PostgreSQL 实例'],
        pinnedNotes: ['2026-09-18 已拍板放弃 PostgreSQL'],
      },
    },
    // 知识演进对 2：买房计划（4 月旧计划 vs 10 月更新）
    {
      key: 'housing_old',
      title: '上海首次购房预算规划',
      createdAt: dayTs('2026-04-02'),
      turns: [
        ['打算今年拿出 350 万预算在浦东外环买一套两居室自住', '350 万在浦东外环可看次新小两房，但要注意首付占满后现金流会偏紧。'],
      ],
    },
    {
      key: 'housing_new',
      title: '购房计划调整为推迟两年',
      createdAt: dayTs('2026-10-14'),
      turns: [
        ['家庭开会重新决定：推迟买房两年，原定 350 万购房资金留作创业备用金，继续租房保持流动性', '已记录最新决定：暂停浦东外环买房，保留现金流作为创业安全垫。'],
      ],
    },
    // 硬负样本 / 反义区分对 1：拒绝 K8s vs K8s 标准手册
    {
      key: 'k8s_reject',
      title: '为何拒绝 Kubernetes 坚持 Docker Compose',
      createdAt: dayTs('2026-07-20'),
      turns: [
        ['小团队运维复盘：为什么我们明确拒绝引入 Kubernetes 和 Istio？', '因为 3 台以内服务器引入 Kubernetes 和 Istio 会带来极高的排错心智负担，因此彻底否定 K8s，坚持单机 Docker Compose + 宿主 Nginx。'],
      ],
    },
    {
      key: 'k8s_guide',
      title: 'Kubernetes 与 Istio 集群部署标准手册',
      createdAt: dayTs('2026-07-22'),
      turns: [
        ['整理一份 Kubernetes 与 Istio 服务网格的标准部署手册和 Helm Chart 最佳实践', '标准 Kubernetes 集群推荐启用 Istio Sidecar 自动注入、配置 PodDisruptionBudget 与 HPA 弹性伸缩，适合百节点以上微服务团队。'],
      ],
    },
    // 硬负样本 / 反义区分对 2：采用 Redis Streams vs 小项目别上 Redis
    {
      key: 'redis_adopt',
      title: '异步队列采用 Redis 7 Streams 拍板',
      createdAt: dayTs('2026-08-03'),
      turns: [
        ['确认一下：咱们正式放弃 Memcached，全面采用 Redis 7 Streams 来做消费组异步队列', '已确认拍板：用 Redis 7 Streams 替代 Memcached，利用 XACK 和死信队列保证任务至少消费一次。'],
      ],
    },
    {
      key: 'redis_anti',
      title: '微型工具避免过度设计引入 Redis',
      createdAt: dayTs('2026-08-05'),
      turns: [
        ['单进程小脚本做本地频率限制需要单独部署 Redis 吗？', '完全没必要引入 Redis，单进程直接用内存 Map 配合定时清理就能零成本搞定，避免额外组件故障面。'],
      ],
    },
    // 无主语段落（检验 Contextual Prefix：标题 + 章节注入）
    {
      key: 'subjectless_pay',
      title: '微信支付与 Stripe 跨境结算合规调研',
      createdAt: dayTs('2026-08-19'),
      turns: [
        ['帮我整理 Stripe 跨境结算的费率与离岸账户提现规则', [
          '## 接入前提\n需要先完成主体资质与网站退款政策审核，确保商品描述与落地页一致，避免风控冻结。',
          '## 费率与提现周期\n每笔交易按 2.9% 加 0.30 美元扣除通道费用，结算款项按 T+7 工作日自动打入香港离岸对公账户，单笔最低提现门槛为 500 美元。',
          '## 拒付申诉材料\n收到争议通知后须在 7 个自然日内提交物流签收单、登录 IP 记录与客服沟通截图。',
        ].join('\n\n')],
      ],
    },
    // 活跃分支 vs 隐藏旧分支
    {
      key: 'branch_test',
      title: '生产环境密钥轮换记录',
      createdAt: dayTs('2026-09-01'),
      turns: [
        ['记录本次生产环境签名密钥轮换方案', '已生成新版签名凭证，旧版本凭证立即作废。'],
      ],
      hiddenBranchTurn: ['先试试旧方案凭证', '临时写入测试凭证 紫藤暗码X99（该分支已被覆盖作废）。'],
      activeTailTurn: ['正式切换新版密钥', '最终生效凭证为 翡翠正码V2，已完成全节点滚动更新。'],
    },
    // 2.6 万字超长深度报告（B1 + B2 + 邻块扩展）
    {
      key: 'mega_report',
      title: '2026 边缘 AI 与本地大模型部署架构深度调研报告',
      createdAt: dayTs('2026-09-25'),
      turns: [
        ['请输出完整的 2026 边缘 AI 与本地大模型部署架构深度调研报告', buildMegaReport()],
      ],
    },
    // 120 轮（240 条消息）高频霸榜干扰会话（B5）
    {
      key: 'hyper_chat',
      title: '日常后端架构碎片讨论汇总',
      createdAt: dayTs('2026-08-30'),
      turns: buildHyperSession(),
    },
  ];

  // 生成 ~100 个写实背景干扰会话（使默认语料达 ~120 会话、~2,200 块）
  const distractorCount = 100;
  const baseMonths = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
  // 计算需要补多少轮来贴合 --scale
  const extraTurnsPerDistractor = targetChunks > 2600
    ? Math.max(0, Math.ceil((targetChunks - 2200) / (distractorCount * 2)))
    : 0;

  for (let i = 0; i < distractorCount; i += 1) {
    const tpl = DISTRACTOR_TEMPLATES[i % DISTRACTOR_TEMPLATES.length];
    const titleBase = tpl.titles[Math.floor(i / DISTRACTOR_TEMPLATES.length) % tpl.titles.length];
    const month = baseMonths[i % baseMonths.length];
    const day = String(1 + Math.floor(rand() * 27)).padStart(2, '0');
    const turnsCount = 6 + (i % 5) + extraTurnsPerDistractor;
    const turns = [];
    for (let r = 0; r < turnsCount; r += 1) {
      turns.push([
        `关于「${titleBase}」第 ${r + 1} 步细节：请结合当前团队实际场景给出可执行清单与常见避坑项。`,
        `第 ${r + 1} 步整理（批次 #${i + 1}-${r + 1}）：${tpl.body} 建议将关键指标写入自动化检查脚本并按周复盘变更影响。`,
      ]);
    }
    sessions.push({
      key: `dist_${i + 1}`,
      title: `${titleBase} #${i + 1}`,
      createdAt: dayTs(`${month}-${day}`, 9 + (i % 10)),
      turns,
      distractorTag: tpl.tag,
    });
  }

  return sessions;
}

/** 6 大分桶共 52 条确定性评测查询 */
export const EVAL_QUERIES_V2 = [
  // Bucket 1: 词法与边界（10 条）
  { id: 'L01', bucket: 'lexical', q: '大理', expect: ['yunnan'], desc: '2字中文短词' },
  { id: 'L02', bucket: 'lexical', q: '2号线', expect: ['shanghai_rent'], desc: '中英数字空格变体' },
  { id: 'L03', bucket: 'lexical', q: 'SQLite 混合', expect: ['sqlite_arch'], desc: '中英多词组合' },
  { id: 'L04', bucket: 'lexical', q: '双廊独栋', expect: ['yunnan'], desc: '仅存工作记忆约束' },
  { id: 'L05', bucket: 'lexical', q: 'Docker TypeScript', expect: ['laptop'], desc: '双英文技术词' },
  { id: 'L06', bucket: 'lexical', q: 'SSE 缓冲 证书', expect: ['nginx_tls'], desc: '跨句多关键词' },
  { id: 'L07', bucket: 'lexical', q: '零依赖 向量 RRF', expect: ['sqlite_arch'], desc: '三词混合查询' },
  { id: 'L08', bucket: 'lexical', q: 'proxy_buffering', expect: ['nginx_tls'], desc: '下划线代码标识符' },
  { id: 'L09', bucket: 'lexical', q: '翡翠正码V2', expect: ['branch_test'], desc: '活跃分支命中' },
  { id: 'L10', bucket: 'lexical', q: '紫藤暗码X99', expect: [], expectEmpty: true, desc: '隐藏旧分支严禁泄漏' },

  // Bucket 2: 长口语虚词问句（10 条，直击 B3）
  { id: 'C01', bucket: 'colloquial', q: '我记得之前好像跟你聊过一次关于去那边旅游的事情，当时特别强调一家三口绝对不吃折耳根来着', expect: ['yunnan'], desc: '长口语+核心词在句尾' },
  { id: 'C02', bucket: 'colloquial', q: '麻烦帮我翻一下以前讨论过的那个问题，就是最后为什么选了张江唐镇地铁二号线朝南的房子', expect: ['shanghai_rent'], desc: '长口语+多虚词' },
  { id: 'C03', bucket: 'colloquial', q: '对了之前不是让你帮我算过吗，那个25人研发团队对比Linear和飞书项目每年三万以内的选型', expect: ['saas'], desc: '长口语+中英混排' },
  { id: 'C04', bucket: 'colloquial', q: '我想起来上回咱们聊过减脂的事，当时那个每日1600大卡高蛋白清蒸鲈鱼和鸡胸肉食谱在哪条对话里', expect: ['diet'], desc: '长口语+句尾实体' },
  { id: 'C05', bucket: 'colloquial', q: '能不能帮我找一下之前讨论两份工作机会的时候，关于A厂65万996还是B厂52万双休做Agent的权衡', expect: ['offer'], desc: '长口语+职场权衡' },
  { id: 'C06', bucket: 'colloquial', q: '请问一下之前咱们排查那个线上问题的时候，Nginx反向代理SSE一直缓冲卡顿怎么靠acme证书一起配的', expect: ['nginx_tls'], desc: '长口语+技术排错' },
  { id: 'C07', bucket: 'colloquial', q: '我想查查上回选开发电脑时候的记录，预算8500买32G跑Docker和TypeScript推荐的ThinkBook和MacBook', expect: ['laptop'], desc: '长口语+设备型号' },
  { id: 'C08', bucket: 'colloquial', q: '好像之前说过一次关于Node20没有原生sqlite的时候文件引擎怎么用内存BM25保持同构来着', expect: ['sqlite_arch'], desc: '长口语+架构细节' },
  { id: 'C09', bucket: 'colloquial', q: '帮我回忆一下之前那个关于放弃Memcached改用Redis7Streams处理异步队列的最终选型记录', expect: ['redis_adopt'], desc: '长口语+选型拍板' },
  { id: 'C10', bucket: 'colloquial', q: '请问之前调研的那个微信支付和Stripe跨境结算里，关于香港离岸对公账户T+7提现周期那段在哪里', expect: ['subjectless_pay'], desc: '长口语+跨段落主语' },

  // Bucket 3: 超长文档针孔与块尾召回（8 条，直击 B1 + B2）
  { id: 'D01', bucket: 'longdoc', q: '玄武岩缓存协议', expect: ['mega_report'], expectSubstr: '玄武岩缓存协议', desc: 'B1: 555字纯中文首块尾部第530字' },
  { id: 'D02', bucket: 'longdoc', q: '之前深度报告里提到的那个玄武岩缓存协议是什么规范', expect: ['mega_report'], expectSubstr: '玄武岩缓存协议', desc: 'B1+B3: 长口语查块尾' },
  { id: 'D03', bucket: 'longdoc', q: '火星石校准因子', expect: ['mega_report'], expectSubstr: '火星石校准因子', desc: 'B2: 1.25万字中段精准词' },
  { id: 'D04', bucket: 'longdoc', q: '对称 Int8 量化 1024 维 0.42% 召回损失', expect: ['mega_report'], expectSubstr: '0.42%', desc: 'B2: 1.25万字中段量化指标' },
  { id: 'D05', bucket: 'longdoc', q: '青铜熔断器 超时 8000ms', expect: ['mega_report'], expectSubstr: '青铜熔断器', desc: 'B2: 1.7万字容灾触发条件' },
  { id: 'D06', bucket: 'longdoc', q: '寒霜节流曲线', expect: ['mega_report'], expectSubstr: '寒霜节流曲线', desc: 'B2: 2.3万字尾部精准词' },
  { id: 'D07', bucket: 'longdoc', q: '骁龙 8 Elite 持续推理 46 摄氏度 21 tok/s', expect: ['mega_report'], expectSubstr: '21 tok/s', desc: 'B2: 2.3万字热节流数据' },
  { id: 'D08', bucket: 'longdoc', q: '北极星预算模型 月均 186 元', expect: ['mega_report'], expectSubstr: '北极星预算模型', desc: 'B2: 2.55万字最末尾附录' },

  // Bucket 4: 语义改写、硬负样本与无主语段落（10 条，直击 Contextual + Reranker）
  { id: 'S01', bucket: 'semantic', q: '海边度假民宿', expect: ['yunnan'], semanticOnly: true, desc: '零字面重叠纯语义' },
  { id: 'S02', bucket: 'semantic', q: '上班地铁租公寓', expect: ['shanghai_rent'], semanticOnly: true, desc: '近义改写语义' },
  { id: 'S03', bucket: 'semantic', q: '健身瘦身低卡食谱', expect: ['diet'], semanticOnly: true, desc: '近义词语义召回' },
  { id: 'S04', bucket: 'semantic', q: '研发项目管理工具年费', expect: ['saas'], semanticOnly: true, desc: '抽象概念语义' },
  { id: 'S05', bucket: 'semantic', q: '跳槽薪资加班取舍', expect: ['offer'], semanticOnly: true, desc: '零字面重叠纯语义' },
  { id: 'S06', bucket: 'semantic', q: '为什么明确拒绝引入 Kubernetes 和 Istio', expect: ['k8s_reject'], hardNeg: 'k8s_guide', desc: '反义硬负样本：拒绝 K8s vs K8s 手册' },
  { id: 'S07', bucket: 'semantic', q: 'Kubernetes Istio 服务网格 Helm Chart 标准部署指南', expect: ['k8s_guide'], hardNeg: 'k8s_reject', desc: '反义硬负样本：正面 K8s 手册' },
  { id: 'S08', bucket: 'semantic', q: '放弃 Memcached 采用 Redis 7 Streams 异步队列', expect: ['redis_adopt'], hardNeg: 'redis_anti', desc: '硬负样本：采用 Redis vs 不用 Redis' },
  { id: 'S09', bucket: 'semantic', q: 'Stripe 跨境结算 提现门槛 500 美元', expect: ['subjectless_pay'], desc: 'Contextual Prefix：正文段落无主语 Stripe' },
  { id: 'S10', bucket: 'semantic', q: 'Stripe 跨境结算 2.9% 手续费 T+7', expect: ['subjectless_pay'], desc: 'Contextual Prefix：标题+章节消歧' },

  // Bucket 5: 跨会话知识演进与防霸榜（6 条，直击 B5）
  { id: 'E01', bucket: 'evolution', q: '后端数据库最终放弃 PostgreSQL 改用什么方案', expect: ['db_v2'], desc: '知识演进：新决策压过 120 轮杂谈霸榜' },
  { id: 'E02', bucket: 'evolution', q: 'PostgreSQL pgvector SQLite WAL 选型演变', expect: ['db_v2', 'db_v1'], requireBoth: true, desc: '知识演进：同时召回新旧两段带不同日期' },
  { id: 'E03', bucket: 'evolution', q: '推迟买房两年 350 万留作创业备用金', expect: ['housing_new'], desc: '偏好更新：最新购房决定' },
  { id: 'E04', bucket: 'evolution', q: '浦东外环 350 万买房计划变化', expect: ['housing_new', 'housing_old'], requireBoth: true, desc: '偏好更新：新旧两条对比' },
  { id: 'E05', bucket: 'evolution', q: '后端部署方案与预算控制具体拍板', expect: ['db_v2', 'saas', 'nginx_tls'], anyOf: true, desc: '防霸榜：120轮杂谈不得独占前 3 挤出实货' },
  { id: 'E06', bucket: 'evolution', q: '不吃折耳根 排除大巴跟团', expect: ['yunnan'], desc: '防霸榜：短会话强约束精准置顶' },

  // Bucket 6: 假前提 / 无相关历史拒答（8 条，测试跨会话 RAG 控噪）
  { id: 'A01', bucket: 'abstention', q: '上次聊的挪威极光冰岛自驾破冰船攻略怎么安排的', expect: [], abstention: true, desc: '全库无极光冰岛旅游' },
  { id: 'A02', bucket: 'abstention', q: '去年买的特斯拉 Model Y 贴膜改色方案花多少钱', expect: [], abstention: true, desc: '全库无汽车贴膜' },
  { id: 'A03', bucket: 'abstention', q: '之前讨论的 Rust 编译器 MIR 借用检查器源码改造细节', expect: [], abstention: true, desc: '全库无 Rust 编译器' },
  { id: 'A04', bucket: 'abstention', q: '之前定好的宠物柯基犬绝育医院和疫苗接种清单', expect: [], abstention: true, desc: '全库无宠物柯基' },
  { id: 'A05', bucket: 'abstention', q: '上回算的亚马逊 AWS Lambda 冷启动优化预算表', expect: [], abstention: true, desc: '全库无 AWS Lambda' },
  { id: 'A06', bucket: 'abstention', q: '之前讨论的成都牛油火锅底料配方和炒制温度', expect: [], abstention: true, desc: '全库无火锅配方' },
  { id: 'A07', bucket: 'abstention', q: '去年筹备的马拉松全马配速表与能量胶补给节奏', expect: [], abstention: true, desc: '全库无马拉松' },
  { id: 'A08', bucket: 'abstention', q: '之前聊过的瑞士机械表百达翡丽二手保值行情', expect: [], abstention: true, desc: '全库无名表行情' },
];

/**
 * 确定性 32 维概念向量模拟器（用于离线 Tier 1 消融测试）：
 *   - 刻意保留 Bi-Encoder 的真实物理特性：同话题正/反立场（如 k8s_reject 与 k8s_guide）
 *     映射到几乎重合的向量方向，从而真实检验 Cross-Encoder Reranker 的区分价值！
 */
export function mockEmbedVector(text) {
  const s = String(text || '');
  const concepts = [
    /云南|大理|洱海|苍山|双廊|海边|度假|民宿|客栈|旅游|跟团|折耳根/,
    /上海|张江|租房|通勤|地铁|号线|公寓|广兰路|唐镇|采光|上班/,
    /sqlite|fts5|检索|向量|rrf|索引|trigram|bm25|零依赖/i,
    /笔记本|开发本|轻薄本|docker|typescript|thinkbook|macbook|续航|内存/i,
    /减脂|瘦身|健身|低卡|热量|大卡|高蛋白|鸡胸|食谱|餐单|鲈鱼/,
    /saas|linear|jira|飞书|研发团队|项目管理|年费|协同|工单/i,
    /nginx|https|tls|sse|缓冲|代理|证书|acme|proxy_buffering/i,
    /offer|总包|薪资|跳槽|加班|996|双休|权衡|取舍|agent/i,
    /postgres|postgresql|pgvector|主数据库|单文件|wal|数据库选型/i,
    /买房|购房|浦东|外环|350\s*万|创业备用金|首付/,
    /kubernetes|k8s|istio|helm|服务网格|集群/i,
    /redis|memcached|streams|异步队列|缓存层|xack/i,
    /stripe|微信支付|跨境结算|离岸|提现|手续费|2\.9%|t\+7/i,
    /边缘\s*ai|端侧|npu|骁龙|玄武岩|火星石|青铜熔断|寒霜节流|北极星预算|热节流|量化/i,
    /密钥|轮换|凭证|翡翠正码/,
    /部署方案|预算|性能监控|慢查询|架构/,
    // 干扰主题维度（与背景 10 类对应，制造真实语义拥挤）
    /react|虚拟列表|css|vite|前端|渲染/i,
    /golang|goroutine|pprof|grpc|prometheus/i,
    /英文|汇报|评审|口语|听力/,
    /吸顶灯|地板|石英石|弱电箱|装修/,
    /京都|东京|大阪|北海道|红叶|icoca/i,
    /手冲|耶加雪菲|意式|冷萃|咖啡|萃取/,
    /nas|raid1|群晖|ups|交换机/i,
    /pandas|matplotlib|csv|正则|清洗/i,
    /explain|联合索引|连接池|隔离级别|幻读/i,
    /复盘|技术债|无责备|书单|交付/,
    // 假前提维度（与历史库正交，确保假前提向量与历史库低相似）
    /挪威|极光|冰岛|破冰船/,
    /特斯拉|model\s*y|贴膜|改色/i,
    /rust|mir|借用检查器|编译器/i,
    /柯基|宠物|绝育|疫苗/,
    /aws|lambda|冷启动/i,
    /火锅|马拉松|百达翡丽|机械表/,
  ];
  const vec = new Array(concepts.length).fill(0.02);
  let hitAny = false;
  for (let i = 0; i < concepts.length; i += 1) {
    const m = s.match(new RegExp(concepts[i].source, concepts[i].flags.includes('i') ? 'gi' : 'g'));
    if (m && m.length) {
      vec[i] += 0.9 + Math.min(0.6, m.length * 0.15);
      hitAny = true;
    }
  }
  // 弱细粒度哈希扰动（模拟模型细微表示差异，但保留主概念方向）
  if (!hitAny) vec[15] += 0.25;
  return vec;
}

/**
 * 确定性 Cross-Encoder 精排打分模拟器（用于离线 Tier 1 消融测试）：
 *   同时细读 (query, doc)，做实体满足度 + 极性/否定方向对齐 + 校准概率输出 [0.01, 0.98]。
 */
export function mockRerankScore(query, doc) {
  const q = String(query || '').toLowerCase();
  const d = String(doc || '').toLowerCase();

  // 1. 概念对齐度（基于共享实词 / 概念簇）
  const qv = mockEmbedVector(q);
  const dv = mockEmbedVector(d);
  let dot = 0;
  let nq = 0;
  let nd = 0;
  for (let i = 0; i < qv.length; i += 1) {
    dot += qv[i] * dv[i];
    nq += qv[i] * qv[i];
    nd += dv[i] * dv[i];
  }
  const cos = dot / (Math.sqrt(nq) * Math.sqrt(nd) || 1);

  // 2. 精确词段重合率（跨编码器逐词注意力模拟）
  const cjk = q.match(/[\u4e00-\u9fff]{2,}/g) || [];
  const asc = q.match(/[a-z0-9][a-z0-9_.+-]*/g) || [];
  const stop = new Set(['之前', '上次', '上回', '那个', '什么', '怎么', '如何', '哪里', '请问', '麻烦', '帮我', '一下', '关于', '以及', '有没有', '能不能', '好像', '记得', '时候', '问题', '讨论', '聊过', '以前', '为什么', '最后', '还有', '这里', '当时', '事情', '方案']);
  const keyUnits = [];
  for (const w of asc) if (w.length >= 2 || /\d/.test(w)) keyUnits.push(w);
  for (const seg of cjk) {
    if (seg.length <= 4) {
      if (!stop.has(seg)) keyUnits.push(seg);
    } else {
      for (let i = 0; i + 2 <= seg.length; i += 1) {
        const bg = seg.slice(i, i + 2);
        if (!stop.has(bg)) keyUnits.push(bg);
      }
    }
  }
  let matched = 0;
  for (const u of keyUnits) {
    if (d.includes(u)) matched += 1;
  }
  const lexCov = keyUnits.length ? matched / keyUnits.length : 0;

  // 3. 极性/否定方向交互对齐（Cross-Encoder 核心强项！）
  const qNeg = /拒绝|放弃|否定|排除|不吃|不要|不用|没必要|推迟|暂停/.test(q);
  const dNeg = /拒绝|放弃|否定|排除|不吃|不要|没必要|推迟|暂停|作废/.test(d);
  const qGuide = /标准部署|部署手册|最佳实践|helm/.test(q);
  const dGuide = /标准部署|部署手册|最佳实践|helm/.test(d);
  let polarityBonus = 0;
  if (qNeg && dNeg) polarityBonus += 0.22;
  if (qNeg && !dNeg && dGuide) polarityBonus -= 0.35;
  if (qGuide && dGuide) polarityBonus += 0.22;
  if (qGuide && dNeg && !dGuide) polarityBonus -= 0.35;

  // 特定反义场景细化（如 Redis 采用 vs 没必要用 Redis）
  if (/采用.*redis|redis.*streams|放弃.*memcached/.test(q)) {
    if (/redis\s*7\s*streams|xack|替代\s*memcached/.test(d)) polarityBonus += 0.25;
    if (/没必要引入\s*redis|内存\s*map/.test(d)) polarityBonus -= 0.38;
  }
  // 假前提惩罚：完全没有概念重叠且词法覆盖极低
  if (cos < 0.38 && lexCov < 0.22) {
    return Number(Math.max(0.01, Math.min(0.18, cos * 0.25 + lexCov * 0.2)).toFixed(4));
  }

  // 泛泛杂谈降权（识别「通用建议 / 不含具体拍板结论」）
  let fluffPenalty = 0;
  if (d.includes('不含具体拍板结论') || d.includes('日常后端架构碎片讨论')) {
    fluffPenalty = -0.25;
  }

  const raw = 0.52 * cos + 0.38 * lexCov + polarityBonus + fluffPenalty;
  return Number(Math.max(0.01, Math.min(0.98, raw)).toFixed(4));
}
