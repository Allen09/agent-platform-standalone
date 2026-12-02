import { queryDb } from '@/lib/db';
import {
  ExternalAdapterError,
  assertNoPlaintextSecrets,
  isExternalProtocol,
  resolveCredentialRef,
  type ExternalAdapter,
  type ExternalConnectionRecord,
  type ExternalHealthResult,
  type ExternalOperation,
  type ExternalRequestPayload,
} from './contract';
import { HttpExternalAdapter } from './http';
import { ModbusTcpAdapter } from './modbus';
import { PostgresExternalAdapter } from './postgres';

/**
 * 连接登记与装配。
 *
 * 租户隔离：所有查询都带 `tenant_id`，不同租户即使使用同名 key 也互不可见；
 * 越权引用表现为「连接不存在」，不回显其它租户是否存在该 key。
 * 凭据：库里只有 `credential_ref=env:NAME`，明文只在本次调用内从环境变量读取。
 */

interface ConnectionRow {
  id: string;
  tenant_id: string;
  key: string;
  protocol: string;
  config: Record<string, unknown> | null;
  credential_ref: string | null;
  description: string | null;
  enabled: boolean;
}

export async function loadExternalConnection(
  tenantId: string,
  key: string,
): Promise<ExternalConnectionRecord> {
  const { rows } = await queryDb<ConnectionRow>(
    `SELECT id, tenant_id, key, protocol, config, credential_ref, description, enabled
       FROM kernel_external_connections
      WHERE tenant_id = $1 AND key = $2`,
    [tenantId, key],
  );
  const row = rows[0];
  if (!row) {
    throw new ExternalAdapterError('config', `外部连接不存在：${key}`, { connection: key });
  }
  if (!row.enabled) {
    throw new ExternalAdapterError('config', `外部连接已停用：${key}`, { connection: key });
  }
  if (!isExternalProtocol(row.protocol)) {
    throw new ExternalAdapterError('config', `外部连接协议不受支持：${row.protocol}`, {
      connection: key,
      protocol: row.protocol,
    });
  }
  const config = (row.config ?? {}) as Record<string, unknown>;
  assertNoPlaintextSecrets(config);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    key: row.key,
    protocol: row.protocol,
    config,
    credentialRef: row.credential_ref,
    description: row.description,
    enabled: row.enabled,
  };
}

export async function createExternalAdapter(conn: ExternalConnectionRecord): Promise<ExternalAdapter> {
  const secret = await resolveCredentialRef(conn.credentialRef, { tenantId: conn.tenantId });
  switch (conn.protocol) {
    case 'http':
      return new HttpExternalAdapter(conn, secret);
    case 'modbus-tcp':
      return new ModbusTcpAdapter(conn);
    case 'postgres':
      return new PostgresExternalAdapter(conn, secret);
    default:
      throw new ExternalAdapterError('config', `外部连接协议不受支持：${String(conn.protocol)}`, {
        connection: conn.key,
      });
  }
}

/** 一次外部调用：加载连接 → 装配适配器 → 执行 → 关闭。异常原样向上抛（带分类） */
export async function executeExternalOperation(input: {
  tenantId: string;
  connectionRef: string;
  operation: ExternalOperation;
  payload: ExternalRequestPayload;
  timeoutMs: number;
}): Promise<Record<string, unknown>> {
  const conn = await loadExternalConnection(input.tenantId, input.connectionRef);
  const adapter = await createExternalAdapter(conn);
  try {
    const result = await adapter.execute(input.operation, input.payload, {
      timeoutMs: input.timeoutMs,
      operation: input.operation,
    });
    return result.data;
  } finally {
    await adapter.close().catch(() => {});
  }
}

export async function checkExternalConnection(
  tenantId: string,
  key: string,
  timeoutMs = 5_000,
): Promise<ExternalHealthResult> {
  const conn = await loadExternalConnection(tenantId, key);
  const adapter = await createExternalAdapter(conn);
  try {
    return await adapter.healthCheck(timeoutMs);
  } finally {
    await adapter.close().catch(() => {});
  }
}
