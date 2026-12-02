/**
 * REST runtime 适配器。
 *
 * 请求契约（可由版本 runtime_config 覆盖）：
 *   POST {base_url}{path}
 *   body: { model_code, model_id, version, inputs, params }  // 可通过 request_mapping 改写成扁平/嵌套字段
 *   headers: runtime.headers + auth_ref 解析出的鉴权头 + runtime_config.headers
 *
 * 响应契约：
 *   { outputs: { variable: number } }
 *   或 { data: { outputs: {...} } }
 *   或直接返回数值字段对象
 *   可通过 runtime_config.response_mapping.outputs_path 指定点路径。
 */
import { resolveAuthHeaders, sanitizeRawResponse } from './auth';
import {
  RuntimeCallError,
  joinUrl,
  type RuntimeCallInput,
  type RuntimeCallResult,
  type RuntimeResponseMapping,
} from './types';

const DEFAULT_TIMEOUT_MS = 30000;
const RETRIABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 505]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getPath(source: unknown, path: string): unknown {
  if (!path) return source;
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object' && key in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, source);
}

function toNumeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickOutputSource(body: unknown, mapping?: RuntimeResponseMapping): Record<string, unknown> {
  if (mapping?.outputs_path) {
    const picked = getPath(body, mapping.outputs_path);
    if (!isPlainObject(picked)) {
      throw new RuntimeCallError(
        'INVALID_RESPONSE',
        `响应中未找到 outputs_path「${mapping.outputs_path}」对应的对象`,
      );
    }
    return picked;
  }
  if (isPlainObject(body)) {
    if (isPlainObject(body.outputs)) return body.outputs;
    if (isPlainObject(body.data) && isPlainObject(body.data.outputs)) return body.data.outputs;
    if (isPlainObject(body.result) && isPlainObject(body.result.outputs)) return body.result.outputs;
    if (isPlainObject(body.result)) return body.result;
    if (isPlainObject(body.data)) return body.data;
    return body;
  }
  throw new RuntimeCallError('INVALID_RESPONSE', 'REST runtime 返回的响应不是 JSON 对象');
}

export function parseRuntimeOutputs(
  body: unknown,
  outputCodes?: string[],
  mapping?: RuntimeResponseMapping,
): Record<string, number> {
  const source = pickOutputSource(body, mapping);
  const outputs: Record<string, number> = {};

  if (outputCodes && outputCodes.length > 0) {
    const missing: string[] = [];
    for (const code of outputCodes) {
      const value = toNumeric(source[code]);
      if (value === null) missing.push(code);
      else outputs[code] = value;
    }
    if (missing.length > 0) {
      throw new RuntimeCallError(
        'MISSING_OUTPUT',
        `REST runtime 响应缺少有效输出字段：${missing.join(', ')}`,
      );
    }
    return outputs;
  }

  for (const [key, value] of Object.entries(source)) {
    const n = toNumeric(value);
    if (n !== null) outputs[key] = n;
  }
  if (Object.keys(outputs).length === 0) {
    throw new RuntimeCallError('INVALID_RESPONSE', 'REST runtime 响应中没有任何数值型输出字段');
  }
  return outputs;
}

function extractServerErrorCode(body: unknown, mapping?: RuntimeResponseMapping): string | null {
  const path = mapping?.error_code_path;
  if (path) {
    const value = getPath(body, path);
    return value === undefined || value === null ? null : String(value);
  }
  if (isPlainObject(body)) {
    if (body.error_code !== undefined && body.error_code !== null) return String(body.error_code);
    if (typeof body.code === 'number' && body.code !== 0) return String(body.code);
    if (typeof body.code === 'string' && body.code.toLowerCase() !== 'ok' && body.code !== '0') return body.code;
  }
  return null;
}

function businessError(
  body: unknown,
  mapping?: RuntimeResponseMapping,
): { code: string; message: string } | null {
  if (!mapping?.success_values || mapping.success_values.length === 0) return null;
  const path = mapping.error_code_path || 'code';
  const value = getPath(body, path);
  if (value === undefined || value === null) return null;
  const allowed = new Set(mapping.success_values.map((v) => String(v)));
  if (allowed.has(String(value))) return null;
  const msg =
    (isPlainObject(body) && (body.msg || body.message || body.error)) ||
    `业务返回码 ${String(value)} 不在成功集合内`;
  return { code: String(value), message: String(msg) };
}

export async function callRestRuntime(input: RuntimeCallInput): Promise<RuntimeCallResult> {
  const { runtime } = input;
  if (!runtime.base_url) {
    throw new RuntimeCallError('INVALID_CONFIG', 'REST runtime 缺少 base_url 配置');
  }
  const path = input.path ?? runtime.path_template ?? '';
  const url = joinUrl(runtime.base_url, path);
  const method = String(input.method || runtime.method || 'POST').toUpperCase();
  const timeoutMs = Math.max(1, input.timeoutMs ?? runtime.default_timeout_ms ?? DEFAULT_TIMEOUT_MS);
  const retries = Math.max(0, input.retries ?? runtime.max_retries ?? 0);
  const fetchImpl = input.fetchImpl ?? fetch;
  const retryDelayMs = input.retryDelayMs ?? 150;

  const auth = await resolveAuthHeaders(runtime.auth_type, runtime.auth_ref);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...runtime.headers,
    ...(input.headers ?? {}),
    ...auth.headers,
  };

  const started = Date.now();
  let lastError: RuntimeCallError | null = null;

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify(input.body),
        signal: controller.signal,
      });
      const rawText = await response.text();
      let parsed: unknown = null;
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsed = null;
      }

      if (!response.ok) {
        const retriable = RETRIABLE_STATUS.has(response.status);
        const err = new RuntimeCallError(
          'HTTP_ERROR',
          `REST runtime 调用失败：HTTP ${response.status} ${response.statusText || ''}`.trim() +
            (rawText ? `，响应片段：${sanitizeRawResponse(rawText, auth.secrets, 300)}` : ''),
          {
            httpStatus: response.status,
            serverErrorCode: extractServerErrorCode(parsed, input.responseMapping),
            latencyMs: Date.now() - started,
            attempts: attempt,
            retriable,
          },
        );
        lastError = err;
        if (retriable && attempt <= retries) {
          await delay(retryDelayMs * attempt);
          continue;
        }
        throw err;
      }

      const biz = businessError(parsed, input.responseMapping);
      if (biz) {
        throw new RuntimeCallError('HTTP_ERROR', `REST runtime 返回业务错误：${biz.message}`, {
          httpStatus: response.status,
          serverErrorCode: biz.code,
          latencyMs: Date.now() - started,
          attempts: attempt,
        });
      }

      const outputs = parseRuntimeOutputs(parsed, input.outputCodes, input.responseMapping);
      const unitWarnings = isPlainObject(parsed) && Array.isArray(parsed.unit_warnings)
        ? parsed.unit_warnings.map(String)
        : [];

      return {
        outputs,
        rawResponse: sanitizeRawResponse(parsed ?? rawText, auth.secrets),
        httpStatus: response.status,
        latencyMs: Date.now() - started,
        attempts: attempt,
        runtimeType: 'rest',
        unitWarnings,
      };
    } catch (e) {
      if (e instanceof RuntimeCallError) {
        if (e.retriable && attempt <= retries) {
          lastError = e;
          await delay(retryDelayMs * attempt);
          continue;
        }
        throw e;
      }
      const isAbort = e instanceof Error && e.name === 'AbortError';
      const err = new RuntimeCallError(
        isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
        isAbort
          ? `REST runtime 调用超时（${timeoutMs}ms）`
          : `REST runtime 网络错误：${e instanceof Error ? e.message : String(e)}`,
        {
          latencyMs: Date.now() - started,
          attempts: attempt,
          retriable: true,
          cause: e,
        },
      );
      lastError = err;
      if (attempt <= retries) {
        await delay(retryDelayMs * attempt);
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new RuntimeCallError('NETWORK_ERROR', 'REST runtime 调用失败');
}

/** 健康检查：GET/HEAD {base_url}{health_path}，2xx 视为健康 */
export async function checkRestHealth(
  runtime: RuntimeCallInput['runtime'],
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; latency_ms: number; http_status: number | null; error_code: string | null; error: string | null }> {
  if (!runtime.base_url) {
    return { ok: false, latency_ms: 0, http_status: null, error_code: 'INVALID_CONFIG', error: '缺少 base_url' };
  }
  const url = joinUrl(runtime.base_url, runtime.health_path || '/health');
  const timeoutMs = Math.max(1, opts.timeoutMs ?? Math.min(runtime.default_timeout_ms || DEFAULT_TIMEOUT_MS, 10000));
  const fetchImpl = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const auth = await resolveAuthHeaders(runtime.auth_type, runtime.auth_ref);
    const response = await fetchImpl(url, {
      method: String(runtime.health_method || 'GET').toUpperCase(),
      headers: { ...runtime.headers, ...auth.headers },
      signal: controller.signal,
    });
    return {
      ok: response.ok,
      latency_ms: Date.now() - started,
      http_status: response.status,
      error_code: response.ok ? null : `HTTP_${response.status}`,
      error: response.ok ? null : `健康检查失败：HTTP ${response.status}`,
    };
  } catch (e) {
    const isAbort = e instanceof Error && e.name === 'AbortError';
    return {
      ok: false,
      latency_ms: Date.now() - started,
      http_status: null,
      error_code: isAbort ? 'TIMEOUT' : e instanceof RuntimeCallError ? e.code : 'NETWORK_ERROR',
      error: isAbort ? `健康检查超时（${timeoutMs}ms）` : e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
  }
}
