/**
 * P2.2 通用外部连接：连接登记 CRUD + 连通性测试 + 熔断 + 死信。
 *
 * 复用已有 033/040 的 `kernel_external_connections` 与 `adapters/external`：
 *   - http / modbus-tcp / postgres 三种协议统一由 registry 装配；
 *   - 凭据只存引用（env:/secret:/vault:/kms:），运行期由 SecretBroker 解析；
 *   - 失败累计达到阈值打开熔断，并写 `kernel_external_dead_letters`；
 *   - 不做任何具体业务字段映射。
 */
import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { newId } from '../util';
import {
  ExternalAdapterError,
  assertNoPlaintextSecrets,
  isExternalProtocol,
  type ExternalOperation,
  type ExternalProtocol,
} from '../adapters/external/contract';
import {
  checkExternalConnection,
  executeExternalOperation,
} from '../adapters/external/registry';

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const CREDENTIAL_REF_RE = /^(env|secret|vault|kms):[A-Za-z0-9][A-Za-z0-9_.@/-]{0,127}$/;
const SENSITIVE_KEY_RE = /(secret|password|passwd|token|api[-_]?key|authorization|credential|cookie)/i;
const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_DEAD_LETTER_PAYLOAD = 8 * 1024;

export const EXTERNAL_PROTOCOLS: readonly ExternalProtocol[] = ['http', 'modbus-tcp', 'postgres'];

export type CredentialStatus = 'none' | 'env' | 'secret' | 'vault' | 'kms' | 'invalid';

export interface ExternalConnectionView {
  id: string;
  tenant_id: string;
  key: string;
  protocol: ExternalProtocol;
  config: Record<string, unknown>;
  credential_ref: string | null;
  credential_status: CredentialStatus;
  description: string | null;
  enabled: boolean;
  last_test_at: string | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  last_test_latency_ms: number | null;
  failure_count: number;
  last_failure_at: string | null;
  circuit_open_until: string | null;
  circuit_open: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface ConnectionRow {
  id: string;
  tenant_id: string;
  key: string;
  protocol: string;
  config: Record<string, unknown> | null;
  credential_ref: string | null;
  description: string | null;
  enabled: boolean;
  last_test_at: Date | string | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  last_test_latency_ms: number | null;
  failure_count: number | null;
  last_failure_at: Date | string | null;
  circuit_open_until: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function credentialStatus(ref: string | null | undefined): CredentialStatus {
  if (!ref) return 'none';
  const prefix = ref.split(':', 1)[0];
  if (CREDENTIAL_REF_RE.test(ref) && (prefix === 'env' || prefix === 'secret' || prefix === 'vault' || prefix === 'kms')) {
    return prefix;
  }
  return 'invalid';
}

function circuitOpen(row: { circuit_open_until: Date | string | null }): boolean {
  const until = row.circuit_open_until;
  if (!until) return false;
  return new Date(until).getTime() > Date.now();
}

function toView(row: ConnectionRow): ExternalConnectionView {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    key: row.key,
    protocol: row.protocol as ExternalProtocol,
    config: row.config ?? {},
    credential_ref: row.credential_ref,
    credential_status: credentialStatus(row.credential_ref),
    description: row.description,
    enabled: row.enabled,
    last_test_at: iso(row.last_test_at),
    last_test_ok: row.last_test_ok,
    last_test_error: row.last_test_error,
    last_test_latency_ms: row.last_test_latency_ms === null ? null : Number(row.last_test_latency_ms),
    failure_count: Number(row.failure_count ?? 0),
    last_failure_at: iso(row.last_failure_at),
    circuit_open_until: iso(row.circuit_open_until),
    circuit_open: circuitOpen(row),
    created_by: row.created_by,
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
  };
}

function threshold(): number {
  const raw = Number(process.env.EXTERNAL_CIRCUIT_FAILURE_THRESHOLD ?? '3');
  return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 3;
}

function cooldownMs(): number {
  const raw = Number(process.env.EXTERNAL_CIRCUIT_COOLDOWN_MS ?? '60000');
  return Number.isFinite(raw) && raw >= 1000 ? Math.trunc(raw) : 60_000;
}

function timeoutMs(value: unknown): number {
  const raw = Number(value ?? 5000);
  return Number.isFinite(raw) ? Math.min(60_000, Math.max(500, Math.trunc(raw))) : 5000;
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

export interface ExternalConnectionInput {
  key?: string;
  protocol?: string;
  config?: unknown;
  credential_ref?: string | null;
  description?: string | null;
  enabled?: boolean;
}

function normalizeKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!KEY_RE.test(key)) {
    throw new KernelError(
      'TOOL_INPUT_INVALID',
      'key 只能包含字母、数字、下划线、点、短横线，且必须以字母或数字开头（最长 64）',
    );
  }
  return key;
}

function normalizeProtocol(value: unknown): ExternalProtocol {
  if (!isExternalProtocol(value)) {
    throw new KernelError('TOOL_INPUT_INVALID', `不支持的协议：${String(value)}（可用 http / modbus-tcp / postgres）`);
  }
  return value;
}

/** 凭据只接受引用，拒绝任何看起来像明文的值 */
export function normalizeCredentialRef(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const ref = String(value).trim();
  if (!CREDENTIAL_REF_RE.test(ref)) {
    throw new KernelError(
      'TOOL_INPUT_INVALID',
      'credential_ref 必须使用引用形式：env:NAME / secret:KEY / vault:... / kms:...，禁止提交明文凭据',
    );
  }
  return ref;
}

function normalizeConfig(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new KernelError('TOOL_INPUT_INVALID', 'config 必须是对象');
  }
  const config = value as Record<string, unknown>;
  if (JSON.stringify(config).length > MAX_CONFIG_BYTES) {
    throw new KernelError('TOOL_INPUT_INVALID', `config 过大（上限 ${MAX_CONFIG_BYTES} 字节）`);
  }
  try {
    assertNoPlaintextSecrets(config);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'config 含明文凭据';
    throw new KernelError('TOOL_INPUT_INVALID', message);
  }
  return config;
}

function validateProtocolConfig(protocol: ExternalProtocol, config: Record<string, unknown>): void {
  if (protocol === 'http') {
    const base = config.base_url;
    if (typeof base !== 'string' || !/^https?:\/\//i.test(base.trim())) {
      throw new KernelError('TOOL_INPUT_INVALID', 'HTTP 连接需要在 config.base_url 提供 http(s) 地址');
    }
  }
  if (protocol === 'modbus-tcp') {
    const host = config.host;
    if (typeof host !== 'string' || !host.trim()) {
      throw new KernelError('TOOL_INPUT_INVALID', 'Modbus TCP 连接需要在 config.host 提供主机地址');
    }
  }
  // postgres 允许 config 提供 host/database+user，或 credential_ref 指向完整 conninfo
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

async function audit(
  tenantId: string,
  action: string,
  actorId: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await createAuditApi({ scenarioKey: 'kernel.external', tenantId }).append({
      category: 'state_changed',
      action,
      resourceType: 'kernel_external_connection',
      resourceId: String(payload.id ?? ''),
      payload: { ...payload, actor_id: actorId },
    });
  } catch (err) {
    console.warn('[external] audit failed:', action, err instanceof Error ? err.message : err);
  }
}

export async function listExternalConnections(tenantId: string): Promise<ExternalConnectionView[]> {
  const { rows } = await queryDb<ConnectionRow>(
    `SELECT * FROM kernel_external_connections WHERE tenant_id = $1 ORDER BY updated_at DESC`,
    [tenantId],
  );
  return rows.map(toView);
}

export async function getExternalConnection(
  tenantId: string,
  id: string,
): Promise<ExternalConnectionView> {
  const { rows } = await queryDb<ConnectionRow>(
    `SELECT * FROM kernel_external_connections WHERE id = $1 AND tenant_id = $2`,
    [id, tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '外部连接不存在');
  return toView(rows[0]);
}

async function loadRow(tenantId: string, id: string): Promise<ConnectionRow> {
  const { rows } = await queryDb<ConnectionRow>(
    `SELECT * FROM kernel_external_connections WHERE id = $1 AND tenant_id = $2`,
    [id, tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '外部连接不存在');
  return rows[0];
}

export async function createExternalConnection(input: {
  tenantId: string;
  actorId: string | null;
  value: ExternalConnectionInput;
}): Promise<ExternalConnectionView> {
  const key = normalizeKey(input.value.key);
  const protocol = normalizeProtocol(input.value.protocol);
  const config = normalizeConfig(input.value.config);
  validateProtocolConfig(protocol, config);
  const credentialRef = normalizeCredentialRef(input.value.credential_ref);
  const enabled = input.value.enabled !== false;

  try {
    const { rows } = await queryDb<ConnectionRow>(
      `INSERT INTO kernel_external_connections
         (id, tenant_id, key, protocol, config, credential_ref, description, enabled, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)
       RETURNING *`,
      [
        newId('conn'),
        input.tenantId,
        key,
        protocol,
        JSON.stringify(config),
        credentialRef,
        input.value.description ? String(input.value.description).slice(0, 500) : null,
        enabled,
        input.actorId,
      ],
    );
    const view = toView(rows[0]);
    await audit(input.tenantId, 'connection.created', input.actorId, {
      id: view.id,
      key: view.key,
      protocol: view.protocol,
      credential_status: view.credential_status,
    });
    return view;
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
      throw new KernelError('STATE_INVALID', `连接 key 已存在：${key}`);
    }
    throw err;
  }
}

export async function updateExternalConnection(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
  value: ExternalConnectionInput;
}): Promise<ExternalConnectionView> {
  const row = await loadRow(input.tenantId, input.id);
  const value = input.value;

  const nextProtocol =
    value.protocol === undefined ? (row.protocol as ExternalProtocol) : normalizeProtocol(value.protocol);
  const nextConfig =
    value.config === undefined ? (row.config ?? {}) : normalizeConfig(value.config);
  if (value.protocol !== undefined || value.config !== undefined) {
    validateProtocolConfig(nextProtocol, nextConfig);
  }
  if (value.credential_ref !== undefined) normalizeCredentialRef(value.credential_ref);
  if (value.key !== undefined) normalizeKey(value.key);

  const sets: string[] = [];
  const params: unknown[] = [input.id, input.tenantId];
  const push = (fragment: (index: number) => string, param: unknown) => {
    params.push(param);
    sets.push(fragment(params.length));
  };
  if (value.key !== undefined) push((i) => `key = $${i}`, normalizeKey(value.key));
  if (value.protocol !== undefined) push((i) => `protocol = $${i}`, nextProtocol);
  if (value.config !== undefined) push((i) => `config = $${i}::jsonb`, JSON.stringify(nextConfig));
  if (value.credential_ref !== undefined) {
    push((i) => `credential_ref = $${i}`, normalizeCredentialRef(value.credential_ref));
  }
  if (value.description !== undefined) {
    push((i) => `description = $${i}`, value.description ? String(value.description).slice(0, 500) : null);
  }
  if (value.enabled !== undefined) push((i) => `enabled = $${i}`, Boolean(value.enabled));

  if (sets.length === 0) return toView(row);

  try {
    const { rows } = await queryDb<ConnectionRow>(
      `UPDATE kernel_external_connections SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      params,
    );
    const view = toView(rows[0]);
    await audit(input.tenantId, 'connection.updated', input.actorId, {
      id: view.id,
      key: view.key,
      protocol: view.protocol,
      enabled: view.enabled,
      fields: sets.length,
    });
    return view;
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
      throw new KernelError('STATE_INVALID', '连接 key 已存在');
    }
    throw err;
  }
}

export async function deleteExternalConnection(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
}): Promise<{ id: string; deleted: true }> {
  const { rows } = await queryDb<{ id: string; key: string }>(
    `DELETE FROM kernel_external_connections WHERE id = $1 AND tenant_id = $2 RETURNING id, key`,
    [input.id, input.tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '外部连接不存在');
  await audit(input.tenantId, 'connection.deleted', input.actorId, {
    id: rows[0].id,
    key: rows[0].key,
  });
  return { id: input.id, deleted: true };
}

// ---------------------------------------------------------------------------
// 熔断 + 死信
// ---------------------------------------------------------------------------

function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1));
  if (typeof value !== 'object') {
    return typeof value === 'string' ? value.slice(0, 2000) : value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_RE.test(key) ? '[redacted]' : redact(item, depth + 1);
  }
  return out;
}

function errorInfo(err: unknown): { code: string; message: string } {
  if (err instanceof KernelError) {
    return { code: err.code, message: err.message.slice(0, 500) };
  }
  if (err instanceof ExternalAdapterError) {
    return { code: err.code, message: err.message.slice(0, 500) };
  }
  return {
    code: 'EXTERNAL_CALL_FAILED',
    message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
  };
}

async function markSuccess(tenantId: string, id: string): Promise<void> {
  await queryDb(
    `UPDATE kernel_external_connections
        SET failure_count = 0, circuit_open_until = NULL, updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2`,
    [id, tenantId],
  );
}

async function markFailure(
  tenantId: string,
  row: ConnectionRow,
  _err: unknown,
): Promise<{ count: number; opened: boolean }> {
  const limit = threshold();
  const { rows } = await queryDb<{ failure_count: number; circuit_open_until: Date | string | null }>(
    `UPDATE kernel_external_connections
        SET failure_count = failure_count + 1,
            last_failure_at = NOW(),
            circuit_open_until = CASE
              WHEN failure_count + 1 >= $3 THEN NOW() + ($4::bigint * INTERVAL '1 millisecond')
              ELSE circuit_open_until
            END,
            updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2
      RETURNING failure_count, circuit_open_until`,
    [row.id, tenantId, limit, cooldownMs()],
  );
  const count = Number(rows[0]?.failure_count ?? row.failure_count ?? 0);
  return { count, opened: Boolean(rows[0]?.circuit_open_until) };
}

async function insertDeadLetter(input: {
  tenantId: string;
  row: ConnectionRow;
  operation: string;
  payload: unknown;
  code: string;
  message: string;
}): Promise<void> {
  const payloadJson = input.payload === null ? null : JSON.stringify(redact(input.payload));
  const clipped =
    payloadJson && payloadJson.length > MAX_DEAD_LETTER_PAYLOAD
      ? JSON.stringify({ truncated: true, preview: payloadJson.slice(0, MAX_DEAD_LETTER_PAYLOAD) })
      : payloadJson;
  await queryDb(
    `INSERT INTO kernel_external_dead_letters
       (id, tenant_id, connection_id, connection_key, protocol, operation, payload,
        error_code, error_message, attempts, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,1,'open')`,
    [
      newId('dlq'),
      input.tenantId,
      input.row.id,
      input.row.key,
      input.row.protocol,
      input.operation,
      clipped,
      input.code,
      input.message,
    ],
  );
}

function assertUsable(row: ConnectionRow): void {
  if (!row.enabled) {
    throw new KernelError('STATE_INVALID', '外部连接已停用，请先启用');
  }
  if (circuitOpen(row)) {
    throw new KernelError('TOOL_CIRCUIT_OPEN', '外部连接处于熔断状态，请稍后重试或先做连通性测试', {
      details: { circuit_open_until: iso(row.circuit_open_until) },
    });
  }
}

// ---------------------------------------------------------------------------
// 连通性测试
// ---------------------------------------------------------------------------

export interface ExternalTestResult {
  ok: boolean;
  protocol: ExternalProtocol;
  latency_ms: number;
  detail: string;
  error_code?: string;
  circuit_open: boolean;
}

export async function testExternalConnection(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
  timeoutMs?: number;
}): Promise<ExternalTestResult> {
  const row = await loadRow(input.tenantId, input.id);
  if (!row.enabled) {
    return {
      ok: false,
      protocol: row.protocol as ExternalProtocol,
      latency_ms: 0,
      detail: '连接已停用，启用后才能测试',
      error_code: 'STATE_INVALID',
      circuit_open: circuitOpen(row),
    };
  }
  const timeout = timeoutMs(input.timeoutMs);
  const started = Date.now();
  try {
    const health = await checkExternalConnection(input.tenantId, row.key, timeout);
    const latency = health.latencyMs || Date.now() - started;
    if (health.ok) {
      await queryDb(
        `UPDATE kernel_external_connections
            SET last_test_at = NOW(), last_test_ok = TRUE, last_test_error = NULL,
                last_test_latency_ms = $3, failure_count = 0, circuit_open_until = NULL,
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [row.id, input.tenantId, latency],
      );
      await audit(input.tenantId, 'connection.tested', input.actorId, {
        id: row.id,
        key: row.key,
        ok: true,
        latency_ms: latency,
      });
      return { ok: true, protocol: health.protocol, latency_ms: latency, detail: health.detail, circuit_open: false };
    }

    const failure = await markFailure(input.tenantId, row, health.detail);
    await insertDeadLetter({
      tenantId: input.tenantId,
      row,
      operation: 'health',
      payload: null,
      code: 'ADAPTER_UNREACHABLE',
      message: health.detail.slice(0, 500),
    }).catch((e) => console.warn('[external] dead letter failed:', e instanceof Error ? e.message : e));
    await queryDb(
      `UPDATE kernel_external_connections
          SET last_test_at = NOW(), last_test_ok = FALSE, last_test_error = $3,
              last_test_latency_ms = $4, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2`,
      [row.id, input.tenantId, health.detail.slice(0, 500), latency],
    );
    await audit(input.tenantId, 'connection.tested', input.actorId, {
      id: row.id,
      key: row.key,
      ok: false,
      failure_kind: 'unreachable',
    });
    return {
      ok: false,
      protocol: health.protocol,
      latency_ms: latency,
      detail: health.detail,
      error_code: 'ADAPTER_UNREACHABLE',
      circuit_open: failure.opened,
    };
  } catch (err) {
    const info = errorInfo(err);
    const failure = await markFailure(input.tenantId, row, err);
    await insertDeadLetter({
      tenantId: input.tenantId,
      row,
      operation: 'health',
      payload: null,
      code: info.code,
      message: info.message,
    }).catch((e) => console.warn('[external] dead letter failed:', e instanceof Error ? e.message : e));
    await queryDb(
      `UPDATE kernel_external_connections
          SET last_test_at = NOW(), last_test_ok = FALSE, last_test_error = $3,
              last_test_latency_ms = $4, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2`,
      [row.id, input.tenantId, info.message, Date.now() - started],
    );
    await audit(input.tenantId, 'connection.tested', input.actorId, {
      id: row.id,
      key: row.key,
      ok: false,
      error_code: info.code,
    });
    return {
      ok: false,
      protocol: row.protocol as ExternalProtocol,
      latency_ms: Date.now() - started,
      detail: info.message,
      error_code: info.code,
      circuit_open: failure.opened || circuitOpen(row),
    };
  }
}

// ---------------------------------------------------------------------------
// 通用调用（带熔断 + 死信）
// ---------------------------------------------------------------------------

export interface ExternalOperationResult {
  connection_id: string;
  connection_key: string;
  protocol: ExternalProtocol;
  operation: ExternalOperation;
  elapsed_ms: number;
  data: Record<string, unknown>;
}

export async function executeExternalConnection(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
  operation: ExternalOperation;
  payload?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<ExternalOperationResult> {
  const row = await loadRow(input.tenantId, input.id);
  assertUsable(row);
  const operation = input.operation;
  if (operation !== 'read' && operation !== 'write' && operation !== 'health') {
    throw new KernelError('TOOL_INPUT_INVALID', `不支持的操作：${String(operation)}`);
  }
  const started = Date.now();
  try {
    const data = await executeExternalOperation({
      tenantId: input.tenantId,
      connectionRef: row.key,
      operation,
      payload: (input.payload ?? {}) as Record<string, unknown>,
      timeoutMs: timeoutMs(input.timeoutMs),
    });
    await markSuccess(input.tenantId, row.id);
    await audit(input.tenantId, 'connection.operation', input.actorId, {
      id: row.id,
      key: row.key,
      protocol: row.protocol,
      operation,
      elapsed_ms: Date.now() - started,
    });
    return {
      connection_id: row.id,
      connection_key: row.key,
      protocol: row.protocol as ExternalProtocol,
      operation,
      elapsed_ms: Date.now() - started,
      data,
    };
  } catch (err) {
    const info = errorInfo(err);
    await markFailure(input.tenantId, row, err);
    await insertDeadLetter({
      tenantId: input.tenantId,
      row,
      operation,
      payload: input.payload ?? null,
      code: info.code,
      message: info.message,
    }).catch((e) => console.warn('[external] dead letter failed:', e instanceof Error ? e.message : e));
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 死信
// ---------------------------------------------------------------------------

export interface ExternalDeadLetterView {
  id: string;
  tenant_id: string;
  connection_id: string;
  connection_key: string | null;
  protocol: string;
  operation: string;
  payload: unknown;
  error_code: string;
  error_message: string | null;
  attempts: number;
  status: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
}

interface DeadLetterRow {
  id: string;
  tenant_id: string;
  connection_id: string;
  connection_key: string | null;
  protocol: string;
  operation: string;
  payload: unknown;
  error_code: string;
  error_message: string | null;
  attempts: number;
  status: string;
  created_at: Date | string;
  resolved_at: Date | string | null;
  resolved_by: string | null;
}

function toDeadLetter(row: DeadLetterRow): ExternalDeadLetterView {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    connection_id: row.connection_id,
    connection_key: row.connection_key,
    protocol: row.protocol,
    operation: row.operation,
    payload: row.payload ?? null,
    error_code: row.error_code,
    error_message: row.error_message,
    attempts: Number(row.attempts ?? 1),
    status: row.status,
    created_at: iso(row.created_at) ?? '',
    resolved_at: iso(row.resolved_at),
    resolved_by: row.resolved_by,
  };
}

export async function listExternalDeadLetters(input: {
  tenantId: string;
  status?: string;
  connectionId?: string;
  limit?: number;
}): Promise<ExternalDeadLetterView[]> {
  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
  const { rows } = await queryDb<DeadLetterRow>(
    `SELECT * FROM kernel_external_dead_letters
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR status = $2)
        AND ($3::text IS NULL OR connection_id = $3)
      ORDER BY created_at DESC
      LIMIT $4`,
    [input.tenantId, input.status ?? 'open', input.connectionId ?? null, limit],
  );
  return rows.map(toDeadLetter);
}

export async function replayExternalDeadLetter(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
}): Promise<{ dead_letter: ExternalDeadLetterView; result?: ExternalOperationResult }> {
  const { rows } = await queryDb<DeadLetterRow>(
    `SELECT * FROM kernel_external_dead_letters WHERE id = $1 AND tenant_id = $2`,
    [input.id, input.tenantId],
  );
  const row = rows[0];
  if (!row) throw new KernelError('RESOURCE_NOT_FOUND', '死信不存在');
  if (row.status !== 'open') throw new KernelError('STATE_INVALID', `死信状态为 ${row.status}，不能重放`);

  try {
    const result = await executeExternalConnection({
      tenantId: input.tenantId,
      id: row.connection_id,
      actorId: input.actorId,
      operation: row.operation as ExternalOperation,
      payload:
        row.payload && typeof row.payload === 'object'
          ? (row.payload as Record<string, unknown>)
          : {},
    });
    const updated = await queryDb<DeadLetterRow>(
      `UPDATE kernel_external_dead_letters
          SET status = 'replayed', resolved_at = NOW(), resolved_by = $2, attempts = attempts + 1
        WHERE id = $1 AND tenant_id = $3 RETURNING *`,
      [input.id, input.actorId, input.tenantId],
    );
    await audit(input.tenantId, 'dead_letter.replayed', input.actorId, { id: input.id });
    return { dead_letter: toDeadLetter(updated.rows[0]), result };
  } catch (err) {
    const info = errorInfo(err);
    const updated = await queryDb<DeadLetterRow>(
      `UPDATE kernel_external_dead_letters
          SET attempts = attempts + 1, error_code = $2, error_message = $3
        WHERE id = $1 AND tenant_id = $4 RETURNING *`,
      [input.id, info.code, info.message, input.tenantId],
    );
    return { dead_letter: toDeadLetter(updated.rows[0]) };
  }
}

export async function discardExternalDeadLetter(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
}): Promise<{ id: string; status: 'discarded' }> {
  const { rows } = await queryDb<{ id: string }>(
    `UPDATE kernel_external_dead_letters
        SET status = 'discarded', resolved_at = NOW(), resolved_by = $2
      WHERE id = $1 AND tenant_id = $3 AND status = 'open'
      RETURNING id`,
    [input.id, input.actorId, input.tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '死信不存在或已处理');
  await audit(input.tenantId, 'dead_letter.discarded', input.actorId, { id: input.id });
  return { id: input.id, status: 'discarded' };
}
