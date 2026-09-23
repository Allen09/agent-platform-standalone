// LiteLLM 网关封装
// 服务端专用，不要在前端组件中直接导入
import { queryDb } from "./db";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
}

export interface ChatCompletionOptions {
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stream?: boolean;
  timeout?: number;
}

export interface GatewayError {
  code: number;
  message: string;
  type:
    | "network"
    | "auth"
    | "model_not_found"
    | "provider_key_missing"
    | "rate_limit"
    | "timeout"
    | "unknown";
}

const DEFAULT_CONNECT_TIMEOUT = 10000;
const DEFAULT_READ_TIMEOUT = 120000;
const SETTINGS_CACHE_TTL_MS = 10000;

interface BaseUrlCache {
  value: string | null;
  source: "db" | "env" | "none";
  expireAt: number;
}

let _baseUrlCache: BaseUrlCache | null = null;

const DEFAULT_LITELLM_BASE_URL = "http://87ff6ad.r22.cpolar.top";

let _settingsTableChecked = false;

async function ensureSettingsTable(): Promise<void> {
  if (_settingsTableChecked) return;
  try {
    await queryDb(
      `CREATE TABLE IF NOT EXISTS app_settings (
        key text PRIMARY KEY,
        value text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )`,
    );
    // 初始种子值：如果表中没有 litellm_base_url，则写入默认新地址
    await queryDb(
      `INSERT INTO app_settings (key, value)
       VALUES ('litellm_base_url', $1)
       ON CONFLICT (key) DO NOTHING`,
      [DEFAULT_LITELLM_BASE_URL],
    );
    _settingsTableChecked = true;
  } catch {
    // 建表失败也不影响运行，后续会 fallback 到 env
  }
}

async function loadBaseUrlFromDb(): Promise<string | null> {
  try {
    await ensureSettingsTable();
    const result = await queryDb<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = $1 LIMIT 1",
      ["litellm_base_url"],
    );
    if (result.rows.length > 0 && result.rows[0].value && result.rows[0].value.trim().length > 0) {
      return result.rows[0].value.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export async function getBaseUrl(bypassCache = false): Promise<string> {
  const now = Date.now();
  if (!bypassCache && _baseUrlCache && _baseUrlCache.expireAt > now) {
    return _baseUrlCache.value || "";
  }
  const dbValue = await loadBaseUrlFromDb();
  const envValue = process.env.LITELLM_BASE_URL || "";
  let value = "";
  let source: BaseUrlCache["source"] = "none";
  if (dbValue) {
    value = dbValue;
    source = "db";
  } else if (envValue) {
    value = envValue;
    source = "env";
  }
  _baseUrlCache = {
    value,
    source,
    expireAt: now + SETTINGS_CACHE_TTL_MS,
  };
  return value;
}

export async function getBaseUrlInfo(bypassCache = false): Promise<{
  value: string;
  source: "db" | "env" | "none";
  host: string;
}> {
  const value = await getBaseUrl(bypassCache);
  let host = "";
  try {
    host = value ? new URL(value).hostname : "";
  } catch {
    host = "(parse error)";
  }
  return {
    value,
    source: _baseUrlCache?.source || "none",
    host,
  };
}

function getMasterKey(): string {
  return process.env.LITELLM_MASTER_KEY || "";
}

function normalizeError(status: number, body: any): GatewayError {
  const msg = body?.error?.message || body?.message || "未知错误";

  if (status === 401 || status === 403) {
    return {
      code: status,
      message: "网关鉴权失败：Master Key 无效或已过期",
      type: "auth",
    };
  }
  if (status === 404) {
    return {
      code: status,
      message: "模型不存在：该模型未在网关注册",
      type: "model_not_found",
    };
  }
  if (status === 400) {
    const lowerMsg = String(msg).toLowerCase();
    if (
      lowerMsg.includes("invalid model name") ||
      lowerMsg.includes("model not found") ||
      lowerMsg.includes("no such model")
    ) {
      return {
        code: status,
        message: "模型不存在：该模型未在网关注册，请检查 model_name 是否正确",
        type: "model_not_found",
      };
    }
  }
  if (status === 429) {
    return {
      code: status,
      message: "网关限流：请求过于频繁，请稍后重试",
      type: "rate_limit",
    };
  }
  if (status === 500) {
    const lowerMsg = String(msg).toLowerCase();
    if (
      lowerMsg.includes("api key") ||
      lowerMsg.includes("auth") ||
      lowerMsg.includes("credential") ||
      lowerMsg.includes("invalid") ||
      lowerMsg.includes("未配置") ||
      lowerMsg.includes("no api key")
    ) {
      return {
        code: status,
        message: "网关已连通，但该模型供应商 Key 未配置或鉴权失败",
        type: "provider_key_missing",
      };
    }
  }
  return {
    code: status,
    message: `网关错误（${status}）：${msg}`,
    type: "unknown",
  };
}

/**
 * 获取当前网关配置（仅返回非敏感信息，用于调试）
 */
export async function getGatewayConfig(bypassCache = false): Promise<{
  baseUrlHost: string;
  baseUrlSource: "db" | "env" | "none";
  baseUrlSet: boolean;
  masterKeySet: boolean;
  baseUrlLen: number;
}> {
  const info = await getBaseUrlInfo(bypassCache);
  return {
    baseUrlHost: info.host,
    baseUrlSource: info.source,
    baseUrlSet: !!info.value,
    baseUrlLen: info.value.length,
    masterKeySet: !!getMasterKey(),
  };
}

/**
 * 校验响应是否为 JSON，否则返回明确错误（防止网关地址失效时返回 cpolar HTML 导致 JSON parse 报错）
 */
function checkJsonResponse(res: Response, baseUrl: string): GatewayError | null {
  if (res.ok) return null;
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("application/json") && !contentType.includes("json")) {
    let host = baseUrl;
    try { host = new URL(baseUrl).hostname; } catch { /* ignore */ }
    return {
      code: res.status,
      message: `网关地址返回了非 JSON（可能地址失效或隧道未启动）：${host} HTTP ${res.status}`,
      type: "network",
    };
  }
  return null;
}

/**
 * 健康检查
 */
export async function healthCheck(): Promise<{ ok: boolean; message: string }> {
  const baseUrl = await getBaseUrl();
  if (!baseUrl) {
    return { ok: false, message: "网关地址未配置（LITELLM_BASE_URL）" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_CONNECT_TIMEOUT);

  try {
    const res = await fetch(`${baseUrl}/health/liveness`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await res.text();
    if (res.ok && text.includes("alive")) {
      return { ok: true, message: text.trim() };
    }
    return { ok: false, message: `健康检查失败（${res.status}）` };
  } catch (e: any) {
    clearTimeout(timer);
    if (e.name === "AbortError") {
      return { ok: false, message: "网关连接超时" };
    }
    return { ok: false, message: `网关连接失败：${e.message || String(e)}` };
  }
}

/**
 * 获取网关模型列表
 */
export async function listGatewayModels(): Promise<{
  success: boolean;
  models?: Array<{ id: string; object: string; owned_by?: string }>;
  error?: GatewayError;
}> {
  const baseUrl = await getBaseUrl();
  const masterKey = getMasterKey();

  if (!baseUrl) {
    return { success: false, error: { code: 500, message: "网关地址未配置", type: "network" } };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_CONNECT_TIMEOUT);

  try {
    const res = await fetch(`${baseUrl}/v1/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${masterKey}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    const nonJsonErr = checkJsonResponse(res, baseUrl);
    if (nonJsonErr) {
      return { success: false, error: nonJsonErr };
    }
    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: normalizeError(res.status, data) };
    }

    return { success: true, models: data.data || [] };
  } catch (e: any) {
    clearTimeout(timer);
    if (e.name === "AbortError") {
      return {
        success: false,
        error: { code: 408, message: "获取模型列表超时", type: "timeout" },
      };
    }
    return {
      success: false,
      error: { code: 500, message: `网络错误：${e.message || String(e)}`, type: "network" },
    };
  }
}

/**
 * Chat Completion（非流式）
 */
export async function chatCompletion(
  model: string,
  messages: ChatMessage[],
  options: ChatCompletionOptions = {},
): Promise<{
  success: boolean;
  data?: {
    id?: string;
    model: string;
    content: string;
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    latency_ms: number;
  };
  error?: GatewayError;
}> {
  const baseUrl = await getBaseUrl();
  const masterKey = getMasterKey();

  if (!baseUrl) {
    return { success: false, error: { code: 500, message: "网关地址未配置", type: "network" } };
  }
  if (!masterKey) {
    return { success: false, error: { code: 500, message: "网关 Master Key 未配置", type: "auth" } };
  }

  const startTime = Date.now();
  const timeout = options.timeout || DEFAULT_READ_TIMEOUT;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${masterKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature,
        max_tokens: options.max_tokens,
        top_p: options.top_p,
        stream: false,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const latency_ms = Date.now() - startTime;
    const nonJsonErr = checkJsonResponse(res, baseUrl);
    if (nonJsonErr) {
      return { success: false, error: nonJsonErr };
    }
    const data = await res.json();

    if (!res.ok) {
      return { success: false, error: normalizeError(res.status, data) };
    }

    const content = data.choices?.[0]?.message?.content || "";
    return {
      success: true,
      data: {
        id: data.id,
        model: data.model || model,
        content,
        usage: data.usage,
        latency_ms,
      },
    };
  } catch (e: any) {
    clearTimeout(timer);
    if (e.name === "AbortError") {
      return {
        success: false,
        error: { code: 408, message: "请求超时", type: "timeout" },
      };
    }
    return {
      success: false,
      error: { code: 500, message: `网络错误：${e.message || String(e)}`, type: "network" },
    };
  }
}

/**
 * Chat Completion（流式，返回 ReadableStream 供 SSE 透传）
 */
export async function chatCompletionStream(
  model: string,
  messages: ChatMessage[],
  options: ChatCompletionOptions = {},
): Promise<{
  success: boolean;
  stream?: ReadableStream<Uint8Array>;
  error?: GatewayError;
}> {
  const baseUrl = await getBaseUrl();
  const masterKey = getMasterKey();

  if (!baseUrl) {
    return { success: false, error: { code: 500, message: "网关地址未配置", type: "network" } };
  }
  if (!masterKey) {
    return { success: false, error: { code: 500, message: "网关 Master Key 未配置", type: "auth" } };
  }

  const timeout = options.timeout || DEFAULT_READ_TIMEOUT;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${masterKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature,
        max_tokens: options.max_tokens,
        top_p: options.top_p,
        stream: true,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return { success: false, error: normalizeError(res.status, data) };
    }

    return { success: true, stream: res.body || undefined };
  } catch (e: any) {
    clearTimeout(timer);
    if (e.name === "AbortError") {
      return {
        success: false,
        error: { code: 408, message: "请求超时", type: "timeout" },
      };
    }
    return {
      success: false,
      error: { code: 500, message: `网络错误：${e.message || String(e)}`, type: "network" },
    };
  }
}
