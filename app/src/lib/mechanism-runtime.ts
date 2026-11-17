/**
 * 外部 runtime 执行编排（DB 读取 + 统一契约 + 观测数据）。
 * 与 mechanism.ts 解耦，避免循环依赖：本文件抛 RuntimeCallError / MechanismError，由上层转换。
 */
import { queryDb } from '@/lib/db';
import { MechanismError } from '@/lib/mechanism-errors';
import {
  callRuntime,
  checkRuntimeHealth,
  getRuntimeAdapter,
  RuntimeCallError,
  renderPathTemplate,
  type RuntimeDescriptor,
  type RuntimeFieldMapping,
  type RuntimeHealthResult,
  type RuntimeResponseMapping,
} from '@/lib/runtime';

export interface RuntimeVariableLike {
  code: string;
  direction: string;
  unit?: string | null;
  dimension?: string | null;
}

export interface RuntimeVersionLike {
  id: string;
  model_id: string;
  version: number;
  runtime_id?: string | null;
  runtime_config: Record<string, unknown>;
}

export interface RuntimeInvocationMeta {
  runtimeType: string;
  httpStatus: number | null;
  errorCode: string | null;
  rawResponse: string | null;
  attempts: number;
  latencyMs: number;
}

export interface RuntimeExecuteResult {
  outputs: Record<string, number>;
  output_meta: Record<string, { unit: string | null; dimension: string | null }>;
  intermediate: Record<string, number>;
  unit_warnings: string[];
}

export function rowToRuntimeDescriptor(row: Record<string, unknown>): RuntimeDescriptor {
  const headers = row.headers && typeof row.headers === 'object' && !Array.isArray(row.headers)
    ? Object.fromEntries(
        Object.entries(row.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
      )
    : {};
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    type: String(row.type ?? 'rest'),
    base_url: (row.base_url as string | null) ?? null,
    method: String(row.method ?? 'POST'),
    path_template: (row.path_template as string | null) ?? null,
    health_path: (row.health_path as string | null) ?? null,
    health_method: String(row.health_method ?? 'GET'),
    auth_type: String(row.auth_type ?? 'none'),
    auth_ref: (row.auth_ref as string | null) ?? null,
    default_timeout_ms: Number(row.default_timeout_ms ?? 30000),
    max_retries: Number(row.max_retries ?? 1),
    headers,
    enabled: row.enabled === undefined ? true : Boolean(row.enabled),
  };
}

export async function getRuntimeDescriptor(id: string): Promise<RuntimeDescriptor> {
  const { rows } = await queryDb('SELECT * FROM mechanism_runtimes WHERE id = $1', [id]);
  if (!rows[0]) throw new MechanismError('运行服务不存在', 404);
  return rowToRuntimeDescriptor(rows[0] as Record<string, unknown>);
}

function setByPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.').filter(Boolean);
  if (parts.length === 0) return;
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    const next = cursor[key];
    if (next && typeof next === 'object' && !Array.isArray(next)) {
      cursor = next as Record<string, unknown>;
    } else {
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
    }
  }
  cursor[parts[parts.length - 1]] = value;
}

function buildRequestBody(
  modelCode: string,
  modelId: string,
  version: number,
  inputs: Record<string, unknown>,
  params: Record<string, unknown>,
  mapping: RuntimeFieldMapping | undefined,
): Record<string, unknown> {
  if (!mapping || Object.keys(mapping).length === 0) {
    return { model_code: modelCode, model_id: modelId, version, inputs, params };
  }
  const body: Record<string, unknown> = { model_code: modelCode, model_id: modelId, version };
  for (const [code, path] of Object.entries(mapping)) {
    const value = inputs[code] !== undefined ? inputs[code] : params[code];
    if (value === undefined) continue;
    setByPath(body, path, value);
  }
  return body;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

/**
 * 调用版本绑定的外部 runtime，返回统一执行结果；失败抛 RuntimeCallError（含可观测元信息）。
 */
export async function executeRuntimeVersion(params: {
  modelCode: string;
  version: RuntimeVersionLike;
  variables: RuntimeVariableLike[];
  inputs: Record<string, unknown>;
  params: Record<string, unknown>;
}): Promise<{ result: RuntimeExecuteResult; meta: RuntimeInvocationMeta }> {
  if (!params.version.runtime_id) {
    throw new RuntimeCallError('INVALID_CONFIG', '该版本执行方式为 runtime，但未绑定运行服务');
  }
  const runtime = await getRuntimeDescriptor(params.version.runtime_id);
  if (runtime.enabled === false) {
    throw new RuntimeCallError('RUNTIME_DISABLED', `运行服务「${runtime.name || runtime.id}」已停用`);
  }
  const adapter = getRuntimeAdapter(runtime.type);
  if (!adapter.implemented) {
    throw new RuntimeCallError(
      'NOT_IMPLEMENTED',
      `runtime「${runtime.name || runtime.id}」类型 ${runtime.type} 暂未实现，请切回内置公式引擎或登记 REST runtime`,
      { serverErrorCode: 'NOT_IMPLEMENTED' },
    );
  }

  const cfg = params.version.runtime_config ?? {};
  const outputCodes = params.variables.filter((v) => v.direction === 'output').map((v) => v.code);
  const mapping = (cfg.request_mapping && typeof cfg.request_mapping === 'object'
    ? cfg.request_mapping
    : undefined) as RuntimeFieldMapping | undefined;
  const responseMapping = (cfg.response_mapping && typeof cfg.response_mapping === 'object'
    ? cfg.response_mapping
    : undefined) as RuntimeResponseMapping | undefined;
  const effectiveResponseMapping: RuntimeResponseMapping | undefined = responseMapping
    ? { ...responseMapping, outputs_path: responseMapping.outputs_path ?? (cfg.outputs_path as string | undefined) }
    : typeof cfg.outputs_path === 'string'
      ? { outputs_path: cfg.outputs_path }
      : undefined;

  const template = (cfg.path_template as string | undefined) || (cfg.path as string | undefined) || runtime.path_template;
  const path = renderPathTemplate(template, {
    model_code: params.modelCode,
    model_id: params.version.model_id,
    version: params.version.version,
  });

  const body = buildRequestBody(
    params.modelCode,
    params.version.model_id,
    params.version.version,
    params.inputs,
    params.params,
    mapping,
  );

  const callResult = await callRuntime({
    runtime,
    path,
    method: (cfg.method as string | undefined) ?? undefined,
    headers: (cfg.headers && typeof cfg.headers === 'object'
      ? Object.fromEntries(Object.entries(cfg.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
      : undefined),
    body,
    timeoutMs: cfg.timeout_ms === undefined ? undefined : Number(cfg.timeout_ms),
    retries: cfg.retries === undefined ? undefined : Number(cfg.retries),
    outputCodes: readStringArray(cfg.output_codes).length > 0 ? readStringArray(cfg.output_codes) : outputCodes,
    responseMapping: effectiveResponseMapping,
    // gRPC 适配器从这里读取 grpc_service 等服务/方法覆盖配置
    runtimeConfig: cfg,
  });

  const outputMeta: Record<string, { unit: string | null; dimension: string | null }> = {};
  for (const v of params.variables) {
    if (v.direction !== 'output') continue;
    outputMeta[v.code] = { unit: v.unit ?? null, dimension: v.dimension ?? null };
  }

  const intermediate: Record<string, number> = {};
  for (const [key, value] of Object.entries({ ...params.inputs, ...params.params })) {
    const n = Number(value);
    if (Number.isFinite(n)) intermediate[key] = n;
  }

  return {
    result: {
      outputs: callResult.outputs,
      output_meta: outputMeta,
      intermediate,
      unit_warnings: callResult.unitWarnings,
    },
    meta: {
      runtimeType: callResult.runtimeType,
      httpStatus: callResult.httpStatus,
      errorCode: null,
      rawResponse: callResult.rawResponse,
      attempts: callResult.attempts,
      latencyMs: callResult.latencyMs,
    },
  };
}

export function runtimeErrorMeta(e: unknown, fallbackLatencyMs: number): RuntimeInvocationMeta {
  if (e instanceof RuntimeCallError) {
    return {
      runtimeType: 'runtime',
      httpStatus: e.httpStatus ?? null,
      errorCode: e.displayCode,
      rawResponse: null,
      attempts: e.attempts ?? 1,
      latencyMs: e.latencyMs ?? fallbackLatencyMs,
    };
  }
  return {
    runtimeType: 'runtime',
    httpStatus: null,
    errorCode: 'EXECUTION',
    rawResponse: null,
    attempts: 1,
    latencyMs: fallbackLatencyMs,
  };
}

export function toReadableRuntimeError(e: unknown): MechanismError {
  if (e instanceof RuntimeCallError) {
    const status =
      e.code === 'NOT_IMPLEMENTED'
        ? 501
        : e.code === 'TIMEOUT'
          ? 504
          : e.code === 'AUTH_REF_UNRESOLVED' || e.code === 'INVALID_CONFIG'
            ? 500
            : e.code === 'HTTP_ERROR'
              ? 502
              : 502;
    return new MechanismError(e.message || '外部 runtime 调用失败', status);
  }
  return new MechanismError(e instanceof Error ? e.message : String(e), 500);
}

export async function checkRuntime(id: string): Promise<{
  runtime: RuntimeDescriptor;
  health: RuntimeHealthResult;
}> {
  const runtime = await getRuntimeDescriptor(id);
  const health: RuntimeHealthResult = await checkRuntimeHealth(runtime);
  const status = health.ok ? 'healthy' : health.status === 'not_implemented' ? 'not_implemented' : 'unhealthy';
  await queryDb(
    `UPDATE mechanism_runtimes
       SET status = $1, last_checked_at = now(), updated_at = now()
     WHERE id = $2`,
    [status, id],
  );
  return { runtime, health };
}

/** 测试连接：按登记配置发起一次真实调用，返回脱敏后的结果，不写 invocation */
export async function testRuntimeConnection(
  id: string,
  payload: {
    inputs?: Record<string, unknown>;
    params?: Record<string, unknown>;
    output_codes?: string[];
  } = {},
): Promise<{
  ok: boolean;
  runtime_id: string;
  runtime_type: string;
  outputs: Record<string, number>;
  raw_response: string | null;
  http_status: number | null;
  latency_ms: number;
  attempts: number;
  error_code: string | null;
  error: string | null;
}> {
  const runtime = await getRuntimeDescriptor(id);
  const adapter = getRuntimeAdapter(runtime.type);
  const started = Date.now();
  if (!adapter.implemented) {
    await queryDb(
      `UPDATE mechanism_runtimes SET status = 'not_implemented', last_checked_at = now(), last_error = $1, updated_at = now()
       WHERE id = $2`,
      ['NOT_IMPLEMENTED', id],
    );
    return {
      ok: false,
      runtime_id: id,
      runtime_type: runtime.type,
      outputs: {},
      raw_response: null,
      http_status: null,
      latency_ms: Date.now() - started,
      attempts: 0,
      error_code: 'NOT_IMPLEMENTED',
      error: `${runtime.type} runtime 暂未实现`,
    };
  }
  try {
    const result = await callRuntime({
      runtime,
      body: {
        model_code: '__runtime_test__',
        model_id: '__runtime_test__',
        version: 0,
        inputs: payload.inputs ?? {},
        params: payload.params ?? {},
      },
      outputCodes: payload.output_codes,
    });
    await queryDb(
      `UPDATE mechanism_runtimes SET status = 'healthy', last_checked_at = now(), last_error = NULL, updated_at = now()
       WHERE id = $1`,
      [id],
    );
    return {
      ok: true,
      runtime_id: id,
      runtime_type: result.runtimeType,
      outputs: result.outputs,
      raw_response: result.rawResponse,
      http_status: result.httpStatus,
      latency_ms: result.latencyMs,
      attempts: result.attempts,
      error_code: null,
      error: null,
    };
  } catch (e) {
    const meta = runtimeErrorMeta(e, Date.now() - started);
    const message = e instanceof Error ? e.message : String(e);
    await queryDb(
      `UPDATE mechanism_runtimes SET status = 'unhealthy', last_checked_at = now(), last_error = $1, updated_at = now()
       WHERE id = $2`,
      [message.slice(0, 500), id],
    );
    return {
      ok: false,
      runtime_id: id,
      runtime_type: runtime.type,
      outputs: {},
      raw_response: null,
      http_status: meta.httpStatus,
      latency_ms: meta.latencyMs,
      attempts: meta.attempts,
      error_code: meta.errorCode,
      error: message,
    };
  }
}
