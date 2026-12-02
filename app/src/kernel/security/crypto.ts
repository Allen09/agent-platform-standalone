/**
 * 主密钥与凭据加密（AES-256-GCM）。
 *
 * 设计约束：
 *   - 主密钥优先从 `SECRET_MASTER_KEY` 读取，其次从文件（`SECRET_MASTER_KEY_FILE` 或
 *     `<cwd>/var/secret/master.key`）读取；
 *   - 支持 `SECRET_MASTER_KEY_PREVIOUS`，用于主密钥轮换后的解密回退；
 *   - 主密钥缺失时不返回任何默认值，由调用方 fail-closed；
 *   - 明文只在内存中出现，绝不写日志/审计/响应。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface MasterKey {
  key: Buffer;
  keyId: string;
}

export interface MasterKeySet {
  current: MasterKey | null;
  previous: MasterKey | null;
  source: 'env' | 'file' | 'none';
}

export interface EncryptedSecret {
  alg: 'aes-256-gcm';
  keyId: string;
  nonce: Buffer;
  /** 密文 + 16 字节 GCM tag */
  ciphertext: Buffer;
  /** sha256(明文)，不可逆，仅用于轮换证明与去重 */
  fingerprint: string;
}

const DEFAULT_KEY_FILE = path.join(process.cwd(), 'var', 'secret', 'master.key');

function toMasterKey(raw: string): MasterKey | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, 'hex');
  } else {
    const base64 = Buffer.from(trimmed, 'base64');
    key = base64.length === 32
      ? base64
      : crypto.createHash('sha256').update(trimmed, 'utf8').digest();
  }
  const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return { key, keyId };
}

export function loadMasterKeys(env: Record<string, string | undefined> = process.env): MasterKeySet {
  const previous = toMasterKey(env.SECRET_MASTER_KEY_PREVIOUS ?? '');
  const fromEnv = toMasterKey(env.SECRET_MASTER_KEY ?? '');
  if (fromEnv) return { current: fromEnv, previous, source: 'env' };

  const file = env.SECRET_MASTER_KEY_FILE?.trim() || DEFAULT_KEY_FILE;
  let fromFile: MasterKey | null = null;
  try {
    if (fs.existsSync(file)) fromFile = toMasterKey(fs.readFileSync(file, 'utf8'));
  } catch {
    fromFile = null;
  }
  if (fromFile) return { current: fromFile, previous, source: 'file' };
  return { current: null, previous, source: 'none' };
}

export function encryptSecret(plaintext: string, master: MasterKey): EncryptedSecret {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', master.key, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    keyId: master.keyId,
    nonce,
    ciphertext: Buffer.concat([encrypted, tag]),
    fingerprint: crypto.createHash('sha256').update(plaintext, 'utf8').digest('hex'),
  };
}

export function decryptSecret(nonce: Buffer, ciphertext: Buffer, master: MasterKey): string {
  if (ciphertext.length <= 16) throw new Error('凭据密文长度非法');
  const encrypted = ciphertext.subarray(0, ciphertext.length - 16);
  const tag = ciphertext.subarray(ciphertext.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', master.key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

/** 按密文里的 key_id 选择当前或上一把主密钥 */
export function masterKeyForVersion(keyId: string, keys: MasterKeySet): MasterKey | null {
  if (keys.current?.keyId === keyId) return keys.current;
  if (keys.previous?.keyId === keyId) return keys.previous;
  return null;
}
