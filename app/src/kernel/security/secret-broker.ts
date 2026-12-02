/**
 * 凭据集中解析与轮换。
 *
 * 对外只暴露 `resolveSecretRef()` 一个解析入口：
 *   env:NAME        → 进程环境变量（兼容旧行为）
 *   secret:KEY[@N]  → 内核加密存储（AES-256-GCM，版本化）
 *   vault: / kms:   → provider 预留，未配置时明确报错
 *
 * 明文只在本次调用内存在；读取与轮换写内核审计（不含明文）。
 */
import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { newId } from '../util';
import {
  decryptSecret,
  encryptSecret,
  loadMasterKeys,
  masterKeyForVersion,
} from './crypto';
import { parseSecretRef } from './refs';
import { REMOTE_SECRET_PROVIDERS } from './providers';
import { SecretRefError, isSecretRefError } from './types';

const DEFAULT_TENANT = 't-default';
const MAX_SECRET_BYTES = 8192;
const SECRET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface SecretActor {
  id: string;
  role: string;
}

export interface ResolveSecretOptions {
  tenantId?: string;
  purpose?: string;
  actorId?: string | null;
  env?: Record<string, string | undefined>;
  /** 默认写 secret.read 审计；高频内部调用可显式关闭 */
  audit?: boolean;
}

export interface SecretMeta {
  id: string;
  key: string;
  purpose: string | null;
  provider: string;
  currentVersion: number;
  status: string;
  rotationDays: number | null;
  lastRotatedAt: string | null;
  nextRotateAt: string | null;
  activeVersions: number;
}

interface SecretRow {
  id: string;
  key: string;
  purpose: string | null;
  provider: string;
  current_version: number;
  status: string;
  rotation_days: number | null;
  last_rotated_at: Date | string | null;
  next_rotate_at: Date | string | null;
  active_versions?: number;
}

interface VersionRow {
  version: number;
  nonce: Buffer;
  ciphertext: Buffer;
  key_id: string;
  retired_at: Date | string | null;
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toMeta(row: SecretRow): SecretMeta {
  return {
    id: row.id,
    key: row.key,
    purpose: row.purpose,
    provider: row.provider,
    currentVersion: Number(row.current_version),
    status: row.status,
    rotationDays: row.rotation_days === null ? null : Number(row.rotation_days),
    lastRotatedAt: iso(row.last_rotated_at),
    nextRotateAt: iso(row.next_rotate_at),
    activeVersions: Number(row.active_versions ?? 0),
  };
}

async function auditSecret(
  action: string,
  result: 'success' | 'failure' | 'denied',
  payload: Record<string, unknown>,
  tenantId: string,
  actorId?: string | null,
): Promise<void> {
  try {
    const audit = createAuditApi({ scenarioKey: 'kernel-security', tenantId });
    await audit.append({
      category: result === 'denied' ? 'denied' : action.startsWith('secret.read') ? 'decision' : 'state_changed',
      action,
      result,
      actor: actorId ? { id: actorId, role: 'system' } : null,
      resourceType: 'secret',
      resourceId: typeof payload.key === 'string' ? payload.key : null,
      payload,
    });
  } catch (err) {
    // 审计失败不能反向放大成凭据泄露；只记录动作名
    console.warn('[kernel/security] 凭据审计写入失败:', action, err instanceof Error ? err.message : err);
  }
}

function assertSecretKey(key: string): void {
  if (!SECRET_KEY_RE.test(key)) {
    throw new KernelError('SECRET_REF_INVALID', `凭据 key 非法：${key.slice(0, 40)}`);
  }
}

function assertSecretValue(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new KernelError('SECRET_VALUE_INVALID', '凭据值必须是非空字符串');
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_SECRET_BYTES) {
    throw new KernelError('SECRET_VALUE_INVALID', `凭据值超过上限（${MAX_SECRET_BYTES} 字节）`);
  }
  return value;
}

async function resolveLocalSecret(
  parsed: { key: string; version?: number },
  opts: ResolveSecretOptions,
): Promise<string> {
  const keys = loadMasterKeys(opts.env);
  if (!keys.current) {
    throw new SecretRefError(
      'master_key_missing',
      '主密钥未配置（SECRET_MASTER_KEY），无法解析 secret: 引用',
      { key: parsed.key },
    );
  }
  const tenantId = opts.tenantId ?? DEFAULT_TENANT;
  const { rows } = await queryDb<VersionRow>(
    `SELECT v.version, v.nonce, v.ciphertext, v.key_id, v.retired_at
       FROM kernel_secrets s
       JOIN kernel_secret_versions v ON v.secret_id = s.id
      WHERE s.tenant_id = $1
        AND s.key = $2
        AND s.status = 'active'
        AND v.version = COALESCE($3::int, s.current_version)
        AND v.retired_at IS NULL
      LIMIT 1`,
    [tenantId, parsed.key, parsed.version ?? null],
  );
  const row = rows[0];
  if (!row) {
    const suffix = parsed.version ? `@${parsed.version}` : '';
    throw new SecretRefError('not_found', `凭据不存在或版本已退役：${parsed.key}${suffix}`, {
      key: parsed.key,
      version: parsed.version ?? null,
    });
  }
  const master = masterKeyForVersion(row.key_id, keys);
  if (!master) {
    throw new SecretRefError(
      'master_key_mismatch',
      `凭据 ${parsed.key} 的加密主密钥版本不可用（key_id=${row.key_id}）`,
      { key: parsed.key, key_id: row.key_id },
    );
  }
  const value = decryptSecret(Buffer.from(row.nonce), Buffer.from(row.ciphertext), master);
  if (opts.audit !== false) {
    await auditSecret(
      'secret.read',
      'success',
      { key: parsed.key, version: Number(row.version), purpose: opts.purpose ?? null },
      tenantId,
      opts.actorId,
    );
  }
  return value;
}

/**
 * 唯一凭据解析入口。空引用返回 null；非法/缺失一律抛 SecretRefError。
 */
export async function resolveSecretRef(
  ref: string | null | undefined,
  opts: ResolveSecretOptions = {},
): Promise<string | null> {
  const parsed = parseSecretRef(ref);
  if (!parsed) return null;

  if (parsed.kind === 'env') {
    const env = opts.env ?? process.env;
    const value = env[parsed.key];
    if (!value) {
      throw new SecretRefError(
        'env_not_set',
        `凭据引用的环境变量未设置：${parsed.key}`,
        { env: parsed.key },
      );
    }
    return value;
  }

  if (parsed.kind === 'secret') {
    try {
      return await resolveLocalSecret(parsed, opts);
    } catch (err) {
      // 兼容旧语义：历史上 runtime 的 secret:NAME 等价于 env:NAME。
      // 仅在「存储里没有该凭据」或「未配置主密钥」时回退，解密失败不降级。
      if (
        parsed.version === undefined
        && isSecretRefError(err)
        && (err.code === 'not_found' || err.code === 'master_key_missing')
      ) {
        const env = opts.env ?? process.env;
        const legacy = env[parsed.key];
        if (legacy) return legacy;
      }
      throw err;
    }
  }

  if (parsed.kind === 'vault' || parsed.kind === 'kms') {
    return REMOTE_SECRET_PROVIDERS[parsed.kind].resolve(parsed, {
      tenantId: opts.tenantId ?? DEFAULT_TENANT,
      purpose: opts.purpose,
      env: opts.env ?? process.env,
      actorId: opts.actorId,
    });
  }

  throw new SecretRefError(
    'provider_unavailable',
    `凭据 provider 暂不可用：${parsed.kind}`,
    { provider: parsed.kind, key: parsed.key },
  );
}

/** 启动自检：已有加密凭据但主密钥缺失时拒绝启动 */
export async function assertSecretProviderReady(
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const keys = loadMasterKeys(env);
  if (keys.current) return;
  let count = 0;
  try {
    const { rows } = await queryDb<{ c: number }>('SELECT COUNT(*)::int AS c FROM kernel_secrets');
    count = Number(rows[0]?.c ?? 0);
  } catch {
    // 表尚未迁移时视为没有加密凭据
    count = 0;
  }
  if (count > 0) {
    throw new KernelError(
      'SECRET_KEY_MISSING',
      '已存在 secret: 凭据，但未配置主密钥（SECRET_MASTER_KEY / SECRET_MASTER_KEY_FILE），拒绝启动',
    );
  }
}

export async function listSecrets(tenantId = DEFAULT_TENANT): Promise<SecretMeta[]> {
  const { rows } = await queryDb<SecretRow>(
    `SELECT s.id, s.key, s.purpose, s.provider, s.current_version, s.status,
            s.rotation_days, s.last_rotated_at, s.next_rotate_at,
            (SELECT COUNT(*)::int FROM kernel_secret_versions v
              WHERE v.secret_id = s.id AND v.retired_at IS NULL) AS active_versions
       FROM kernel_secrets s
      WHERE s.tenant_id = $1
      ORDER BY s.key ASC`,
    [tenantId],
  );
  return rows.map(toMeta);
}

export async function getSecretMeta(key: string, tenantId = DEFAULT_TENANT): Promise<SecretMeta | null> {
  const { rows } = await queryDb<SecretRow>(
    `SELECT s.id, s.key, s.purpose, s.provider, s.current_version, s.status,
            s.rotation_days, s.last_rotated_at, s.next_rotate_at,
            (SELECT COUNT(*)::int FROM kernel_secret_versions v
              WHERE v.secret_id = s.id AND v.retired_at IS NULL) AS active_versions
       FROM kernel_secrets s
      WHERE s.tenant_id = $1 AND s.key = $2
      LIMIT 1`,
    [tenantId, key],
  );
  return rows[0] ? toMeta(rows[0]) : null;
}

export async function createSecret(input: {
  tenantId?: string;
  key: string;
  value: string;
  purpose?: string | null;
  rotationDays?: number | null;
  actor: SecretActor;
}): Promise<SecretMeta> {
  assertSecretKey(input.key);
  const value = assertSecretValue(input.value);
  const keys = loadMasterKeys();
  if (!keys.current) {
    throw new KernelError('SECRET_KEY_MISSING', '主密钥未配置（SECRET_MASTER_KEY），无法创建加密凭据');
  }
  const tenantId = input.tenantId ?? DEFAULT_TENANT;
  const existing = await getSecretMeta(input.key, tenantId);
  if (existing) {
    throw new KernelError('SECRET_STATE_INVALID', `凭据已存在：${input.key}（请使用轮换）`);
  }
  const encrypted = encryptSecret(value, keys.current);
  const secretId = newId('sec');
  const versionId = newId('secv');
  await queryDb(
    `WITH ins AS (
       INSERT INTO kernel_secrets
         (id, tenant_id, key, purpose, provider, current_version, rotation_days,
          last_rotated_at, next_rotate_at, created_by)
       VALUES ($1, $2, $3, $4, 'local', 1, $5, NOW(),
               CASE WHEN $5::int IS NULL THEN NULL ELSE NOW() + ($5::int * INTERVAL '1 day') END, $6)
       RETURNING id
     )
     INSERT INTO kernel_secret_versions
       (id, secret_id, version, alg, key_id, nonce, ciphertext, fingerprint, created_by)
     SELECT $7, id, 1, $8, $9, $10, $11, $12, $6 FROM ins`,
    [
      secretId,
      tenantId,
      input.key,
      input.purpose ?? null,
      input.rotationDays ?? null,
      input.actor.id,
      versionId,
      encrypted.alg,
      encrypted.keyId,
      encrypted.nonce,
      encrypted.ciphertext,
      encrypted.fingerprint,
    ],
  );
  await auditSecret('secret.created', 'success', {
    key: input.key,
    version: 1,
    purpose: input.purpose ?? null,
  }, tenantId, input.actor.id);
  const meta = await getSecretMeta(input.key, tenantId);
  if (!meta) throw new KernelError('SECRET_NOT_FOUND', `凭据创建后读取失败：${input.key}`);
  return meta;
}

export async function rotateSecret(input: {
  tenantId?: string;
  key: string;
  value: string;
  actor: SecretActor;
}): Promise<SecretMeta> {
  assertSecretKey(input.key);
  const value = assertSecretValue(input.value);
  const keys = loadMasterKeys();
  if (!keys.current) {
    throw new KernelError('SECRET_KEY_MISSING', '主密钥未配置（SECRET_MASTER_KEY），无法轮换凭据');
  }
  const tenantId = input.tenantId ?? DEFAULT_TENANT;
  const { rows } = await queryDb<{ id: string; current_version: number; rotation_days: number | null }>(
    `SELECT id, current_version, rotation_days
       FROM kernel_secrets
      WHERE tenant_id = $1 AND key = $2 AND status = 'active'
      LIMIT 1`,
    [tenantId, input.key],
  );
  const row = rows[0];
  if (!row) throw new KernelError('SECRET_NOT_FOUND', `凭据不存在：${input.key}`);

  const currentVersion = Number(row.current_version);
  const nextVersion = currentVersion + 1;
  const encrypted = encryptSecret(value, keys.current);
  await queryDb(
    `INSERT INTO kernel_secret_versions
       (id, secret_id, version, alg, key_id, nonce, ciphertext, fingerprint, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      newId('secv'),
      row.id,
      nextVersion,
      encrypted.alg,
      encrypted.keyId,
      encrypted.nonce,
      encrypted.ciphertext,
      encrypted.fingerprint,
      input.actor.id,
    ],
  );
  const updated = await queryDb(
    `UPDATE kernel_secrets
        SET current_version = $1,
            last_rotated_at = NOW(),
            next_rotate_at = CASE WHEN rotation_days IS NULL THEN NULL
                                  ELSE NOW() + (rotation_days * INTERVAL '1 day') END,
            updated_at = NOW()
      WHERE id = $2 AND current_version = $3`,
    [nextVersion, row.id, currentVersion],
  );
  if (updated.rowCount === 0) {
    throw new KernelError('SECRET_STATE_INVALID', `凭据已被并发轮换，请重试：${input.key}`);
  }
  await auditSecret('secret.rotated', 'success', {
    key: input.key,
    from_version: currentVersion,
    to_version: nextVersion,
  }, tenantId, input.actor.id);
  const meta = await getSecretMeta(input.key, tenantId);
  if (!meta) throw new KernelError('SECRET_NOT_FOUND', `凭据轮换后读取失败：${input.key}`);
  return meta;
}

/** 退役非当前版本（宽限期结束后回收） */
export async function retireSecretVersion(input: {
  tenantId?: string;
  key: string;
  version: number;
  actor: SecretActor;
}): Promise<void> {
  assertSecretKey(input.key);
  if (!Number.isInteger(input.version) || input.version < 1) {
    throw new KernelError('SECRET_VALUE_INVALID', 'version 必须是正整数');
  }
  const tenantId = input.tenantId ?? DEFAULT_TENANT;
  const { rowCount } = await queryDb(
    `UPDATE kernel_secret_versions v
        SET retired_at = NOW()
       FROM kernel_secrets s
      WHERE s.id = v.secret_id
        AND s.tenant_id = $1
        AND s.key = $2
        AND v.version = $3
        AND v.version <> s.current_version
        AND v.retired_at IS NULL`,
    [tenantId, input.key, input.version],
  );
  if (rowCount === 0) {
    throw new KernelError(
      'SECRET_STATE_INVALID',
      `版本无法退役（不存在、已是当前版本或已退役）：${input.key}@${input.version}`,
    );
  }
  await auditSecret('secret.retired', 'success', {
    key: input.key,
    version: input.version,
  }, tenantId, input.actor.id);
}

/** 读取解密后的凭据（给需要显式拿到值的内部组件用）；调用方负责不落日志 */
export async function readSecretValue(input: {
  tenantId?: string;
  key: string;
  purpose?: string;
  actorId?: string | null;
}): Promise<string> {
  const value = await resolveSecretRef(`secret:${input.key}`, {
    tenantId: input.tenantId,
    purpose: input.purpose,
    actorId: input.actorId,
  });
  if (value === null) throw new KernelError('SECRET_NOT_FOUND', `凭据不存在：${input.key}`);
  return value;
}
