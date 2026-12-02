import { KernelError, type KernelErrorCode } from '../../errors';
import { isSecretRefError, resolveSecretRef } from '../../security';

/**
 * 外部确定性系统适配器「契约」。
 *
 * 这一层只回答三个问题：
 *   1. 怎么连（连接参数 + 凭据引用）；
 *   2. 怎么读 / 写 / 探活；
 *   3. 失败属于哪一类（上层据此决定重试、降级、告警、人工介入）。
 *
 * 契约里不出现任何行业词、厂商词、业务字段名：
 * 具体系统由连接登记（`kernel_external_connections`）+ manifest 的请求声明描述，
 * 内核只认本文件的类型与错误分类。
 */

export type ExternalProtocol = 'http' | 'modbus-tcp' | 'postgres';

export type ExternalOperation = 'read' | 'write' | 'health';

/**
 * 失败分类（对外稳定）。
 *   - unreachable：连接不通（DNS/端口拒绝/网络不可达）；
 *   - timeout：连接或响应超时；
 *   - protocol：协议层错误（帧结构非法、事务号不匹配、功能码回显不一致）；
 *   - rejected：对端明确拒绝（HTTP 4xx/5xx、协议异常码）；
 *   - schema：返回结构与声明不符（非 JSON、字段缺失、类型不符）；
 *   - config：连接登记或凭据引用本身不合法。
 */
export type ExternalFailureKind = 'unreachable' | 'timeout' | 'protocol' | 'rejected' | 'schema' | 'config';

export const EXTERNAL_ERROR_CODE: Record<ExternalFailureKind, KernelErrorCode> = {
  unreachable: 'ADAPTER_UNREACHABLE',
  timeout: 'ADAPTER_TIMEOUT',
  protocol: 'ADAPTER_PROTOCOL_ERROR',
  rejected: 'ADAPTER_REJECTED',
  schema: 'ADAPTER_SCHEMA_MISMATCH',
  config: 'ADAPTER_CONFIG_INVALID',
};

/** 适配器失败都带 failure 分类；上层不需要解析 message 就能区分五类故障 */
export class ExternalAdapterError extends KernelError {
  readonly failure: ExternalFailureKind;

  constructor(failure: ExternalFailureKind, message: string, details?: Record<string, unknown>) {
    super(EXTERNAL_ERROR_CODE[failure], message, {
      details: { ...(details ?? {}), failure_kind: failure },
    });
    this.name = 'ExternalAdapterError';
    this.failure = failure;
  }
}

export function isExternalAdapterError(err: unknown): err is ExternalAdapterError {
  return err instanceof ExternalAdapterError;
}

/** 连接登记（来自库表；credential_ref 只是引用，secret 在运行期解析，绝不落库） */
export interface ExternalConnectionRecord {
  id: string;
  tenantId: string;
  key: string;
  protocol: ExternalProtocol;
  config: Record<string, unknown>;
  credentialRef: string | null;
  description: string | null;
  enabled: boolean;
}

export interface ExternalCallOptions {
  /** 单次调用超时（毫秒）；由工具出口传入，适配器不得自行放大 */
  timeoutMs: number;
  operation: ExternalOperation;
}

export interface ExternalCallResult {
  status: 'ok';
  protocol: ExternalProtocol;
  operation: ExternalOperation;
  elapsedMs: number;
  /** 归一化后的结果（HTTP: body/status_code；Modbus: registers/written/verified） */
  data: Record<string, unknown>;
}

export interface ExternalHealthResult {
  ok: boolean;
  protocol: ExternalProtocol;
  latencyMs: number;
  detail: string;
}

/**
 * 适配器统一契约。实现只做「一次外部调用」，不做治理动作：
 * 鉴权、入参/出参结构、策略闸门、预演、幂等、限幅、限速、重试、熔断、回读、截断、审计
 * 全部由统一工具出口（`kernel/tools`）强制，适配器无法绕过。
 */
export interface ExternalAdapter {
  readonly protocol: ExternalProtocol;
  execute(
    operation: ExternalOperation,
    payload: ExternalRequestPayload,
    opts: ExternalCallOptions,
  ): Promise<ExternalCallResult>;
  healthCheck(timeoutMs: number): Promise<ExternalHealthResult>;
  close(): Promise<void>;
}

export type ExternalFieldType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';

/** HTTP 返回结构期望：状态码白名单 + 是否 JSON + 关键字段路径/类型 */
export interface ExternalExpectation {
  status?: number[];
  json?: boolean;
  fields?: Record<string, ExternalFieldType>;
}

/**
 * 一次读 / 写请求的声明（manifest 里出现，值支持 `:arg` 从工具入参取）。
 * HTTP 与 Modbus 共用同一个结构，按协议只读取各自字段。
 */
export interface ExternalRequestPayload {
  /** HTTP */
  method?: string;
  path?: string;
  query?: Record<string, string>;
  body?: unknown;
  /** Modbus TCP */
  function?: number;
  address?: number;
  count?: number;
  values?: unknown[];
  /** 写后是否立即回读校验（Modbus 默认 true，HTTP 由工具出口的 readback 声明控制） */
  verify?: boolean;
  /** 回读比对：键 = 回读结果字段路径，值 = 入参字段名（由工具出口的回读处理器使用） */
  match?: Record<string, string>;
  /** HTTP 返回结构期望 */
  expect?: ExternalExpectation;
  /** Postgres：只读 SQL（read 操作）与参数；不做业务字段映射 */
  sql?: string;
  params?: unknown[];
  max_rows?: number;
}

export interface ExternalConnectionSpec {
  tenantId: string;
}

/**
 * 凭据引用统一交给内核 `resolveSecretRef()`：支持 `env:NAME` 与 `secret:KEY[@N]`。
 * 返回明文仅用于本次调用，禁止写入日志/存储。
 */
export async function resolveCredentialRef(
  ref: string | null | undefined,
  ctx: { tenantId?: string; purpose?: string } = {},
): Promise<string | null> {
  if (ref === null || ref === undefined || ref === '') return null;
  try {
    return await resolveSecretRef(ref, {
      tenantId: ctx.tenantId,
      purpose: ctx.purpose ?? 'external.connection',
    });
  } catch (err) {
    if (isSecretRefError(err)) {
      throw new ExternalAdapterError('config', err.message, {
        credential_ref: String(ref).trim().slice(0, 40),
        ...(err.details ?? {}),
      });
    }
    throw err;
  }
}

const SECRET_KEY_RE = /(secret|password|passwd|token|api[-_]?key|authorization|credential)/i;

/**
 * 连接参数里不允许出现明文凭据。
 * 键名命中敏感词且值不是 `env:` 引用 → 拒绝加载（错误信息不回显值）。
 */
export function assertNoPlaintextSecrets(config: Record<string, unknown>, path = 'config'): void {
  for (const [key, value] of Object.entries(config)) {
    const where = `${path}.${key}`;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      assertNoPlaintextSecrets(value as Record<string, unknown>, where);
      continue;
    }
    if (!SECRET_KEY_RE.test(key)) continue;
    if (
      typeof value !== 'string'
      || value.startsWith('env:')
      || value.startsWith('envvar:')
      || value.startsWith('secret:')
    ) continue;
    throw new ExternalAdapterError(
      'config',
      `连接参数 ${where} 疑似明文凭据；连接参数只允许放非敏感配置，凭据请用 credential_ref=env:NAME 或 secret:KEY`,
      { field: where },
    );
  }
}

export function isExternalProtocol(value: unknown): value is ExternalProtocol {
  return value === 'http' || value === 'modbus-tcp' || value === 'postgres';
}
