// LiteLLM 网关封装 + 直连适配层
// 服务端专用，不要在前端组件中直接导入
//
// 两种执行模式（由 LLM_MODE 控制）：
//   gateway（默认）——所有请求经 LiteLLM 网关转发
//   local         ——按 models 表的 provider/api_base/api_key 直连厂商
//   auto          ——model 配置齐全（api_base + api_key）时直连，否则回退网关
// 上层调用方（chat / workflow / models 测试）完全不需要感知模式差异。
import { queryDb, assertTablesExist } from "./db";
import { getAdapter } from "./llm/provider";
import { recordUsage, type UsageSource } from "./llm/usage";
import type { LlmUsage, ProviderConfig } from "./llm/types";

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
  /** 记账用：调用来源 */
  source?: UsageSource;
  /** 记账用：调用人 / 团队 / Agent / 运行实例 */
  userId?: string;
  teamId?: string;
  agentId?: string;
  runId?: string;
}

export interface GatewayError {
  code: number;
  message: string;
  type:
    | "network"
    | "auth"
    | "model_disabled"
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
  expireAt: number;
}

let _baseUrlCache: BaseUrlCache | null = null;

let _settingsTableChecked = false;

/** 运行时只读校验：app_settings 表由 `pnpm run db:init` 创建。 */
async function ensureSettingsTable(): Promise<void> {
  if (_settingsTableChecked) return;
  await assertTablesExist(["app_settings"]);
  _settingsTableChecked = true;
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
  const value = dbValue || envValue;
  _baseUrlCache = {
    value,
    expireAt: now + SETTINGS_CACHE_TTL_MS,
  };
  return value;
}

function getMasterKey(): string {
  return process.env.LITELLM_MASTER_KEY || "";
}

/**
 * 把上游错误归一化为可读错误。
 * label 用于区分错误来源：网关调用传 "网关"（默认），直连厂商传 provider 名。
 */
function normalizeError(status: number, body: any, label = "网关"): GatewayError {
  const msg = body?.error?.message || body?.message || "未知错误";

  if (status === 401 || status === 403) {
    return {
      code: status,
      message:
        label === "网关"
          ? "网关鉴权失败：Master Key 无效或已过期"
          : `${label} 鉴权失败：API Key 无效或无权限`,
      type: "auth",
    };
  }
  if (status === 404) {
    return {
      code: status,
      message:
        label === "网关"
          ? "模型不存在：该模型未在网关注册"
          : `${label} 返回模型不存在，请检查 model_name 是否正确`,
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
        message:
          label === "网关"
            ? "模型不存在：该模型未在网关注册，请检查 model_name 是否正确"
            : `${label} 返回模型不存在，请检查 model_name 是否正确`,
        type: "model_not_found",
      };
    }
  }
  if (status === 429) {
    return {
      code: status,
      message: `${label}限流：请求过于频繁，请稍后重试`,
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
        message:
          label === "网关"
            ? "网关已连通，但该模型供应商 Key 未配置或鉴权失败"
            : `${label} 鉴权失败：API Key 未配置或无效`,
        type: "provider_key_missing",
      };
    }
  }
  return {
    code: status,
    message: `${label}错误（${status}）：${msg}`,
    type: "unknown",
  };
}

/**
 * 校验响应是否为 JSON，否则返回明确错误（防止网关地址失效时返回 HTML 导致 JSON parse 报错）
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

/** 执行模式：gateway（默认）/ local（直连）/ auto（配置齐全则直连） */
function getLlmMode(): "gateway" | "local" | "auto" {
  const raw = (process.env.LLM_MODE || "").trim().toLowerCase();
  if (raw === "local" || raw === "auto") return raw;
  return "gateway";
}

const MODEL_CONFIG_COLUMNS = `id, name, model_name, provider, api_base, api_key,
  connect_timeout, read_timeout, max_retries, retry_interval, backoff_algorithm,
  input_price_per_million, output_price_per_million, enabled`;

function rowToProviderConfig(
  row: Record<string, unknown>,
  fallbackModel: string,
): ProviderConfig {
  return {
    modelName: String(row.model_name || row.name || fallbackModel),
    provider: String(row.provider || ""),
    apiBase: String(row.api_base || ""),
    apiKey: String(row.api_key || ""),
    connectTimeout: Number(row.connect_timeout) || DEFAULT_CONNECT_TIMEOUT,
    readTimeout: Number(row.read_timeout) || DEFAULT_READ_TIMEOUT,
    maxRetries: Number(row.max_retries) || 0,
    retryInterval: Number(row.retry_interval) || 1000,
    backoff: String(row.backoff_algorithm || "exponential"),
    inputPrice: Number(row.input_price_per_million) || 0,
    outputPrice: Number(row.output_price_per_million) || 0,
  };
}

/**
 * 把平台侧的模型引用解析为「直连所需的完整连接配置」，并顺带做启用校验。
 *
 * 三条路径：
 *   1) 物理模型名（models.name / models.model_name）→ 校验 enabled，取该行全部连接字段
 *   2) 别名（model_aliases.alias）→ 校验别名 enabled，按 priority/weight 挑第一个
 *      启用的物理模型，取其连接字段（别名只是平台侧语义名，不能直接发给网关/厂商）
 *   3) 都查不到（网关直配、非平台管理）→ 返回仅有 modelName 的空配置，交给网关分支处理
 *
 * 数据库异常时同样降级为空配置，避免把调用链打挂。
 */
async function resolveModelConfig(
  modelRef: string,
): Promise<{ config?: ProviderConfig; error?: GatewayError }> {
  if (!modelRef) return { config: undefined };
  try {
    // 路径 1：直接匹配物理模型
    const direct = await queryDb(
      `SELECT ${MODEL_CONFIG_COLUMNS} FROM models WHERE name = $1 OR model_name = $1 LIMIT 1`,
      [modelRef],
    );
    if (direct.rows.length > 0) {
      const row = direct.rows[0] as Record<string, unknown>;
      if (!Boolean(row.enabled)) {
        return {
          error: {
            code: 403,
            message: `模型 "${modelRef}" 已被禁用`,
            type: "model_disabled",
          },
        };
      }
      return { config: rowToProviderConfig(row, modelRef) };
    }

    // 路径 2：按别名解析
    const aliasRes = await queryDb(
      `SELECT models, enabled FROM model_aliases WHERE alias = $1 LIMIT 1`,
      [modelRef],
    );
    if (aliasRes.rows.length > 0) {
      const aliasRow = aliasRes.rows[0] as Record<string, unknown>;
      if (aliasRow.enabled === false) {
        return {
          error: {
            code: 403,
            message: `别名 "${modelRef}" 已被禁用`,
            type: "model_disabled",
          },
        };
      }
      const rawEntries = aliasRow.models as
        | Array<Record<string, unknown>>
        | undefined;
      const entries = Array.isArray(rawEntries) ? rawEntries : [];
      if (entries.length === 0) {
        return {
          error: {
            code: 403,
            message: `别名 "${modelRef}" 下未配置任何模型`,
            type: "model_disabled",
          },
        };
      }

      // priority 高优先，其次 weight 高优先
      const sorted = [...entries].sort((a, b) => {
        const pa = Number(a.priority ?? 1);
        const pb = Number(b.priority ?? 1);
        if (pa !== pb) return pb - pa;
        return Number(b.weight ?? 0) - Number(a.weight ?? 0);
      });

      const ids = sorted
        .map((m) => String(m.model_id ?? ""))
        .filter((id) => id);

      if (ids.length > 0) {
        const placeholders = ids.map((_, i) => `$${i + 1}`).join(",");
        const modelRes = await queryDb(
          `SELECT ${MODEL_CONFIG_COLUMNS} FROM models WHERE id IN (${placeholders})`,
          ids,
        );
        const byId = new Map<string, Record<string, unknown>>();
        for (const r of modelRes.rows) {
          const row = r as Record<string, unknown>;
          byId.set(String(row.id), row);
        }
        for (const entry of sorted) {
          const id = String(entry.model_id ?? "");
          const row = id ? byId.get(id) : undefined;
          if (row && Boolean(row.enabled)) {
            return { config: rowToProviderConfig(row, modelRef) };
          }
        }
        return {
          error: {
            code: 403,
            message: `别名 "${modelRef}" 下所有模型均已禁用`,
            type: "model_disabled",
          },
        };
      }

      // 兜底：别名条目里直接写了 model_name（未绑定 models 表）
      for (const entry of sorted) {
        const name = String(entry.model_name ?? "").trim();
        if (name) {
          return {
            config: {
              modelName: name,
              provider: "",
              apiBase: "",
              apiKey: "",
              connectTimeout: DEFAULT_CONNECT_TIMEOUT,
              readTimeout: DEFAULT_READ_TIMEOUT,
              maxRetries: 0,
              retryInterval: 1000,
              backoff: "exponential",
              inputPrice: 0,
              outputPrice: 0,
            },
          };
        }
      }
      return {
        error: {
          code: 403,
          message: `别名 "${modelRef}" 下未配置任何模型`,
          type: "model_disabled",
        },
      };
    }
  } catch (e) {
    // 数据库异常不阻断调用，避免把网关打挂
    console.warn(
      "[llm] resolveModelConfig skipped:",
      e instanceof Error ? e.message : String(e),
    );
  }
  return {
    config: {
      modelName: modelRef,
      provider: "",
      apiBase: "",
      apiKey: "",
      connectTimeout: DEFAULT_CONNECT_TIMEOUT,
      readTimeout: DEFAULT_READ_TIMEOUT,
      maxRetries: 0,
      retryInterval: 1000,
      backoff: "exponential",
      inputPrice: 0,
      outputPrice: 0,
    },
  };
}

/** 是否走本地直连：模式允许 + 该模型配置齐全 + provider 适配器可用 */
function shouldUseLocal(config: ProviderConfig | undefined): boolean {
  if (!config) return false;
  const mode = getLlmMode();
  if (mode === "gateway") return false;
  if (!config.apiBase || !config.apiKey) return false;
  return getAdapter(config.provider).supported;
}

/** 指数/线性退避等待 */
function backoffDelay(
  algorithm: string,
  attempt: number,
  interval: number,
): number {
  if (algorithm === "none") return 0;
  if (algorithm === "linear") return interval * attempt;
  return interval * Math.pow(2, attempt - 1);
}

/** 直连非流式调用（含 5xx / 网络错误的简单重试） */
async function localChatCompletion(
  config: ProviderConfig,
  messages: ChatMessage[],
  options: ChatCompletionOptions,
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
  const adapter = getAdapter(config.provider);
  const startTime = Date.now();
  const timeout = options.timeout || config.readTimeout || DEFAULT_READ_TIMEOUT;
  const attempts = Math.min(Math.max(config.maxRetries, 1), 3);

  let lastError: GatewayError | undefined;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      const wait = backoffDelay(config.backoff, attempt, config.retryInterval);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(adapter.buildUrl(config, false), {
        method: "POST",
        headers: adapter.buildHeaders(config),
        body: JSON.stringify(
          adapter.buildBody(config, {
            model: config.modelName,
            messages,
            temperature: options.temperature,
            max_tokens: options.max_tokens,
            top_p: options.top_p,
            stream: false,
            timeout,
          }),
        ),
        signal: controller.signal,
      });
      clearTimeout(timer);

      const latency_ms = Date.now() - startTime;
      const body = await res.json().catch(() => ({}));

      if (!res.ok) {
        lastError = normalizeError(res.status, body, config.provider || "厂商");
        // 4xx 不重试，直接返回
        if (res.status < 500) return { success: false, error: lastError };
        continue;
      }

      const parsed = adapter.parseJson(body, config);
      return {
        success: true,
        data: {
          id: parsed.id,
          model: parsed.model,
          content: parsed.content,
          usage: parsed.usage,
          latency_ms,
        },
      };
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof Error && e.name === "AbortError") {
        lastError = { code: 408, message: "请求超时", type: "timeout" };
      } else {
        lastError = {
          code: 500,
          message: `网络错误：${e instanceof Error ? e.message : String(e)}`,
          type: "network",
        };
      }
    }
  }

  return {
    success: false,
    error: lastError || {
      code: 500,
      message: "调用失败",
      type: "unknown",
    },
  };
}

/** 直连流式调用：厂商返回的 OpenAI 兼容 SSE 直接透传 */
async function localChatCompletionStream(
  config: ProviderConfig,
  messages: ChatMessage[],
  options: ChatCompletionOptions,
): Promise<{
  success: boolean;
  stream?: ReadableStream<Uint8Array>;
  error?: GatewayError;
}> {
  const adapter = getAdapter(config.provider);
  const timeout = options.timeout || config.readTimeout || DEFAULT_READ_TIMEOUT;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetch(adapter.buildUrl(config, true), {
      method: "POST",
      headers: adapter.buildHeaders(config),
      body: JSON.stringify(
        adapter.buildBody(config, {
          model: config.modelName,
          messages,
          temperature: options.temperature,
          max_tokens: options.max_tokens,
          top_p: options.top_p,
          stream: true,
          timeout,
        }),
      ),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return {
        success: false,
        error: normalizeError(res.status, body, config.provider || "厂商"),
      };
    }

    return { success: true, stream: res.body || undefined };
  } catch (e) {
    clearTimeout(timer);
    if (e instanceof Error && e.name === "AbortError") {
      return {
        success: false,
        error: { code: 408, message: "请求超时", type: "timeout" },
      };
    }
    return {
      success: false,
      error: {
        code: 500,
        message: `网络错误：${e instanceof Error ? e.message : String(e)}`,
        type: "network",
      },
    };
  }
}

/** 无连接信息的最小配置，仅用于记账（模型未注册或被禁用时） */
function emptyConfig(model: string): ProviderConfig {
  return {
    modelName: model,
    provider: "",
    apiBase: "",
    apiKey: "",
    connectTimeout: 0,
    readTimeout: 0,
    maxRetries: 0,
    retryInterval: 0,
    backoff: "none",
    inputPrice: 0,
    outputPrice: 0,
  };
}

/** 归一化上游 usage：把 completion_tokens_details.reasoning_tokens 提到顶层 */
function normalizeUsage(raw: {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
} | undefined): LlmUsage | undefined {
  if (!raw) return undefined;
  return {
    prompt_tokens: Number(raw.prompt_tokens || 0),
    completion_tokens: Number(raw.completion_tokens || 0),
    reasoning_tokens: Number(raw.completion_tokens_details?.reasoning_tokens || 0),
    total_tokens: Number(
      raw.total_tokens ||
        Number(raw.prompt_tokens || 0) + Number(raw.completion_tokens || 0),
    ),
  };
}

/** 统一的记账入口：调用方无需关心，异常由 recordUsage 内部吞掉 */
function logUsage(
  config: ProviderConfig,
  modelRef: string,
  options: ChatCompletionOptions,
  result: {
    success: boolean;
    usage?: LlmUsage;
    latencyMs?: number;
    errorType?: string;
  },
  stream: boolean,
): void {
  void recordUsage({
    config,
    modelAlias: modelRef,
    source: options.source || "other",
    status: result.success ? "success" : "failed",
    stream,
    usage: result.usage,
    latencyMs: result.latencyMs,
    errorType: result.errorType,
    userId: options.userId,
    teamId: options.teamId,
    agentId: options.agentId,
    runId: options.runId,
  });
}

/**
 * 给流式响应套一层记账：
 * 原样透传字节（不改协议），顺带扫描 SSE 里的 usage 与 model，
 * 流结束时落一条记账记录。
 */
function wrapStreamWithUsage(
  stream: ReadableStream<Uint8Array>,
  config: ProviderConfig,
  modelRef: string,
  options: ChatCompletionOptions,
  startedAt: number,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let buffer = "";
  let usage: LlmUsage | undefined;
  let sawError = false;

  const scan = (text: string) => {
    buffer += text;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const obj = JSON.parse(payload) as {
          error?: unknown;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
            completion_tokens_details?: { reasoning_tokens?: number };
          };
        };
        if (obj.error) sawError = true;
        const normalized = normalizeUsage(obj.usage);
        if (normalized) usage = normalized;
      } catch {
        // 非 JSON 行（心跳等）忽略
      }
    }
  };

  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        scan(decoder.decode(chunk, { stream: true }));
      },
      flush() {
        scan(decoder.decode());
        logUsage(
          config,
          modelRef,
          options,
          {
            success: !sawError,
            usage,
            latencyMs: Date.now() - startedAt,
            errorType: sawError ? "stream_error" : undefined,
          },
          true,
        );
      },
    }),
  );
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
  const modelRef = model;
  const startTime = Date.now();
  const resolved = await resolveModelConfig(model);
  if (resolved.error) {
    logUsage(emptyConfig(model), modelRef, options, {
      success: false,
      errorType: resolved.error.type,
    }, false);
    return { success: false, error: resolved.error };
  }
  const config = resolved.config!;

  // 直连分支：模型连接配置齐全时绕过网关
  if (shouldUseLocal(config)) {
    const r = await localChatCompletion(config, messages, options);
    logUsage(
      config,
      modelRef,
      options,
      {
        success: r.success,
        usage: r.data?.usage,
        latencyMs: r.data?.latency_ms,
        errorType: r.error?.type,
      },
      false,
    );
    return r;
  }

  const baseUrl = await getBaseUrl();
  const masterKey = getMasterKey();

  if (!baseUrl) {
    return { success: false, error: { code: 500, message: "网关地址未配置", type: "network" } };
  }
  if (!masterKey) {
    return { success: false, error: { code: 500, message: "网关 Master Key 未配置", type: "auth" } };
  }

  // 别名解析为网关注册的真实模型名（别名本身不能直接发给网关）
  model = config.modelName || model;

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
      logUsage(config, modelRef, options, {
        success: false,
        latencyMs: latency_ms,
        errorType: nonJsonErr.type,
      }, false);
      return { success: false, error: nonJsonErr };
    }
    const data = await res.json();

    if (!res.ok) {
      const err = normalizeError(res.status, data);
      logUsage(config, modelRef, options, {
        success: false,
        latencyMs: latency_ms,
        errorType: err.type,
      }, false);
      return { success: false, error: err };
    }

    const content = data.choices?.[0]?.message?.content || "";
    const usage = normalizeUsage(data.usage);
    logUsage(config, modelRef, options, {
      success: true,
      usage,
      latencyMs: latency_ms,
    }, false);
    return {
      success: true,
      data: {
        id: data.id,
        model: data.model || model,
        content,
        usage,
        latency_ms,
      },
    };
  } catch (e: any) {
    clearTimeout(timer);
    const latency_ms = Date.now() - startTime;
    if (e.name === "AbortError") {
      logUsage(config, modelRef, options, {
        success: false,
        latencyMs: latency_ms,
        errorType: "timeout",
      }, false);
      return {
        success: false,
        error: { code: 408, message: "请求超时", type: "timeout" },
      };
    }
    logUsage(config, modelRef, options, {
      success: false,
      latencyMs: latency_ms,
      errorType: "network",
    }, false);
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
  const modelRef = model;
  const startTime = Date.now();
  const resolved = await resolveModelConfig(model);
  if (resolved.error) {
    logUsage(emptyConfig(model), modelRef, options, {
      success: false,
      errorType: resolved.error.type,
    }, true);
    return { success: false, error: resolved.error };
  }
  const config = resolved.config!;

  // 直连分支：OpenAI 兼容 SSE 直接透传
  if (shouldUseLocal(config)) {
    const r = await localChatCompletionStream(config, messages, options);
    if (!r.success || !r.stream) {
      logUsage(config, modelRef, options, {
        success: false,
        latencyMs: Date.now() - startTime,
        errorType: r.error?.type,
      }, true);
      return { success: false, error: r.error };
    }
    return {
      success: true,
      stream: wrapStreamWithUsage(r.stream, config, modelRef, options, startTime),
    };
  }

  const baseUrl = await getBaseUrl();
  const masterKey = getMasterKey();

  if (!baseUrl) {
    return { success: false, error: { code: 500, message: "网关地址未配置", type: "network" } };
  }
  if (!masterKey) {
    return { success: false, error: { code: 500, message: "网关 Master Key 未配置", type: "auth" } };
  }

  // 别名解析为网关注册的真实模型名（别名本身不能直接发给网关）
  model = config.modelName || model;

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
        stream_options: { include_usage: true },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = normalizeError(res.status, data);
      logUsage(config, modelRef, options, {
        success: false,
        latencyMs: Date.now() - startTime,
        errorType: err.type,
      }, true);
      return { success: false, error: err };
    }

    if (!res.body) {
      logUsage(config, modelRef, options, {
        success: false,
        latencyMs: Date.now() - startTime,
        errorType: "empty_stream",
      }, true);
      return { success: false, error: { code: 500, message: "网关返回空流", type: "unknown" } };
    }

    return {
      success: true,
      stream: wrapStreamWithUsage(res.body, config, modelRef, options, startTime),
    };
  } catch (e: any) {
    clearTimeout(timer);
    if (e.name === "AbortError") {
      logUsage(config, modelRef, options, {
        success: false,
        latencyMs: Date.now() - startTime,
        errorType: "timeout",
      }, true);
      return {
        success: false,
        error: { code: 408, message: "请求超时", type: "timeout" },
      };
    }
    logUsage(config, modelRef, options, {
      success: false,
      latencyMs: Date.now() - startTime,
      errorType: "network",
    }, true);
    return {
      success: false,
      error: { code: 500, message: `网络错误：${e.message || String(e)}`, type: "network" },
    };
  }
}
