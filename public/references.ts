/* 参考引用提取：把散在消息节点里的引用痕迹归并成统一卡片数据。
 *
 * 两条数据通道（实证过的形状，别想当然）：
 *   - 快速模式（DeepSeek 直连）：annotations 是位置化 url_citation 列表——
 *     start/end_index 是原文码点偏移，能指出「哪段话被哪条来源支撑」；
 *     工具结果 items 带搜索快照 snippet，按 url 回填做补充。
 *   - 深度模式（hermes agent）：流里没有任何结构化引用（实证：hermes 只转发
 *     content/reasoning + 工具进度），来源以 markdown 链接或裸 URL 的形式
 *     写在正文里——解析正文是唯一 retroactive 的拿法，且对历史会话零成本。
 *
 * 编号纪律：角标数字 = annotations 数组里 url 首次出现的顺序（applyAnnotations
 * 同款逻辑）——面板卡片与正文角标同号，用户才能对得上。
 */

const HTTP_URL = /^https?:\/\//i;

/** 一张引用卡片：面板与正文角标共用，number 与 annotations 首次出现顺序对齐 */
export interface RefCard {
  url: string;
  title?: string;
  snippet?: string;
  context?: string;
  num?: number;
  [k: string]: any;
}

export function normCite(a: any): RefCard | null {
  if (!a) return null;
  const c = a.url_citation || a;
  if (!c || !c.url) return null;
  return {
    url: String(c.url),
    title: c.title || '',
    start_index: typeof c.start_index === 'number' ? c.start_index : null,
    end_index: typeof c.end_index === 'number' ? c.end_index : null,
  };
}

/* 引用上下文里的 markdown 记号不是内容：`**` `###` `>` 这些留在卡片上就是噪音 */
export function stripMarkdownNoise(text: unknown): string {
  return String(text || '')
    .replace(/[*_`#]+/g, '')
    .replace(/^\s*>+\s*/gm, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[。，；：、.!?,;:\-\s]+/, '')
    .trim();
}

/** 从工具结果里按 url 索引 snippet/标题——搜索快照是模型写答案前看到的原文摘要 */
function indexToolItems(tools: any[] | null | undefined): Map<string, { title: string; snippet: string }> {
  const byUrl = new Map<string, { title: string; snippet: string }>();
  for (const t of tools || []) {
    for (const item of t.items || []) {
      if (!item?.url || !HTTP_URL.test(item.url)) continue;
      if (!byUrl.has(item.url)) {
        byUrl.set(item.url, { title: item.title || '', snippet: item.snippet || '' });
      }
    }
  }
  return byUrl;
}

/** 正文内联链接：markdown 链接 + 裸 URL，按出现顺序去重，各自带上所在行当上下文 */
export function parseInlineRefs(content: unknown): RefCard[] {
  const text = String(content || '');
  // 代码区不参与引用扫描：围栏块/行内代码里的 URL（安装命令、示例、注释）
  // 不支撑任何论述,进面板就是数据源污染。等长掩码替换——索引保持稳定,
  // 上下文提取仍用原文
  const masked = text
    .replace(/```[\s\S]*?(?:```|$)/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));
  const seen = new Map<string, number>();
  const out: RefCard[] = [];
  const push = (url: string, linkText: string, index: number) => {
    const clean = url.replace(/[.,;:!?，。；：！？、）)\]]+$/, '');
    if (!HTTP_URL.test(clean) || seen.has(clean)) return;
    // 上下文：所在行去掉 markdown 噪音，截到 120 字——它是「这条来源支撑什么」的直接证据
    const lineStart = text.lastIndexOf('\n', index) + 1;
    let lineEnd = text.indexOf('\n', index);
    if (lineEnd < 0) lineEnd = text.length;
    const context = stripMarkdownNoise(
      text
        .slice(lineStart, lineEnd)
        .replace(/\[([^\]]*)\]\((https?:[^)]+)\)/g, '$1')
        .replace(/https?:\/\/\S+/g, '')
    ).slice(0, 120);
    seen.set(clean, out.length + 1);
    out.push({
      num: out.length + 1,
      url: clean,
      title: linkText && linkText !== clean ? linkText : '',
      snippet: '',
      context,
    });
  };
  // markdown 链接优先识别（带链接文本当标题），裸 URL 正则随后捡漏；
  // 用合并扫描保证「出现顺序」就是文档顺序。
  // 图片语法 ![..](..) 不是引用——前面的 ! 会把链接位挤掉一个字符，单独排除。
  const MD = /\[([^\]]*)\]\((https?:[^)\s]+)\)|(^|[\s(（>：:])((?:https?:\/\/)[^\s<)）\]]+)/g;
  let m;
  while ((m = MD.exec(masked))) {
    if (m[2]) {
      if (m.index > 0 && masked[m.index - 1] === '!') continue;   // 图片，不是引用
      push(m[2], (m[1] || '').trim(), m.index);
    } else if (m[4]) {
      push(m[4], '', m.index + (m[3] || '').length);
    }
  }
  return out;
}

/**
 * 单条助手消息 → 引用卡片列表。
 * annotations 在场时它是权威（位置化、模型原生）；不在场退到正文内联链接。
 */
export function extractRefs(node: any): RefCard[] {
  if (!node || node.role !== 'assistant') return [];
  const enrich = indexToolItems(node.tools);
  const anns = Array.isArray(node.annotations) ? node.annotations : null;

  if (anns?.length) {
    const seen = new Map();
    const out = [];
    for (const raw of anns) {
      const c = normCite(raw);
      if (!c || !HTTP_URL.test(c.url) || seen.has(c.url)) continue;
      seen.set(c.url, out.length + 1);
      const hit = enrich.get(c.url);
      out.push({
        num: out.length + 1,
        url: c.url,
        title: c.title || hit?.title || '',
        snippet: hit?.snippet || '',
        // 被引用片段就是「这条来源支撑什么」——码点偏移切片,截断展示
        context: c.start_index !== null && c.end_index !== null
          ? stripMarkdownNoise(Array.from(String(node.content || '')).slice(c.start_index, c.end_index).join('')).slice(0, 120)
          : '',
      });
    }
    return out;
  }

  const inline = parseInlineRefs(node.content);
  for (const ref of inline) {
    const hit = enrich.get(ref.url);
    if (hit) {
      if (!ref.title) ref.title = hit.title;
      ref.snippet = hit.snippet;
    }
  }
  return inline;
}

/** 整个会话的引用：按消息顺序分组,每组带消息定位信息（面板分节用） */
export function extractSessionRefs(messages: any[] | null | undefined): { nodeId: string; refs: RefCard[] }[] {
  const groups: { nodeId: string; refs: RefCard[] }[] = [];
  for (const node of messages || []) {
    const refs = extractRefs(node);
    if (refs.length) groups.push({ nodeId: node.id, refs });
  }
  return groups;
}

/** 会话级总数（触发器/标签角标用） */
export function countSessionRefs(messages: any[] | null | undefined): number {
  return extractSessionRefs(messages).reduce((n, g) => n + g.refs.length, 0);
}
