/**
 * gRPC 适配器（A 方案最小闭环）。
 *
 * 约定（一份 proto 服务所有模型）：
 * - 被调服务实现统一的 unary `runtime.v1.Runtime/Invoke`，入参/出参均用 `google.protobuf.Struct`；
 * - 服务/方法名可由版本级 `runtime_config.grpc_service` 覆盖，默认 `runtime.v1.Runtime/Invoke`；
 * - 鉴权沿用 `auth_ref` 的 env/secret 解析，结果只进 gRPC metadata；
 * - 健康检查走标准 `grpc.health.v1.Health/Check`。
 */
// 用非 node: 前缀写法：edge bundle 编译 instrumentation 依赖链时，
// webpack 的 fallback 才能把这些 node-only 模块指向空实现（edge 不会执行到 gRPC）。
import { existsSync } from 'fs';
import { resolve } from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { resolveAuthHeaders, sanitizeRawResponse } from './auth';
import {
  RuntimeCallError,
  type RuntimeCallInput,
  type RuntimeCallResult,
  type RuntimeDescriptor,
  type RuntimeHealthResult,
} from './types';

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_SERVICE = 'runtime.v1.Runtime/Invoke';
const HEALTH_SERVICE = 'grpc.health.v1.Health/Check';

type LoadedPackage = Record<string, unknown>;
const packageCache = new Map<string, LoadedPackage>();

/** proto 目录：支持环境变量覆盖；standalone 运行时由 postbuild 复制到 <cwd>/proto */
function protoSearchDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.GRPC_RUNTIME_PROTO_DIR) dirs.push(resolve(process.env.GRPC_RUNTIME_PROTO_DIR));
  dirs.push(resolve(process.cwd(), 'proto'));
  dirs.push(resolve(process.cwd(), 'src/lib/runtime/proto'));
  return dirs;
}

function loadPackage(fileName: string): LoadedPackage {
  const cached = packageCache.get(fileName);
  if (cached) return cached;
  const dir = protoSearchDirs().find((d) => existsSync(resolve(d, fileName)));
  if (!dir) {
    throw new RuntimeCallError(
      'INVALID_CONFIG',
      `未找到 gRPC proto 文件 ${fileName}（已搜索：${protoSearchDirs().join(' | ')}）`,
    );
  }
  const definition = protoLoader.loadSync(resolve(dir, fileName), {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const loaded = grpc.loadPackageDefinition(definition) as unknown as LoadedPackage;
  packageCache.set(fileName, loaded);
  return loaded;
}

function getServiceConstructor(pkg: LoadedPackage, servicePath: string): grpc.ServiceClientConstructor {
  let cursor: unknown = pkg;
  for (const part of servicePath.split('.')) {
    if (!cursor || typeof cursor !== 'object') {
      cursor = undefined;
      break;
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  if (typeof cursor !== 'function') {
    throw new RuntimeCallError('INVALID_CONFIG', `proto 中不存在 gRPC 服务：${servicePath}`);
  }
  return cursor as grpc.ServiceClientConstructor;
}

/** 解析 `package.Service/Method` 或 `package.Service.Method` */
function parseServicePath(raw: string | undefined): { servicePath: string; method: string } {
  const value = (raw || DEFAULT_SERVICE).trim();
  if (value.includes('/')) {
    const parts = value.split('/').filter(Boolean);
    if (parts.length === 2) return { servicePath: parts[0], method: parts[1] };
  } else if (value.includes('.')) {
    const dotParts = value.split('.');
    const method = dotParts.pop() as string;
    return { servicePath: dotParts.join('.'), method };
  }
  throw new RuntimeCallError(
    'INVALID_CONFIG',
    `grpc_service 格式应为 package.Service/Method，当前：${value}`,
  );
}

/** base_url → gRPC target；`grpcs://` / `https://` 判定 TLS */
function parseTarget(baseUrl: string | null): { address: string; tls: boolean } {
  if (!baseUrl || !baseUrl.trim()) {
    throw new RuntimeCallError('INVALID_CONFIG', 'gRPC runtime 缺少 base_url（形如 grpc://host:port 或 grpcs://host:port）');
  }
  const raw = baseUrl.trim();
  const tls = /^(grpcs|https):\/\//i.test(raw);
  const hostPort = raw
    .replace(/^(?:grpc|grpcs|http|https):\/\//i, '')
    .split('/')[0]
    .split('?')[0];
  if (!hostPort) {
    throw new RuntimeCallError('INVALID_CONFIG', `gRPC base_url 非法：${raw}`);
  }
  const address = /:\d+$/.test(hostPort) ? hostPort : `${hostPort}:${tls ? 443 : 80}`;
  return { address, tls };
}

async function buildMetadata(
  runtime: RuntimeDescriptor,
  extra?: Record<string, string>,
): Promise<{ metadata: grpc.Metadata; secrets: string[] }> {
  const auth = await resolveAuthHeaders(runtime.auth_type, runtime.auth_ref);
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(runtime.headers || {})) {
    merged[key.toLowerCase()] = String(value);
  }
  for (const [key, value] of Object.entries(auth.headers)) {
    merged[key.toLowerCase()] = value;
  }
  for (const [key, value] of Object.entries(extra || {})) {
    merged[key.toLowerCase()] = String(value);
  }
  const metadata = new grpc.Metadata();
  for (const [key, value] of Object.entries(merged)) metadata.set(key, value);
  return { metadata, secrets: auth.secrets };
}

function grpcStatusName(code: number): string {
  return (grpc.status as unknown as Record<number, string>)[code] ?? `STATUS_${code}`;
}

function mapGrpcError(
  e: unknown,
  meta: { timeoutMs: number; attempts: number; latencyMs: number },
): RuntimeCallError {
  if (e instanceof RuntimeCallError) return e;
  const err = e as { code?: number; details?: string; message?: string };
  const code = typeof err.code === 'number' ? err.code : grpc.status.UNKNOWN;
  const name = grpcStatusName(code);
  const detail = err.details || err.message || 'gRPC 调用失败';
  const opts = {
    httpStatus: code,
    latencyMs: meta.latencyMs,
    attempts: meta.attempts,
  };
  // 注意：gRPC 状态名（UNAVAILABLE 等）只进错误文本，不写 serverErrorCode，
  // 否则对外 error_code 会显示框架状态名而不是约定的 NETWORK_ERROR/TIMEOUT 等。
  switch (code) {
    case grpc.status.DEADLINE_EXCEEDED:
      return new RuntimeCallError('TIMEOUT', `gRPC 调用超时（${meta.timeoutMs}ms，${name}）：${detail}`, {
        ...opts,
        retriable: true,
      });
    case grpc.status.UNAVAILABLE:
      return new RuntimeCallError('NETWORK_ERROR', `gRPC 服务不可用（${name}）：${detail}`, {
        ...opts,
        retriable: true,
      });
    case grpc.status.UNAUTHENTICATED:
    case grpc.status.PERMISSION_DENIED:
      return new RuntimeCallError('AUTH_UNSUPPORTED', `gRPC 鉴权失败（${name}）：${detail}`, opts);
    case grpc.status.UNIMPLEMENTED:
      return new RuntimeCallError('NOT_IMPLEMENTED', `gRPC 方法未实现（${name}）：${detail}`, opts);
    default:
      return new RuntimeCallError('INVALID_RESPONSE', `gRPC 调用失败（${name}）：${detail}`, opts);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Struct 编码/解码。
 * protobufjs 的 `google.protobuf.Struct` 在内存里是 `{ fields: { key: { numberValue | stringValue | ... } } }`
 * （内置 struct.proto 的 Value 字段是驼峰命名，不受 keepCase 影响），不是普通对象；
 * 对外统一用普通对象，转换集中在这里（被调服务实现也可复用）。
 */
export function encodeStructFields(obj: Record<string, unknown> | undefined): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj ?? {})) fields[key] = encodeStructValue(value);
  return fields;
}

function encodeStructValue(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { nullValue: 0 };
  if (typeof value === 'number') return Number.isFinite(value) ? { numberValue: value } : { nullValue: 0 };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { listValue: { values: value.map(encodeStructValue) } };
  if (isRecord(value)) return { structValue: { fields: encodeStructFields(value) } };
  return { stringValue: String(value) };
}

export function decodeStruct(node: unknown): Record<string, unknown> {
  if (!isRecord(node)) return {};
  const fields = node.fields;
  if (!isRecord(fields)) {
    // 部分 stub/proto-loader 版本会把 Struct 直接展开成普通对象
    return node;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) out[key] = decodeStructValue(value);
  return out;
}

function decodeStructValue(node: unknown): unknown {
  if (!isRecord(node)) return null;
  const pick = (snake: string, camel: string) => (node[snake] !== undefined ? snake : node[camel] !== undefined ? camel : null);
  if (pick('null_value', 'nullValue')) return null;
  const numKey = pick('number_value', 'numberValue');
  if (numKey) return Number(node[numKey]);
  const boolKey = pick('bool_value', 'boolValue');
  if (boolKey) return Boolean(node[boolKey]);
  const strKey = pick('string_value', 'stringValue');
  if (strKey) return String(node[strKey]);
  const listKey = pick('list_value', 'listValue');
  if (listKey) {
    const inner = node[listKey];
    const values = isRecord(inner) && Array.isArray(inner.values) ? inner.values : [];
    return values.map(decodeStructValue);
  }
  const structKey = pick('struct_value', 'structValue');
  if (structKey) return decodeStruct(node[structKey]);
  return null;
}

function toNumeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function extractOutputs(raw: unknown, outputCodes: string[] | undefined): Record<string, number> {
  const source = isRecord(raw) ? raw : {};
  const outputs: Record<string, number> = {};
  if (outputCodes && outputCodes.length > 0) {
    for (const code of outputCodes) {
      const n = toNumeric(source[code]);
      if (n === null) {
        throw new RuntimeCallError('MISSING_OUTPUT', `gRPC 响应缺少输出变量：${code}`);
      }
      outputs[code] = n;
    }
    return outputs;
  }
  for (const [key, value] of Object.entries(source)) {
    const n = toNumeric(value);
    if (n !== null) outputs[key] = n;
  }
  return outputs;
}

function unaryCall(
  client: grpc.Client,
  method: string,
  request: unknown,
  metadata: grpc.Metadata,
  timeoutMs: number,
): Promise<unknown> {
  const bag = client as unknown as Record<string, unknown>;
  const fn = bag[method] ?? bag[method.charAt(0).toLowerCase() + method.slice(1)];
  if (typeof fn !== 'function') {
    return Promise.reject(new RuntimeCallError('INVALID_CONFIG', `proto 服务缺少方法：${method}`));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    (fn as (...args: unknown[]) => void).call(
      client,
      request,
      metadata,
      { deadline: Date.now() + timeoutMs },
      (err: unknown, value: unknown) => {
        if (err) rejectPromise(err);
        else resolvePromise(value);
      },
    );
  });
}

function readGrpcService(input: RuntimeCallInput): string | undefined {
  const cfg = input.runtimeConfig ?? {};
  const value = cfg.grpc_service ?? cfg.grpcService ?? cfg.service;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export async function callGrpcRuntime(input: RuntimeCallInput): Promise<RuntimeCallResult> {
  const started = Date.now();
  const runtime = input.runtime;
  const timeoutMs =
    Number(input.timeoutMs ?? runtime.default_timeout_ms ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const retries = Math.max(0, Number(input.retries ?? runtime.max_retries ?? 0));
  const { servicePath, method } = parseServicePath(readGrpcService(input));
  const target = parseTarget(runtime.base_url);
  const ctor = getServiceConstructor(loadPackage('runtime.proto'), servicePath);
  const credentials = target.tls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure();
  const { metadata, secrets } = await buildMetadata(runtime, input.headers);

  const body = input.body ?? {};
  const request = {
    model_code: String(body.model_code ?? ''),
    model_id: String(body.model_id ?? ''),
    version: Number(body.version ?? 0) || 0,
    inputs: { fields: encodeStructFields(isRecord(body.inputs) ? body.inputs : {}) },
    params: { fields: encodeStructFields(isRecord(body.params) ? body.params : {}) },
    output_codes: input.outputCodes ?? [],
  };

  let attempts = 0;
  let lastError: RuntimeCallError | null = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    attempts = attempt + 1;
    const client = new ctor(target.address, credentials);
    try {
      const response = (await unaryCall(client, method, request, metadata, timeoutMs)) as {
        outputs?: unknown;
        unit_warnings?: unknown;
        error_code?: unknown;
        error_message?: unknown;
      } | undefined;
      const latencyMs = Date.now() - started;
      const errorCode = String(response?.error_code ?? '').trim();
      const unitWarnings = Array.isArray(response?.unit_warnings)
        ? (response?.unit_warnings as unknown[]).map(String)
        : [];
      const decodedOutputs = decodeStruct(response?.outputs);
      const rawResponse = sanitizeRawResponse(
        {
          outputs: decodedOutputs,
          unit_warnings: unitWarnings,
          error_code: errorCode,
          error_message: String(response?.error_message ?? ''),
        },
        secrets,
      );
      if (errorCode) {
        throw new RuntimeCallError(
          'HTTP_ERROR',
          String(response?.error_message || `上游返回业务错误 ${errorCode}`),
          { httpStatus: grpc.status.OK, serverErrorCode: errorCode, latencyMs, attempts },
        );
      }
      const outputs = extractOutputs(decodedOutputs, input.outputCodes);
      return {
        outputs,
        rawResponse,
        httpStatus: grpc.status.OK,
        latencyMs,
        attempts,
        runtimeType: 'grpc',
        unitWarnings,
      };
    } catch (e) {
      const mapped = mapGrpcError(e, { timeoutMs, attempts, latencyMs: Date.now() - started });
      lastError = mapped;
      if (!mapped.retriable || attempt >= retries) throw mapped;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, input.retryDelayMs ?? 200));
    } finally {
      client.close();
    }
  }
  throw lastError ?? new RuntimeCallError('INVALID_RESPONSE', 'gRPC 调用失败');
}

/** 标准 grpc.health.v1 健康检查；未实现时返回 not_implemented，超时返回 unhealthy + TIMEOUT */
export async function checkGrpcHealth(
  runtime: RuntimeDescriptor,
  opts: { timeoutMs?: number } = {},
): Promise<RuntimeHealthResult> {
  const started = Date.now();
  const timeoutMs =
    Number(opts.timeoutMs ?? runtime.default_timeout_ms ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  try {
    const { servicePath, method } = parseServicePath(HEALTH_SERVICE);
    const target = parseTarget(runtime.base_url);
    const ctor = getServiceConstructor(loadPackage('health.proto'), servicePath);
    const credentials = target.tls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure();
    const { metadata } = await buildMetadata(runtime);
    const client = new ctor(target.address, credentials);
    try {
      const response = (await unaryCall(client, method, { service: '' }, metadata, timeoutMs)) as
        | { status?: unknown }
        | undefined;
      const latencyMs = Date.now() - started;
      const status = String(response?.status ?? 'UNKNOWN');
      if (status === 'SERVING') {
        return { ok: true, status: 'healthy', latency_ms: latencyMs, http_status: null, error_code: null, error: null };
      }
      return {
        ok: false,
        status: 'unhealthy',
        latency_ms: latencyMs,
        http_status: null,
        error_code: status === 'NOT_SERVING' ? 'NOT_SERVING' : status,
        error: `gRPC health status=${status}`,
      };
    } finally {
      client.close();
    }
  } catch (e) {
    const mapped = mapGrpcError(e, { timeoutMs, attempts: 1, latencyMs: Date.now() - started });
    return {
      ok: false,
      status: mapped.code === 'NOT_IMPLEMENTED' ? 'not_implemented' : 'unhealthy',
      latency_ms: Date.now() - started,
      http_status: mapped.httpStatus ?? null,
      error_code: mapped.code,
      error: mapped.message,
    };
  }
}
