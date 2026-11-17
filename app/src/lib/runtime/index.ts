/**
 * runtime 适配器注册表。
 * 目前内置：rest、grpc（统一 Invoke + health.v1）；其它协议只需 registerRuntimeAdapter 注册即可。
 */
import { checkRestHealth, callRestRuntime } from './rest';
import { callGrpcRuntime, checkGrpcHealth } from './grpc';
import {
  RuntimeCallError,
  type RuntimeAdapter,
  type RuntimeCallInput,
  type RuntimeCallResult,
  type RuntimeDescriptor,
  type RuntimeHealthResult,
} from './types';

const adapters = new Map<string, RuntimeAdapter>();

export function registerRuntimeAdapter(adapter: RuntimeAdapter): void {
  adapters.set(adapter.type.toLowerCase(), adapter);
}

const restAdapter: RuntimeAdapter = {
  type: 'rest',
  implemented: true,
  call: callRestRuntime,
};

const grpcAdapter: RuntimeAdapter = {
  type: 'grpc',
  implemented: true,
  call: callGrpcRuntime,
};

registerRuntimeAdapter(restAdapter);
registerRuntimeAdapter(grpcAdapter);

export function getRuntimeAdapter(type: string | null | undefined): RuntimeAdapter {
  const key = String(type || 'rest').toLowerCase();
  const adapter = adapters.get(key);
  if (!adapter) {
    throw new RuntimeCallError('UNKNOWN_RUNTIME_TYPE', `未注册的 runtime 类型：${key}`);
  }
  return adapter;
}

export function listRuntimeAdapterTypes(): Array<{ type: string; implemented: boolean }> {
  return Array.from(adapters.values()).map((a) => ({ type: a.type, implemented: a.implemented }));
}

export async function callRuntime(input: RuntimeCallInput): Promise<RuntimeCallResult> {
  return getRuntimeAdapter(input.runtime.type).call(input);
}

export async function checkRuntimeHealth(
  runtime: RuntimeDescriptor,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<RuntimeHealthResult> {
  const adapter = getRuntimeAdapter(runtime.type);
  if (!adapter.implemented) {
    return {
      ok: false,
      status: 'not_implemented',
      latency_ms: null,
      http_status: null,
      error_code: 'NOT_IMPLEMENTED',
      error: `${adapter.type} runtime 暂未实现`,
    };
  }
  if (adapter.type === 'grpc') {
    return checkGrpcHealth(runtime, opts);
  }
  if (adapter.type !== 'rest') {
    return {
      ok: false,
      status: 'unknown',
      latency_ms: null,
      http_status: null,
      error_code: 'NOT_IMPLEMENTED',
      error: `${adapter.type} runtime 健康检查暂未实现`,
    };
  }
  const result = await checkRestHealth(runtime, opts);
  return {
    ok: result.ok,
    status: result.ok ? 'healthy' : 'unhealthy',
    latency_ms: result.latency_ms,
    http_status: result.http_status,
    error_code: result.error_code,
    error: result.error,
  };
}

export { RuntimeCallError } from './types';
export { joinUrl, renderPathTemplate } from './types';
export type {
  RuntimeDescriptor,
  RuntimeCallInput,
  RuntimeCallResult,
  RuntimeErrorCode,
  RuntimeHealthResult,
  RuntimeResponseMapping,
  RuntimeFieldMapping,
} from './types';
