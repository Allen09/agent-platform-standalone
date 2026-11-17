/**
 * runtime 统一调用契约。
 *
 * 约定：
 * - 版本 `execution_mode='runtime'` 时，通过 `mechanism_runtimes` 登记的配置发起真实调用；
 * - 密钥只来自 `auth_ref` 引用的服务端环境变量，绝不写入日志/响应/调用记录；
 * - 所有适配器返回统一结果，错误统一抛 `RuntimeCallError`，由上层转成可读错误并落 invocation。
 */

export type RuntimeType = 'rest' | 'grpc' | 'container';

/** 解析器真正支持的鉴权类型（与 resolveAuthHeaders 一一对应） */
export const SUPPORTED_AUTH_TYPES = ['none', 'bearer', 'basic', 'apikey'] as const;
export type SupportedAuthType = (typeof SUPPORTED_AUTH_TYPES)[number];

/** 「运行服务」页展示的鉴权选项；mtls 暂未实现，置灰并保留说明 */
export const AUTH_TYPE_OPTIONS: ReadonlyArray<{
  value: string;
  label: string;
  disabled?: boolean;
}> = [
  { value: 'none', label: '无' },
  { value: 'bearer', label: 'Bearer（Authorization: Bearer <secret>）' },
  { value: 'basic', label: 'Basic（Authorization: Basic <base64>）' },
  { value: 'apikey', label: 'API Key（X-API-Key: <secret>）' },
  { value: 'mtls', label: 'mTLS（暂不支持）', disabled: true },
];


export type RuntimeErrorCode =
  | 'NOT_IMPLEMENTED'
  | 'UNKNOWN_RUNTIME_TYPE'
  | 'INVALID_CONFIG'
  | 'RUNTIME_DISABLED'
  | 'AUTH_REF_UNRESOLVED'
  | 'AUTH_UNSUPPORTED'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'
  | 'MISSING_OUTPUT';

export interface RuntimeCallErrorOptions {
  httpStatus?: number;
  serverErrorCode?: string | null;
  latencyMs?: number;
  attempts?: number;
  retriable?: boolean;
  cause?: unknown;
}

export class RuntimeCallError extends Error {
  code: RuntimeErrorCode;
  httpStatus?: number;
  serverErrorCode?: string | null;
  latencyMs?: number;
  attempts?: number;
  retriable?: boolean;

  constructor(code: RuntimeErrorCode, message: string, opts: RuntimeCallErrorOptions = {}) {
    super(message);
    this.name = 'RuntimeCallError';
    this.code = code;
    this.httpStatus = opts.httpStatus;
    this.serverErrorCode = opts.serverErrorCode ?? null;
    this.latencyMs = opts.latencyMs;
    this.attempts = opts.attempts;
    this.retriable = opts.retriable ?? false;
  }

  /** 对外可读错误码：优先服务端业务错误码，其次框架错误码 */
  get displayCode(): string {
    return this.serverErrorCode || this.code;
  }
}

export interface RuntimeDescriptor {
  id: string;
  name: string;
  type: string;
  base_url: string | null;
  method: string;
  path_template: string | null;
  health_path: string | null;
  health_method: string;
  auth_type: string;
  auth_ref: string | null;
  default_timeout_ms: number;
  max_retries: number;
  headers: Record<string, string>;
  /** 三期：运行服务启停（缺省视为启用） */
  enabled?: boolean;
}

export interface RuntimeResponseMapping {
  /** 输出对象在响应 JSON 中的点路径，如 `data.outputs` */
  outputs_path?: string;
  /** 业务错误码字段的点路径，如 `error.code` / `code` */
  error_code_path?: string;
  /** 视为成功的业务码集合 */
  success_values?: Array<string | number>;
}

/** 变量映射：变量编码 → 请求体中的点路径，如 `{ temperature: 'inputs.temperature' }` */
export type RuntimeFieldMapping = Record<string, string>;

export interface RuntimeCallInput {
  runtime: RuntimeDescriptor;
  /** 已渲染的请求路径（可为空，使用 runtime.path_template） */
  path?: string | null;
  method?: string | null;
  headers?: Record<string, string>;
  /** 默认请求体：{ model_code, model_id, version, inputs, params } */
  body: Record<string, unknown>;
  timeoutMs?: number;
  /** 额外重试次数（0 表示只尝试一次） */
  retries?: number;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
  /** 期望输出变量编码；缺省时取响应中的全部数值字段 */
  outputCodes?: string[];
  responseMapping?: RuntimeResponseMapping;
  /** 版本级 runtime_config（gRPC 读取 grpc_service 等） */
  runtimeConfig?: Record<string, unknown>;
}

export interface RuntimeCallResult {
  outputs: Record<string, number>;
  /** 已脱敏、截断后的原始响应文本 */
  rawResponse: string;
  httpStatus: number;
  latencyMs: number;
  attempts: number;
  runtimeType: string;
  unitWarnings: string[];
}

export interface RuntimeHealthResult {
  ok: boolean;
  status: 'healthy' | 'unhealthy' | 'not_implemented' | 'unknown';
  latency_ms: number | null;
  http_status: number | null;
  error_code: string | null;
  error: string | null;
}

export interface RuntimeAdapter {
  type: string;
  implemented: boolean;
  call(input: RuntimeCallInput): Promise<RuntimeCallResult>;
}

export function joinUrl(base: string, path: string): string {
  if (!path) return base;
  if (/^https?:\/\//i.test(path)) return path;
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

export function renderPathTemplate(
  template: string | null | undefined,
  vars: Record<string, string | number | null | undefined>,
): string {
  if (!template) return '';
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, key: string) => {
    const value = vars[key];
    return value === undefined || value === null ? whole : String(value);
  });
}
