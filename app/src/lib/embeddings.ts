/**
 * 嵌入调用（OpenAI 兼容 /v1/embeddings）。
 *
 * 设计取舍（P2.1 D0/D1）：
 *   - 不引入新组件，先探测现有模型网关是否提供 embeddings；
 *   - 任何失败都不抛错：返回 null，由检索层降级为纯关键词；
 *   - 5 分钟探测缓存 + 失败后 60 秒熔断，避免每轮对话都打网关。
 */
import { getBaseUrl } from './litellm';

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  dim: number | null;
}

export interface EmbeddingResult {
  vectors: number[][];
  model: string;
  dim: number;
}

const PROBE_TTL_MS = 5 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 60 * 1000;

let probeCache: { ok: boolean; expireAt: number; model: string | null } | null = null;
let disabledUntil = 0;

function timeoutMs(): number {
  const raw = Number(process.env.EMBEDDING_TIMEOUT_MS ?? '4000');
  return Number.isFinite(raw) && raw > 0 ? raw : 4000;
}

function embeddingFlag(): string {
  return (process.env.EMBEDDING_ENABLED ?? '').trim().toLowerCase();
}

/** 显式关闭优先；未配置模型时视为未启用（零行为变化） */
export function embeddingEnabled(): boolean {
  const flag = embeddingFlag();
  if (flag === 'false' || flag === '0' || flag === 'off') return false;
  return Boolean((process.env.EMBEDDING_MODEL ?? '').trim());
}

function trimBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/** 解析嵌入配置；缺少地址或模型返回 null */
export async function resolveEmbeddingConfig(): Promise<EmbeddingConfig | null> {
  if (!embeddingEnabled()) return null;
  const envBase = (process.env.EMBEDDING_BASE_URL ?? '').trim();
  const baseUrl = trimBaseUrl(envBase || (await getBaseUrl().catch(() => '')));
  const model = (process.env.EMBEDDING_MODEL ?? '').trim();
  if (!baseUrl || !model) return null;
  const rawDim = Number(process.env.EMBEDDING_DIM ?? '0');
  const apiKey =
    (process.env.EMBEDDING_API_KEY ?? '').trim() ||
    (process.env.LITELLM_MASTER_KEY ?? '').trim();
  return {
    baseUrl,
    apiKey,
    model,
    dim: Number.isFinite(rawDim) && rawDim > 0 ? rawDim : null,
  };
}

interface EmbeddingResponseBody {
  data?: Array<{ embedding?: unknown; index?: unknown }>;
  model?: unknown;
}

function parseVectors(body: EmbeddingResponseBody): number[][] | null {
  if (!Array.isArray(body.data) || body.data.length === 0) return null;
  const sorted = [...body.data].sort(
    (a, b) => Number(a.index ?? 0) - Number(b.index ?? 0),
  );
  const vectors: number[][] = [];
  for (const item of sorted) {
    if (!Array.isArray(item.embedding)) return null;
    const vector = item.embedding.map((value) => Number(value));
    if (vector.length === 0 || vector.some((value) => !Number.isFinite(value))) return null;
    vectors.push(vector);
  }
  const dim = vectors[0].length;
  if (vectors.some((vector) => vector.length !== dim)) return null;
  return vectors;
}

/**
 * 批量嵌入；不可用/失败/超时返回 null（调用方降级关键词）。
 */
export async function embedTexts(texts: string[]): Promise<EmbeddingResult | null> {
  const inputs = texts.map((text) => String(text ?? '')).filter((text) => text.length > 0);
  if (inputs.length === 0) return null;
  if (Date.now() < disabledUntil) return null;

  const config = await resolveEmbeddingConfig();
  if (!config) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    const res = await fetch(`${config.baseUrl}/v1/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: config.model, input: inputs }),
      signal: controller.signal,
    });
    if (!res.ok) {
      disabledUntil = Date.now() + FAILURE_COOLDOWN_MS;
      probeCache = { ok: false, expireAt: Date.now() + PROBE_TTL_MS, model: config.model };
      return null;
    }
    const body = (await res.json()) as EmbeddingResponseBody;
    const vectors = parseVectors(body);
    if (!vectors) {
      disabledUntil = Date.now() + FAILURE_COOLDOWN_MS;
      probeCache = { ok: false, expireAt: Date.now() + PROBE_TTL_MS, model: config.model };
      return null;
    }
    disabledUntil = 0;
    probeCache = { ok: true, expireAt: Date.now() + PROBE_TTL_MS, model: config.model };
    return {
      vectors,
      model: typeof body.model === 'string' && body.model ? body.model : config.model,
      dim: vectors[0].length,
    };
  } catch {
    disabledUntil = Date.now() + FAILURE_COOLDOWN_MS;
    probeCache = { ok: false, expireAt: Date.now() + PROBE_TTL_MS, model: config.model };
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 探测网关是否提供可用 embeddings（带缓存）；供运维/检索自检使用 */
export async function probeEmbeddings(): Promise<boolean> {
  if (!embeddingEnabled()) return false;
  if (probeCache && probeCache.expireAt > Date.now()) return probeCache.ok;
  const result = await embedTexts(['ping']);
  return Boolean(result);
}

/** 测试/运维用：清空探测缓存与熔断 */
export function resetEmbeddingState(): void {
  probeCache = null;
  disabledUntil = 0;
}
