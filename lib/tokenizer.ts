/**
 * 零依赖中文优先分词器、段落分块器与多词摘要提取。
 *
 * 为什么不用 SQLite FTS5 自带的 trigram：
 *   实测 SQLite 3.53/3.54 的 trigram 对 1–2 字中文词（如「大理」「预算」「租房」）
 *   会直接返回 0 条结果。这里在入库前将中文连续段切成 Bigram + Unigram、英文/数字保留
 *   完整词并按中英边界切分，再交给 FTS5 `unicode61` 做 C 级 BM25 检索；同一分词器同时驱动
 *   Node 20 文件引擎的内存 BM25，保证双栈检索语义 100% 一致。
 */

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_WORD_RE = /[a-z0-9]/;

export function normalizeText(text: string): string {
  return String(text || '').normalize('NFKC').toLowerCase();
}

/** 拆出有序原始词段（中文段 / 英文数字词），供索引与查询共用 */
function extractSegments(text: string): Array<{ kind: 'cjk' | 'ascii'; value: string }> {
  const norm = normalizeText(text);
  const out: Array<{ kind: 'cjk' | 'ascii'; value: string }> = [];
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (CJK_RE.test(ch)) {
      let j = i + 1;
      while (j < norm.length && CJK_RE.test(norm[j])) j += 1;
      out.push({ kind: 'cjk', value: norm.slice(i, j) });
      i = j;
      continue;
    }
    if (ASCII_WORD_RE.test(ch)) {
      let j = i + 1;
      while (j < norm.length && (ASCII_WORD_RE.test(norm[j]) || ((norm[j] === '_' || norm[j] === '-' || norm[j] === '.') && j + 1 < norm.length && ASCII_WORD_RE.test(norm[j + 1])))) {
        j += 1;
      }
      out.push({ kind: 'ascii', value: norm.slice(i, j) });
      i = j;
      continue;
    }
    i += 1;
  }
  return out;
}

/** 索引态分词：返回空格分隔 token 串，供 FTS5 unicode61 与内存 BM25 使用 */
export function tokenizeForIndex(text: string, maxTokens = 800): string {
  const segs = extractSegments(text);
  const tokens: string[] = [];
  for (const seg of segs) {
    if (tokens.length >= maxTokens) break;
    if (seg.kind === 'ascii') {
      tokens.push(seg.value);
      // 复合标识符（如 surface-contract / node_sqlite）补充子词，提升局部命中
      if (/[-_.]/.test(seg.value)) {
        for (const part of seg.value.split(/[-_.]+/)) {
          if (part && part !== seg.value && tokens.length < maxTokens) tokens.push(part);
        }
      }
      continue;
    }
    const chars = [...seg.value];
    // 1. 先放 Bigram（高区分度，高 BM25 IDF）
    for (let k = 0; k + 1 < chars.length && tokens.length < maxTokens; k += 1) {
      tokens.push(chars[k] + chars[k + 1]);
    }
    // 2. 补充 Unigram（保证单字查询与短词覆盖）
    for (let k = 0; k < chars.length && tokens.length < maxTokens; k += 1) {
      tokens.push(chars[k]);
    }
  }
  return tokens.join(' ');
}

function ftsQuote(tok: string): string {
  return `"${tok.replace(/"/g, '""')}"`;
}

export interface ParsedQuery {
  strictFts: string;
  relaxedFts: string;
  bm25Terms: string[];
  rawTerms: string[];
}

/** 将用户查询编译为 FTS5 严格/宽松表达、BM25 词项与原文高亮词 */
export function parseSearchQuery(query: string): ParsedQuery {
  const segs = extractSegments(query);
  const strictGroups: string[] = [];
  const relaxedTokens: string[] = [];
  const bm25Terms: string[] = [];
  const rawTerms: string[] = [];
  const seenRelaxed = new Set<string>();
  const seenBm25 = new Set<string>();
  const seenRaw = new Set<string>();

  const pushUnique = (list: string[], seen: Set<string>, v: string) => {
    if (!v || seen.has(v)) return;
    seen.add(v);
    list.push(v);
  };

  for (const seg of segs) {
    pushUnique(rawTerms, seenRaw, seg.value);
    if (seg.kind === 'ascii') {
      const expr = seg.value.length >= 2 ? `${ftsQuote(seg.value)}*` : ftsQuote(seg.value);
      strictGroups.push(expr);
      pushUnique(relaxedTokens, seenRelaxed, expr);
      pushUnique(bm25Terms, seenBm25, seg.value);
      continue;
    }
    const chars = [...seg.value];
    if (chars.length === 1) {
      const expr = ftsQuote(chars[0]);
      strictGroups.push(expr);
      pushUnique(relaxedTokens, seenRelaxed, expr);
      pushUnique(bm25Terms, seenBm25, chars[0]);
    } else {
      const bigrams: string[] = [];
      for (let k = 0; k + 1 < chars.length; k += 1) {
        const bg = chars[k] + chars[k + 1];
        bigrams.push(ftsQuote(bg));
        pushUnique(relaxedTokens, seenRelaxed, ftsQuote(bg));
        pushUnique(bm25Terms, seenBm25, bg);
      }
      // 同一连续中文词内的 bigram 用 AND 串起来，精确表达短语
      strictGroups.push(bigrams.length > 1 ? `(${bigrams.join(' AND ')})` : bigrams[0]);
    }
  }

  return {
    strictFts: strictGroups.slice(0, 12).join(' AND '),
    relaxedFts: relaxedTokens.slice(0, 18).join(' OR '),
    bm25Terms: bm25Terms.slice(0, 24),
    rawTerms: rawTerms.slice(0, 12),
  };
}

/** 语义友好的长文本分块（优先按空行/标题切分，块间重叠，单节点封顶防爆） */
export function chunkText(text: string, maxChars = 560, overlap = 80, maxChunks = 16): string[] {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const paragraphs = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buf = '';

  const flushBuf = () => {
    const trimmed = buf.trim();
    if (trimmed) chunks.push(trimmed);
    buf = '';
  };

  for (const para of paragraphs) {
    if (chunks.length >= maxChunks) break;
    if (para.length > maxChars) {
      if (buf) flushBuf();
      let pos = 0;
      while (pos < para.length && chunks.length < maxChunks) {
        const end = Math.min(para.length, pos + maxChars);
        chunks.push(para.slice(pos, end).trim());
        if (end >= para.length) break;
        pos = Math.max(pos + 1, end - overlap);
      }
      continue;
    }
    if (buf && buf.length + 2 + para.length > maxChars) {
      const tail = overlap > 0 ? buf.slice(-overlap).trim() : '';
      flushBuf();
      buf = tail ? `${tail}\n${para}` : para;
    } else {
      buf = buf ? `${buf}\n\n${para}` : para;
    }
  }
  if (buf && chunks.length < maxChunks) flushBuf();
  return chunks.slice(0, maxChunks);
}

/** 字符二元组余弦相似度（零外部 API 时的轻量模糊/形态补位通道） */
export function charBigramCosine(a: string, b: string): number {
  const grams = (s: string): Map<string, number> => {
    const compact = normalizeText(s).replace(/\s+/g, '');
    const map = new Map<string, number>();
    const chars = [...compact];
    if (chars.length === 1) {
      map.set(chars[0], 1);
      return map;
    }
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const g = chars[i] + chars[i + 1];
      map.set(g, (map.get(g) || 0) + 1);
    }
    return map;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (!ga.size || !gb.size) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of ga) {
    normA += v * v;
    const bv = gb.get(k);
    if (bv) dot += v * bv;
  }
  for (const v of gb.values()) normB += v * v;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB) || 1);
}

/** 提取命中最密集的原文上下文窗口（按 Unicode 码点切片，不劈断 Emoji） */
export function extractBestSnippet(text: string, rawTerms: string[], width = 88): string {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const chars = [...flat];
  if (chars.length <= width) return flat;

  const lower = flat.toLowerCase();
  let bestPos = -1;
  for (const term of rawTerms) {
    if (!term) continue;
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0) {
      bestPos = [...flat.slice(0, idx)].length;
      break;
    }
  }
  if (bestPos < 0) {
    return `${chars.slice(0, width).join('')}…`;
  }
  const start = Math.max(0, bestPos - Math.floor(width * 0.35));
  const end = Math.min(chars.length, start + width);
  return `${start > 0 ? '…' : ''}${chars.slice(start, end).join('')}${end < chars.length ? '…' : ''}`;
}
