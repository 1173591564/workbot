#!/usr/bin/env node
/**
 * Generative UI v2 · Mini UI-Tau 基准评测工具（scripts/eval-genui.mjs）。
 *
 * 灵感源自《When Interfaces Speak: Data-Aware Generative UI Harness for Active Interaction》(Li et al., 2026)：
 * 构造 8 个典型多歧义决策场景（云南酒店、Offer 决策、轻薄本选购、上海租房、SaaS 套餐测算、
 * 健身减脂餐单、年货预算管控、周末团建投票），头对头对比：
 *   - v1 基线：单 Agent 全量提示词（3500+ 字）+ 一次性 ```surface 围栏输出；
 *   - v2 双 Agent：Hermes 轻量 ui-brief（~320 字）→ 独立 GUI Synthesizer 流式 NDJSON 编译 + Zero-Script Reactive DAG。
 *
 * 评测指标：
 *   1. Schema 一次通过率（normalizeSurface().ok）
 *   2. 零脚本响应式率（0 个 Script 岛 + >=1 条可执行 Reactive DAG 规则 + 实测拨动输入控件后派生值真实联动）
 *   3. 首个可视化元素到达延迟（TTFB / First-Op Latency vs 完整等待时间）
 *   4. 总生成耗时（ms）
 *   5. 交互消歧控件覆盖（Slider/TagFilter/Select/Choice/Checkbox + Button.scope 标注率）
 *   6. Hermes 提示词上下文减负比例
 *
 * 用法：
 *   node scripts/eval-genui.mjs --dry-run          # 零费用离线自检（验证 8 场景数据与评测管线）
 *   node scripts/eval-genui.mjs --live             # 真实调 DeepSeek API 跑全量 8 场景 A/B 对比
 *   node scripts/eval-genui.mjs --live --limit 4   # 只跑前 4 个场景
 *   node scripts/eval-genui.mjs --live --v2-only   # 仅测 v2 GUI Synthesizer（用于快速迭代提示词）
 *   node scripts/eval-genui.mjs --live --out report.json
 */
import fs from 'node:fs';
import { getConfig } from '../lib/config.js';
import { synthesizeSurfaceStream, guiAgentModel } from '../lib/gui-agent.js';
import {
  SURFACE_HINT_BRIEF,
  SURFACE_HINT_OPEN,
  SURFACE_HINT_OPEN_SCRIPTS,
} from '../lib/surface-hints.js';
import {
  INPUT_TYPES,
  evaluateComputed,
  getPath,
  normalizeSurface,
  setPath,
  splitSurface,
} from '../public/surface-contract.js';

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(`--${name}`);
const readFlag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};

const MODE_LIVE = hasFlag('live');
const V2_ONLY = hasFlag('v2-only');
const LIMIT = Number(readFlag('limit', '8')) || 8;
const MODEL = readFlag('model', guiAgentModel());
const OUT_FILE = readFlag('out', '');
const CONCURRENCY = Math.max(1, Math.min(4, Number(readFlag('concurrency', '2')) || 2));

/** 8 个多歧义中文决策场景（Mini UI-Tau 基准集） */
export const SCENARIOS = [
  {
    id: 'yunnan-hotels',
    name: '云南 5 日酒店筛选',
    userPrompt: '帮我规划云南 5 日游的住宿，我还没定好每晚预算和想住大理还是丽江，想自己筛一筛再排行程。',
    proseSummary: '已整理大理、丽江、香格里拉共 6 家高分酒店，价格区间 280-880 元/晚，覆盖湖景、亲子与安静等风格。',
    brief: {
      title: '云南 5 日酒店筛选',
      goal: '按单晚预算、偏好标签与排序筛选候选酒店，并查看匹配数与均价',
      ambiguities: ['单晚预算上限（250-900元）', '特色偏好标签（湖景/亲子/安静/古城）', '按价格还是评分排序'],
      data: {
        hotels: [
          { name: '洱海松月', city: '大理', price: 420, rating: 4.8, tags: ['lake', 'family'] },
          { name: '古城云栖', city: '丽江', price: 320, rating: 4.6, tags: ['oldtown', 'quiet'] },
          { name: '雪山观景台', city: '丽江', price: 680, rating: 4.9, tags: ['family', 'quiet'] },
          { name: '喜洲稻田院', city: '大理', price: 360, rating: 4.7, tags: ['lake', 'quiet'] },
          { name: '独克宗藏居', city: '香格里拉', price: 290, rating: 4.5, tags: ['oldtown', 'quiet'] },
          { name: '泸沽秘境湾', city: '宁蒗', price: 860, rating: 4.9, tags: ['lake', 'family'] },
        ],
      },
      preferredActions: [
        { action: 'toggle_city_focus', label: '按城市分组查看', scope: 'ui_only' },
        { action: 'plan_itinerary', label: '按当前筛选生成 5 日行程', scope: 'research' },
      ],
    },
  },
  {
    id: 'job-offers',
    name: 'AI 工程师 Offer 权衡',
    userPrompt: '手头有 4 个 AI 工程师 Offer，薪资、加班强度和成长空间差异很大，帮我做个可调权重的决策面板。',
    proseSummary: '已将 4 家公司的总包、WLB 评分、技术成长评分与通勤时间整理成结构化数据。',
    brief: {
      title: 'AI 工程师 Offer 决策面板',
      goal: '按最低总包门槛、WLB 下限与工作地标签筛选 Offer 并对比均薪',
      ambiguities: ['最低年包要求（万）', '最低 WLB 评分（1-10）', '城市或远程偏好'],
      data: {
        offers: [
          { company: '星火大模型', city: '北京', pkgWan: 62, wlb: 5, growth: 9, tags: ['llm', 'onsite'] },
          { company: '云帆基础架构', city: '上海', pkgWan: 52, wlb: 8, growth: 7, tags: ['infra', 'hybrid'] },
          { company: '海外独角兽', city: '远程', pkgWan: 58, wlb: 9, growth: 8, tags: ['llm', 'remote'] },
          { company: '大厂核心组', city: '深圳', pkgWan: 68, wlb: 4, growth: 8, tags: ['infra', 'onsite'] },
        ],
      },
      preferredActions: [
        { action: 'sort_by_growth', label: '改按成长性降序展示', scope: 'ui_only' },
        { action: 'deep_background_check', label: '深挖候选团队口碑', scope: 'research' },
      ],
    },
  },
  {
    id: 'laptop-compare',
    name: '轻薄本选购对比',
    userPrompt: '想买一台写代码和出差用的笔记本，预算和重量上限还没拿准，帮我搭个筛选工作台。',
    proseSummary: '已收集 5 款主流开发向轻薄本的价格、重量、续航与关键特性。',
    brief: {
      title: '轻薄本选购对比',
      goal: '按价格上限、重量上限与特性标签筛选合适机型，对比平均价格和续航',
      ambiguities: ['购机预算上限（元）', '可接受最大重量（kg）', '必须特性（长续航/高刷屏/32G内存）'],
      data: {
        laptops: [
          { model: 'MacBook Air M4 13', price: 8999, weightKg: 1.24, batteryHr: 18, tags: ['battery', 'silent'] },
          { model: 'ThinkPad X1 Carbon', price: 11999, weightKg: 1.12, batteryHr: 14, tags: ['ram32', 'light'] },
          { model: '小新 Pro 14 AI', price: 5999, weightKg: 1.46, batteryHr: 12, tags: ['ram32', 'highhz'] },
          { model: 'ROG 幻 14 Air', price: 10999, weightKg: 1.50, batteryHr: 10, tags: ['ram32', 'highhz'] },
          { model: 'MateBook X Pro', price: 9999, weightKg: 0.98, batteryHr: 11, tags: ['light', 'highhz'] },
        ],
      },
      preferredActions: [
        { action: 'switch_compact', label: '精简参数列显示', scope: 'ui_only' },
        { action: 'check_latest_discount', label: '查询最新国补与电商低价', scope: 'research' },
      ],
    },
  },
  {
    id: 'shanghai-rent',
    name: '上海租房通勤筛选',
    userPrompt: '在上海张江上班，想租一居室，月租和通勤时间还在权衡，帮我筛选这些真实房源。',
    proseSummary: '已汇总张江周边 5 套真实挂牌房源的月租、地铁通勤时长、面积和特色标签。',
    brief: {
      title: '上海张江租房筛选',
      goal: '按月租上限、通勤时长上限与房源标签实时筛选，并展示平均租金与预算占比',
      ambiguities: ['月租上限（元）', '单程通勤上限（分钟）', '硬性条件（近地铁/朝南/独卫/可做饭）'],
      data: {
        apartments: [
          { title: '广兰路阳光一居', area: '张江', rent: 5200, commuteMin: 18, sqm: 42, tags: ['subway', 'south', 'kitchen'] },
          { title: '唐镇精装loft', area: '唐镇', rent: 4500, commuteMin: 26, sqm: 48, tags: ['subway', 'kitchen'] },
          { title: '金科路次新公寓', area: '张江', rent: 6100, commuteMin: 12, sqm: 50, tags: ['subway', 'south', 'kitchen'] },
          { title: '川沙安静老小区', area: '川沙', rent: 3400, commuteMin: 42, sqm: 45, tags: ['south'] },
          { title: '龙阳路地铁整租', area: '龙阳路', rent: 5600, commuteMin: 22, sqm: 44, tags: ['subway', 'south'] },
        ],
      },
      preferredActions: [
        { action: 'add_sqm_column', label: '补充面积单价列', scope: 'ui_only' },
        { action: 'research_neighborhood', label: '调研所选小区周边配套', scope: 'research' },
      ],
    },
  },
  {
    id: 'saas-pricing',
    name: 'SaaS 团队套餐测算',
    userPrompt: '我们团队准备采购协作 SaaS，人数在 10 到 80 人之间变动，帮我做个实时成本测算器。',
    proseSummary: '已整理官方 3 档套餐单价及年付 8 折政策，可根据人数和档位直接算出月/年成本。',
    brief: {
      title: 'SaaS 团队采购成本测算',
      goal: '拖动团队人数滑块与选择套餐单价/是否年付，实时计算月总费用、年总费用与预算占比',
      ambiguities: ['团队席位人数（5-100人）', '单席位月单价档位', '年度预算上限'],
      data: {
        plans: [
          { name: '标准版', unitPrice: 49, maxSeats: 50, features: '基础协作 + 100GB' },
          { name: '专业版', unitPrice: 99, maxSeats: 200, features: 'SSO + 审计日志 + 1TB' },
          { name: '企业版', unitPrice: 179, maxSeats: 1000, features: '私有部署 + SLA 99.95%' },
        ],
      },
      preferredActions: [
        { action: 'compare_tiers', label: '高亮最省钱档位', scope: 'ui_only' },
        { action: 'draft_procurement_memo', label: '生成采购立项申请书', scope: 'research' },
      ],
    },
  },
  {
    id: 'fitness-meals',
    name: '减脂餐单营养筛选',
    userPrompt: '在减脂期，想按每餐热量上限和高蛋白标准从备选餐单里挑菜，帮我做个实时看板。',
    proseSummary: '已整理 6 道常见减脂餐的热量、蛋白质、成本与饮食标签。',
    brief: {
      title: '减脂餐单营养筛选',
      goal: '按单餐热量上限、最低蛋白克数和饮食偏好标签筛选餐单，统计平均热量与蛋白',
      ambiguities: ['单餐热量上限（kcal）', '最低蛋白质要求（g）', '饮食偏好（低碳/高蛋白/免开火/素食）'],
      data: {
        meals: [
          { name: '香煎鸡胸糙米碗', kcal: 460, protein: 42, cost: 18, tags: ['high_protein'] },
          { name: '三文鱼牛油果沙拉', kcal: 520, protein: 34, cost: 36, tags: ['high_protein', 'low_carb', 'no_cook'] },
          { name: '虾仁豆腐菌菇汤', kcal: 310, protein: 30, cost: 22, tags: ['high_protein', 'low_carb'] },
          { name: '全麦金枪鱼三明治', kcal: 390, protein: 28, cost: 15, tags: ['no_cook'] },
          { name: '素拌荞麦魔芋面', kcal: 280, protein: 12, cost: 14, tags: ['vegan', 'low_carb'] },
          { name: '卤牛肉藜麦饭', kcal: 540, protein: 45, cost: 28, tags: ['high_protein'] },
        ],
      },
      preferredActions: [
        { action: 'add_cost_metric', label: '增加日均餐费指标卡', scope: 'ui_only' },
        { action: 'make_weekly_grocery', label: '按筛选餐单生成一周买菜清单', scope: 'research' },
      ],
    },
  },
  {
    id: 'shopping-budget',
    name: '家庭采购预算管控',
    userPrompt: '家里准备添置一批家电和日用品，总预算还没完全敲定，想按优先级筛选看看会不会超支。',
    proseSummary: '已列出 6 件候选采购项的价格、分类与优先级标签。',
    brief: {
      title: '家庭采购预算管控',
      goal: '调节总预算上限与优先级标签，实时计算已选总额、剩余预算和预算使用率',
      ambiguities: ['总采购预算（元）', '单件价格上限（元）', '优先级标签（必买/改善/可延后）'],
      data: {
        items: [
          { name: '洗碗机（嵌入式）', category: '厨电', price: 3299, tags: ['must', 'kitchen'] },
          { name: '扫拖机器人', category: '清洁', price: 2799, tags: ['upgrade'] },
          { name: '人体工学椅', category: '书房', price: 1499, tags: ['must'] },
          { name: '净水器滤芯套装', category: '耗材', price: 499, tags: ['must', 'kitchen'] },
          { name: '空气炸锅', category: '厨电', price: 399, tags: ['later', 'kitchen'] },
          { name: '4K 显示器', category: '书房', price: 2199, tags: ['upgrade'] },
        ],
      },
      preferredActions: [
        { action: 'group_by_category', label: '按房间分类视图', scope: 'ui_only' },
        { action: 'find_model_reviews', label: '查所选品类的避坑评测', scope: 'research' },
      ],
    },
  },
  {
    id: 'team-offsite',
    name: '周末团建方案筛选',
    userPrompt: '部门 20 人左右想周末团建，预算和车程还没统一，帮我把 5 个候选方案做成筛选看板。',
    proseSummary: '已收集 5 个周边团建方案的人均费用、车程与活动类型。',
    brief: {
      title: '周末团建方案筛选',
      goal: '按人均预算上限、车程上限与偏好标签筛选团建方案，并结合人数实时估算总预算',
      ambiguities: ['人均预算上限（元）', '单程车程上限（小时）', '活动偏好（户外/室内/美食/轻松）'],
      data: {
        plans: [
          { name: '莫干山露营烧烤', perPerson: 380, hours: 2.2, tags: ['outdoor', 'food'] },
          { name: '崇明骑行农家乐', perPerson: 240, hours: 1.5, tags: ['outdoor', 'relaxed', 'food'] },
          { name: '市区轰趴桌游馆', perPerson: 180, hours: 0.5, tags: ['indoor', 'relaxed'] },
          { name: '安吉漂流徒步', perPerson: 460, hours: 2.8, tags: ['outdoor'] },
          { name: '朱家角古镇私房菜', perPerson: 290, hours: 1.1, tags: ['food', 'relaxed'] },
        ],
      },
      preferredActions: [
        { action: 'add_headcount_slider', label: '增加参与人数总价测算', scope: 'ui_only' },
        { action: 'draft_offsite_schedule', label: '细化所选方案时间表', scope: 'research' },
      ],
    },
  },
];

/** 检测 Reactive DAG 是否真实可联动（尝试拨动第一个 Slider/TagFilter/Select/Checkbox 并观察 /derived/* 变化） */
function verifyReactiveDagLive(surface) {
  const computed = surface.computed || {};
  const computedKeys = Object.keys(computed);
  if (!computedKeys.length) return { hasComputed: false, reactiveMoved: false, evaluatedKeys: 0 };

  const baseEval = evaluateComputed(surface.data, computed);
  const baseDerived = JSON.stringify(baseEval?.derived ?? {});

  // 找一个可控输入组件，尝试改动它的值并重新求值
  const slider = surface.components.find((c) => c.type === 'Slider' && typeof c.bind === 'string');
  const tagFilter = surface.components.find((c) => c.type === 'TagFilter' && typeof c.bind === 'string' && c.options?.length);
  const choiceOrSel = surface.components.find((c) => (c.type === 'Select' || c.type === 'Choice') && typeof c.bind === 'string' && c.options?.length > 1);
  const check = surface.components.find((c) => c.type === 'Checkbox' && typeof c.bind === 'string');

  const tryMutate = (bind, nextVal) => {
    const cloned = JSON.parse(JSON.stringify(surface.data || {}));
    if (!setPath(cloned, bind, nextVal)) return false;
    const afterEval = evaluateComputed(cloned, computed);
    return JSON.stringify(afterEval?.derived ?? {}) !== baseDerived;
  };

  let moved = false;
  if (slider) {
    const cur = getPath(surface.data, slider.bind);
    const probes = [slider.min, slider.max, Math.round((slider.min + slider.max) / 2)];
    for (const v of probes) {
      if (v !== cur && tryMutate(slider.bind, v)) { moved = true; break; }
    }
  }
  if (!moved && tagFilter) {
    const cur = getPath(surface.data, tagFilter.bind);
    const firstOpt = tagFilter.options[0].value;
    const nextVal = tagFilter.mode === 'single' ? (cur === firstOpt ? '' : firstOpt) : (Array.isArray(cur) && cur.length ? [] : [firstOpt]);
    if (tryMutate(tagFilter.bind, nextVal)) moved = true;
  }
  if (!moved && choiceOrSel) {
    const cur = getPath(surface.data, choiceOrSel.bind);
    const alt = choiceOrSel.options.find((o) => o.value !== cur);
    if (alt && tryMutate(choiceOrSel.bind, alt.value)) moved = true;
  }
  if (!moved && check) {
    const cur = Boolean(getPath(surface.data, check.bind));
    if (tryMutate(check.bind, !cur)) moved = true;
  }

  return { hasComputed: true, reactiveMoved: moved, evaluatedKeys: computedKeys.length };
}

function summarizeSurface(surface) {
  const scripts = surface.components.filter((c) => c.type === 'Script').length;
  const controls = surface.components.filter((c) => INPUT_TYPES.has(c.type)).length;
  const v2Widgets = surface.components.filter((c) => ['Slider', 'TagFilter', 'Metric', 'Bar'].includes(c.type)).length;
  const buttons = surface.components.filter((c) => c.type === 'Button');
  const scopedButtons = buttons.filter((c) => c.scope === 'ui_only' || c.scope === 'research').length;
  const dag = verifyReactiveDagLive(surface);
  return {
    components: surface.components.length,
    scripts,
    controls,
    v2Widgets,
    buttons: buttons.length,
    scopedButtons,
    computedRules: dag.evaluatedKeys,
    zeroScriptReactive: scripts === 0 && dag.hasComputed && dag.reactiveMoved,
    dagMoved: dag.reactiveMoved,
  };
}

/** 跑 v1 基线：单 Agent 全量提示词 → 一次性 ```surface 围栏 */
async function runV1Baseline(scenario, cfg) {
  const t0 = Date.now();
  const prompt = [
    scenario.userPrompt,
    '你已经调研得到以下真实数据，请先用一句话总结，再交付工作台：',
    JSON.stringify(scenario.brief.data),
    SURFACE_HINT_OPEN + SURFACE_HINT_OPEN_SCRIPTS,
  ].join('\n\n');

  const base = String(cfg.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) {
    const totalMs = Date.now() - t0;
    return { ok: false, firstVisualMs: totalMs, totalMs, errors: [`HTTP ${res.status}`] };
  }
  const data = await res.json();
  const totalMs = Date.now() - t0;
  const text = data?.choices?.[0]?.message?.content || '';
  const split = splitSurface(text);
  if (!split || split.error) {
    return { ok: false, firstVisualMs: totalMs, totalMs, errors: [split?.error || '未输出 ```surface 围栏'] };
  }
  let parsed;
  try { parsed = JSON.parse(split.json); } catch {
    return { ok: false, firstVisualMs: totalMs, totalMs, errors: ['JSON 解析失败'] };
  }
  const checked = normalizeSurface(parsed);
  if (!checked.ok) {
    return { ok: false, firstVisualMs: totalMs, totalMs, errors: checked.errors };
  }
  return {
    ok: true,
    firstVisualMs: totalMs, // v1 必须等整份围栏收完才能渲染首个组件
    totalMs,
    warnings: checked.warnings.length,
    ...summarizeSurface(checked.surface),
  };
}

/** 跑 v2 候选：独立 GUI Synthesizer 流式 NDJSON 编译 */
async function runV2Candidate(scenario) {
  const t0 = Date.now();
  let firstVisualMs = null;
  let opEvents = 0;
  const compiled = await synthesizeSurfaceStream({
    mode: 'create',
    brief: scenario.brief,
    userPrompt: scenario.userPrompt,
    proseSummary: scenario.proseSummary,
    allowScripts: true,
    model: MODEL,
    emit: (evt) => {
      if (evt.type === 'surface_op') {
        opEvents += 1;
        if (firstVisualMs === null && evt.op.op === 'component') {
          firstVisualMs = Date.now() - t0;
        }
      }
    },
  });
  const totalMs = Date.now() - t0;
  if (!compiled.ok || !compiled.surface) {
    return {
      ok: false,
      firstVisualMs: firstVisualMs ?? totalMs,
      totalMs,
      opEvents,
      errors: compiled.errors,
      warnings: compiled.warnings.length,
    };
  }
  return {
    ok: true,
    firstVisualMs: firstVisualMs ?? totalMs,
    totalMs,
    opEvents,
    traceSteps: compiled.trace.length,
    warnings: compiled.warnings.length,
    warningSamples: compiled.warnings.slice(0, 6),
    ...summarizeSurface(compiled.surface),
  };
}

async function runPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

function avg(nums) {
  if (!nums.length) return 0;
  return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
}

function pct(n, d) {
  return d ? `${Math.round((n / d) * 100)}% (${n}/${d})` : '0% (0/0)';
}

async function main() {
  const subset = SCENARIOS.slice(0, LIMIT);
  const v1PromptChars = (SURFACE_HINT_OPEN + SURFACE_HINT_OPEN_SCRIPTS).length;
  const v2PromptChars = SURFACE_HINT_BRIEF.length;
  const savedPct = Math.round(((v1PromptChars - v2PromptChars) / v1PromptChars) * 100);

  console.log(`\n=== Mini UI-Tau 基准评测（Generative UI v2）===`);
  console.log(`场景数: ${subset.length} · 模型: ${MODEL} · 模式: ${MODE_LIVE ? (V2_ONLY ? 'live (v2 only)' : 'live A/B') : 'dry-run'}`);
  console.log(`Hermes 提示词减负: ${v1PromptChars} 字 → ${v2PromptChars} 字（压缩 ${savedPct}%）\n`);

  if (!MODE_LIVE) {
    for (const s of subset) {
      console.log(`  ✓ [${s.id}] ${s.name} — 歧义 ${s.brief.ambiguities.length} 维 · 动作 ${s.brief.preferredActions.length} 个`);
    }
    console.log('\n✓ dry-run 自检通过。加 --live 运行真实 API 基准对比。');
    return;
  }

  const cfg = getConfig();
  if (!cfg.apiKey && !process.env.GUI_AGENT_API_KEY) {
    console.error('✗ 缺少 DEEPSEEK_API_KEY，无法执行 --live 评测');
    process.exit(1);
  }

  const rows = await runPool(subset, CONCURRENCY, async (scenario) => {
    const v2 = await runV2Candidate(scenario);
    const v1 = V2_ONLY ? null : await runV1Baseline(scenario, cfg);
    const v2Badge = v2.ok
      ? `PASS (comps=${v2.components}, dag=${v2.computedRules}, zeroScript=${v2.zeroScriptReactive ? 'Y' : 'N'}, first=${v2.firstVisualMs}ms, total=${v2.totalMs}ms)`
      : `FAIL (${(v2.errors || []).join('; ')})`;
    const v1Badge = !v1 ? 'skipped'
      : v1.ok
        ? `PASS (comps=${v1.components}, scripts=${v1.scripts}, first=${v1.firstVisualMs}ms, total=${v1.totalMs}ms)`
        : `FAIL (${(v1.errors || []).join('; ')})`;
    console.log(`[${scenario.id}] ${scenario.name}`);
    console.log(`  v2: ${v2Badge}`);
    if (v1) console.log(`  v1: ${v1Badge}`);
    return { id: scenario.id, name: scenario.name, v2, v1 };
  });

  const v2Ok = rows.filter((r) => r.v2.ok);
  const v2ZeroScript = v2Ok.filter((r) => r.v2.zeroScriptReactive);
  const v2ScopedBtns = v2Ok.reduce((s, r) => s + (r.v2.scopedButtons || 0), 0);
  const v2TotalBtns = v2Ok.reduce((s, r) => s + (r.v2.buttons || 0), 0);

  const summary = {
    model: MODEL,
    scenarios: rows.length,
    promptCompression: { v1Chars: v1PromptChars, v2Chars: v2PromptChars, savedPct },
    v2: {
      schemaPassRate: pct(v2Ok.length, rows.length),
      zeroScriptReactiveRate: pct(v2ZeroScript.length, rows.length),
      avgFirstVisualMs: avg(v2Ok.map((r) => r.v2.firstVisualMs)),
      avgTotalMs: avg(v2Ok.map((r) => r.v2.totalMs)),
      avgControls: Number((v2Ok.reduce((s, r) => s + r.v2.controls, 0) / Math.max(1, v2Ok.length)).toFixed(1)),
      buttonScopeRate: pct(v2ScopedBtns, v2TotalBtns),
    },
    v1: V2_ONLY ? null : (() => {
      const v1Ok = rows.filter((r) => r.v1?.ok);
      const v1Zero = v1Ok.filter((r) => r.v1.zeroScriptReactive);
      return {
        schemaPassRate: pct(v1Ok.length, rows.length),
        zeroScriptReactiveRate: pct(v1Zero.length, rows.length),
        avgFirstVisualMs: avg(v1Ok.map((r) => r.v1.firstVisualMs)),
        avgTotalMs: avg(v1Ok.map((r) => r.v1.totalMs)),
        avgScripts: Number((v1Ok.reduce((s, r) => s + r.v1.scripts, 0) / Math.max(1, v1Ok.length)).toFixed(1)),
      };
    })(),
    rows,
  };

  console.log('\n=== 汇总对比 ===');
  console.log(`v2 Schema 一次通过率     : ${summary.v2.schemaPassRate}`);
  console.log(`v2 零脚本 Reactive 联动率: ${summary.v2.zeroScriptReactiveRate}`);
  console.log(`v2 首组件可见延迟 (TTFB) : ${summary.v2.avgFirstVisualMs}ms（总耗时 ${summary.v2.avgTotalMs}ms）`);
  console.log(`v2 平均交互控件 / 按钮分层: ${summary.v2.avgControls} 控件 · scope 标注 ${summary.v2.buttonScopeRate}`);
  if (summary.v1) {
    console.log(`v1 Schema 一次通过率     : ${summary.v1.schemaPassRate}`);
    console.log(`v1 零脚本 Reactive 联动率: ${summary.v1.zeroScriptReactiveRate}（平均脚本岛 ${summary.v1.avgScripts} 个）`);
    console.log(`v1 首组件可见延迟 (整页) : ${summary.v1.avgFirstVisualMs}ms（总耗时 ${summary.v1.avgTotalMs}ms）`);
  }

  if (OUT_FILE) {
    fs.writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2));
    console.log(`\n→ 详细报告已写入 ${OUT_FILE}`);
  }
}

if (process.argv[1] && (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1].endsWith('eval-genui.mjs'))) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
