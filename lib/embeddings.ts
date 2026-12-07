/**
 * OpenAI 兼容 Embedding 客户端与 Float32 向量编解码。
 *
 * 设计要点：
 *   - 零配置开箱即用：未填 Embedding 配置时静默停用，检索自动走增强 FTS5 + 字符模糊融合；
 *   - 配置后支持硅基流动（BAAI/bge-m3）、通义 DashScope、Jina、OpenAI、本机 Ollama 等任意
 *     OpenAI `/embeddings` 兼容端点；
 *   - 向量入库前统一 L2 归一化，检索时点积即余弦相似度，零原生扩展依赖。
 */
import { getConfig } from './config.js';
import { errorMessage, isAbortError } from './errors.js';

const EMBED_TIMEOUT_MS = 20_000;
const MAX_BATCH = 16;

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export function getEmbeddingConfig(override?: Partial<EmbeddingConfig>): EmbeddingConfig {
  const cfg = getConfig();
  return {
    baseUrl: String(override?.baseUrl ?? cfg.embeddingBaseUrl ?? '').trim().replace(/\/+$/, ''),
    apiKey: String(override?.apiKey ?? cfg.embeddingApiKey ?? '').trim(),
    model: String(override?.model ?? cfg.embeddingModel ?? '').trim(),
  };
}

function isLocalUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|host\.docker\.internal)(:\d+)?(\/|$)/i.test(url);
}

/** 是否已配置可用的 Embedding 后端（本机 Ollama 允许免 API Key） */
export function embeddingConfigured(override?: Partial<EmbeddingConfig>): boolean {
  const c = getEmbeddingConfig(override);
  if (!c.baseUrl || !c.model) return false;
  return !!c.apiKey || isLocalUrl(c.baseUrl);
}

/** 向量版本标识：切换模型或服务商时据此识别过期向量并自动增量重算 */
export function activeEmbeddingKey(override?: Partial<EmbeddingConfig>): string {
  const c = getEmbeddingConfig(override);
  return embeddingConfigured(c) ? `${c.baseUrl}|${c.model}` : '';
}

export function normalizeVector(arr: ArrayLike<number>): Float32Array {
  const out = new Float32Array(arr.length);
  let sumSq = 0;
  for (let i = 0; i < arr.length; i += 1) {
    const v = Number(arr[i]) || 0;
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    for (let i = 0; i < out.length; i += 1) out[i] /= norm;
  }
  return out;
}

export function encodeVector(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

export function decodeVector(raw: unknown, expectedDim?: number): Float32Array | null {
  if (!raw) return null;
  let bytes: Uint8Array | null = null;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  else if (typeof raw === 'string') bytes = new Uint8Array(Buffer.from(raw, 'base64'));
  if (!bytes || bytes.byteLength < 4 || bytes.byteLength % 4 !== 0) return null;
  // 拷贝到 4 字节对齐的 ArrayBuffer，避免非对齐 byteOffset 导致 Float32Array 构造抛 RangeError
  const aligned = bytes.byteOffset % 4 === 0
    ? new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
    : new Float32Array(bytes.slice().buffer);
  if (expectedDim && aligned.length !== expectedDim) return null;
  return aligned;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
}

/** 批量请求 OpenAI 兼容 /embeddings 端点 */
export async function embedTexts(
  texts: string[],
  opts?: { config?: Partial<EmbeddingConfig>; signal?: AbortSignal },
): Promise<{ vectors: Float32Array[]; dim: number; model: string }> {
  const c = getEmbeddingConfig(opts?.config);
  if (!embeddingConfigured(c)) {
    throw Object.assign(new Error('未配置 Embedding 服务地址或模型名'), { status: 400, isUserError: true });
  }
  if (!texts.length) return { vectors: [], dim: 0, model: c.model };

  const all: Float32Array[] = [];
  let dim = 0;
  for (let offset = 0; offset < texts.length; offset += MAX_BATCH) {
    const batch = texts.slice(offset, offset + MAX_BATCH).map((t) => String(t || '').slice(0, 6000) || ' ');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), EMBED_TIMEOUT_MS);
    const onAbort = () => ctl.abort();
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts?.signal?.aborted) ctl.abort();

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (c.apiKey) headers.Authorization = `Bearer ${c.apiKey}`;
      const res = await fetch(`${c.baseUrl}/embeddings`, {
        method: 'POST',
        signal: ctl.signal,
        headers,
        body: JSON.stringify({ model: c.model, input: batch }),
      });
      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        throw Object.assign(
          new Error(`Embedding 接口返回 ${res.status}${raw ? `：${raw.slice(0, 200)}` : ''}`),
          { status: res.status === 401 ? 401 : 400, isUserError: true },
        );
      }
      const json = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
      const rows = Array.isArray(json?.data) ? [...json.data] : [];
      rows.sort((x, y) => (x.index ?? 0) - (y.index ?? 0));
      if (rows.length !== batch.length) {
        throw new Error(`Embedding 返回条数不匹配（期望 ${batch.length}，实际 ${rows.length}）`);
      }
      for (const r of rows) {
        if (!Array.isArray(r.embedding) || !r.embedding.length) {
          throw new Error('Embedding 返回了空向量');
        }
        const vec = normalizeVector(r.embedding);
        if (!dim) dim = vec.length;
        all.push(vec);
      }
    } catch (err) {
      if (isAbortError(err)) {
        throw Object.assign(new Error('Embedding 请求超时'), { status: 504, isUserError: true });
      }
      if ((err as { isUserError?: boolean })?.isUserError) throw err;
      throw Object.assign(new Error(`连接 Embedding 失败：${errorMessage(err)}`), { status: 502, isUserError: true });
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener('abort', onAbort);
    }
  }

  return { vectors: all, dim, model: c.model };
}

/** 供设置页「测试 Embedding」使用，返回向量维度与耗时 */
export async function testEmbeddingConnection(override?: Partial<EmbeddingConfig>) {
  const t0 = Date.now();
  const res = await embedTexts(['Workbot 混合语义检索连通性测试'], { config: override });
  return {
    ok: true,
    model: res.model,
    dim: res.dim,
    ms: Date.now() - t0,
  };
}
