/**
 * runtime 鉴权与脱敏。
 *
 * 规则（安全底线）：
 * - `auth_ref` 统一交给内核 `resolveSecretRef()`：支持 `env:NAME` / `secret:KEY[@N]`；
 * - 任何明文密钥写法（直接 token、`plain:`）一律拒绝；
 * - 解析出的值只进入请求头，不写日志、不写响应、不写调用记录。
 */
import { isSecretRefError, resolveSecretRef } from '@/kernel/security';
import { RuntimeCallError, SUPPORTED_AUTH_TYPES } from './types';

export interface ResolvedAuth {
  headers: Record<string, string>;
  /** 用于脱敏的敏感值（不会外传） */
  secrets: string[];
}

export async function resolveAuthHeaders(
  authType: string | null | undefined,
  authRef: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: { tenantId?: string; purpose?: string } = {},
): Promise<ResolvedAuth> {
  const type = String(authType || 'none').toLowerCase();
  if (type === 'none' || !type) return { headers: {}, secrets: [] };

  if (!authRef || !authRef.trim()) {
    throw new RuntimeCallError('AUTH_REF_UNRESOLVED', '鉴权类型需要 auth_ref 配置，但当前为空');
  }

  if (type === 'mtls') {
    throw new RuntimeCallError(
      'AUTH_UNSUPPORTED',
      'mtls 鉴权暂未实现（本期仅支持 none/bearer/basic/apikey），如目标服务强制双向 TLS 请先通过网关或 REST 代理接入',
    );
  }

  let secret: string;
  try {
    const value = await resolveSecretRef(authRef, {
      env,
      tenantId: options.tenantId,
      purpose: options.purpose ?? 'runtime.auth',
    });
    if (value === null) {
      throw new RuntimeCallError('AUTH_REF_UNRESOLVED', '鉴权类型需要 auth_ref 配置，但当前为空');
    }
    secret = value;
  } catch (err) {
    if (err instanceof RuntimeCallError) throw err;
    if (isSecretRefError(err)) throw new RuntimeCallError('AUTH_REF_UNRESOLVED', err.message);
    throw err;
  }

  if (type === 'bearer') {
    return { headers: { Authorization: `Bearer ${secret}` }, secrets: [secret] };
  }
  if (type === 'apikey') {
    return { headers: { 'X-API-Key': secret }, secrets: [secret] };
  }
  if (type === 'basic') {
    const encoded = `Basic ${Buffer.from(secret, 'utf8').toString('base64')}`;
    return { headers: { Authorization: encoded }, secrets: [secret, encoded] };
  }

  throw new RuntimeCallError(
    'AUTH_UNSUPPORTED',
    `未知鉴权类型：${type}（支持 ${SUPPORTED_AUTH_TYPES.join('/')}，mtls 暂未实现）`,
  );
}

const SENSITIVE_KEY_PATTERN = /^(authorization|proxy-authorization|api[-_]?key|x-api-key|token|access[-_]?token|secret|password|cookie|set-cookie)$/i;

/** 递归脱敏：敏感键整值替换，字符串中的已解析密钥也替换 */
export function sanitizeValue(value: unknown, secrets: string[] = [], depth = 0): unknown {
  if (depth > 8) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return maskText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secrets, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '***';
      } else {
        out[key] = sanitizeValue(item, secrets, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function maskText(text: string, secrets: string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('***');
  }
  return out;
}

/** 生成用于落库的脱敏原文（截断，避免大对象撑爆记录） */
export function sanitizeRawResponse(raw: unknown, secrets: string[] = [], maxLength = 4000): string {
  let text: string;
  if (typeof raw === 'string') {
    text = maskText(raw, secrets);
  } else {
    try {
      text = JSON.stringify(sanitizeValue(raw, secrets));
    } catch {
      text = String(raw);
    }
  }
  return text.length > maxLength ? `${text.slice(0, maxLength)}…[truncated]` : text;
}

/** 请求头脱敏视图（仅用于日志/审计） */
export function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_KEY_PATTERN.test(key) ? '***' : value;
  }
  return out;
}
