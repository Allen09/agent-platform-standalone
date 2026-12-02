/**
 * P1.2 安全与隔离：共享类型与错误。
 *
 * 这一层不依赖数据库，便于单元测试与在纯函数场景复用。
 */

export type SecretRefKind = 'env' | 'secret' | 'vault' | 'kms';

export interface ParsedSecretRef {
  kind: SecretRefKind;
  /** env 变量名 / secret key / vault path / kms key id */
  key: string;
  /** 仅 secret: 支持显式版本 */
  version?: number;
  raw: string;
}

/** 凭据引用解析/读取失败的稳定错误；调用方按需转成自己的错误类型 */
export class SecretRefError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'SecretRefError';
    this.code = code;
    this.details = details;
  }
}

export function isSecretRefError(err: unknown): err is SecretRefError {
  return err instanceof SecretRefError;
}

export type SecuritySeverity = 'low' | 'medium' | 'high';

export interface SecurityFinding {
  rule: string;
  severity: SecuritySeverity;
  detail?: string;
}

/** 分级：high 阻断，medium 审计放行，low 仅记录 */
export function worstSeverity(findings: SecurityFinding[]): SecuritySeverity | null {
  if (findings.some((item) => item.severity === 'high')) return 'high';
  if (findings.some((item) => item.severity === 'medium')) return 'medium';
  if (findings.length > 0) return 'low';
  return null;
}
