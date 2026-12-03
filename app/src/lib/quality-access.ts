/**
 * 质量闭环接口的角色能力守卫（服务端）。
 *
 * 质量域（评测集/回归/闸门/反馈/badcase/导出）由 admin 或独立角色 quality_admin 放行；
 * 其它角色一律拒绝，并在拒绝时写 permission.denied 审计。
 * 发布豁免等高危动作不在本守卫范围内，仍只允许 admin。
 */
import type { AuthUser } from './auth';
import { AUDIT, recordAudit, type AuditInput } from './audit';
import { apiError } from './db';
import { canManageQuality, PERMISSIONS } from './roles';

type QualityActor = Pick<AuthUser, 'id' | 'email' | 'role' | 'assigned_role'>;

function requestPath(request?: Request | null): string {
  if (!request) return '';
  try {
    return new URL(request.url).pathname;
  } catch {
    return '';
  }
}

/** 当前账号是否具备质量管理能力（admin 或 quality_admin） */
export function hasQualityAccess(
  actor: Pick<AuthUser, 'role' | 'assigned_role'> | null | undefined,
): boolean {
  if (!actor) return false;
  return canManageQuality(actor.assigned_role ?? actor.role);
}

/** 构造“无质量管理角色”的拒绝审计事件（纯函数，便于单测） */
export function buildQualityDeniedAudit(
  actor: QualityActor,
  request?: Request | null,
): AuditInput {
  const path = requestPath(request);
  return {
    action: AUDIT.PERMISSION_DENIED,
    actor: {
      id: actor.id,
      email: actor.email,
      role: actor.assigned_role ?? actor.role,
    },
    request,
    resourceType: 'api',
    resourceId: path || null,
    result: 'failure',
    detail: {
      reason: 'quality_role_required',
      required_permission: PERMISSIONS.QUALITY_ADMIN,
      assigned_role: actor.assigned_role ?? actor.role,
      method: request?.method ?? null,
      path: path || null,
    },
    errorMsg: '需要质量管理员角色',
  };
}

/**
 * 质量域写/读守卫：具备能力返回 null；否则写审计并返回可直接 return 的 403。
 * `audit` 允许测试注入，生产默认走 recordAudit。
 */
export async function requireQualityAccess(
  actor: QualityActor,
  request?: Request | null,
  audit: (input: AuditInput) => Promise<void> = recordAudit,
): Promise<Response | null> {
  if (hasQualityAccess(actor)) return null;
  await audit(buildQualityDeniedAudit(actor, request));
  return apiError('需要质量管理员角色（admin / quality_admin）', 403, 403);
}
