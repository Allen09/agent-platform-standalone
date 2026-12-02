/**
 * 凭据引用语法解析（纯函数）。
 *
 * 支持：
 *   env:NAME              环境变量
 *   envvar:NAME           历史别名，等价 env:
 *   secret:KEY            内核加密存储的当前版本
 *   secret:KEY@N          显式指定版本
 *   vault:path#field      Vault KV（provider 预留）
 *   kms:key-id            云 KMS（provider 预留）
 *
 * 任何其它写法（含明文）一律拒绝，错误信息不回显完整值。
 */
import { SecretRefError, type ParsedSecretRef } from './types';

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const VAULT_RE = /^vault:([A-Za-z0-9_./-]{1,200})(?:#([A-Za-z0-9_.-]{1,64}))?$/;
const KMS_RE = /^kms:([A-Za-z0-9_./:-]{1,200})$/;

function reject(ref: string): never {
  throw new SecretRefError(
    'invalid_ref',
    '凭据引用非法：只允许 env:NAME / secret:KEY[@N] / vault:path#field / kms:key-id',
    { ref_length: ref.length },
  );
}

export function parseSecretRef(ref: string | null | undefined): ParsedSecretRef | null {
  if (ref === null || ref === undefined) return null;
  const trimmed = String(ref).trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('env:') || lower.startsWith('envvar:')) {
    const name = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    if (!ENV_NAME_RE.test(name)) reject(trimmed);
    return { kind: 'env', key: name, raw: trimmed };
  }

  if (lower.startsWith('secret:')) {
    const body = trimmed.slice(trimmed.indexOf(':') + 1).trim();
    const at = body.lastIndexOf('@');
    const key = at >= 0 ? body.slice(0, at) : body;
    if (!SECRET_KEY_RE.test(key)) reject(trimmed);
    if (at < 0) return { kind: 'secret', key, raw: trimmed };
    const versionText = body.slice(at + 1);
    if (!/^[1-9][0-9]{0,8}$/.test(versionText)) reject(trimmed);
    return { kind: 'secret', key, version: Number(versionText), raw: trimmed };
  }

  if (lower.startsWith('vault:')) {
    const match = VAULT_RE.exec(trimmed);
    if (!match) reject(trimmed);
    return {
      kind: 'vault',
      key: match[2] ? `${match[1]}#${match[2]}` : match[1],
      raw: trimmed,
    };
  }

  if (lower.startsWith('kms:')) {
    const match = KMS_RE.exec(trimmed);
    if (!match) reject(trimmed);
    return { kind: 'kms', key: match[1], raw: trimmed };
  }

  return reject(trimmed);
}

export function isSecretRef(ref: string | null | undefined): boolean {
  try {
    return parseSecretRef(ref) !== null;
  } catch {
    return false;
  }
}

/** 校验并返回规范写法；空值返回 null */
export function assertSecretRef(ref: string | null | undefined): ParsedSecretRef | null {
  return parseSecretRef(ref);
}
