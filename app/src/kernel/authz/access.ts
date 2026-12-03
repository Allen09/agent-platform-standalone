/**
 * 资源访问判定（租户 + 主体），供路由与内核共用，避免各接口各写一套口径。
 *
 * 口径：
 *   - 资源不存在或不属于当前租户 → not_found（对外 404，不泄露存在性）
 *   - 角色在 allowRoles（如 admin）或当前用户是所有者 → allow
 *   - 其余同租户主体 → forbidden（对外 403）
 */
export type TenantResourceAccess = 'allow' | 'not_found' | 'forbidden';

export interface AccessActor {
  id: string;
  role: string;
  tenantId: string;
}

export interface AccessResource {
  tenantId: string;
  /** 资源所有者；会话可同时传 user_id 与 created_by */
  ownerUserIds?: Array<string | null | undefined>;
}

export function decideTenantResourceAccess(input: {
  actor: AccessActor;
  resource: AccessResource | null;
  allowRoles?: readonly string[];
}): TenantResourceAccess {
  const { actor, resource, allowRoles = [] } = input;
  if (!resource) return 'not_found';
  if (!actor.tenantId || resource.tenantId !== actor.tenantId) return 'not_found';
  if (allowRoles.includes(actor.role)) return 'allow';
  if ((resource.ownerUserIds ?? []).some((id) => Boolean(id) && id === actor.id)) {
    return 'allow';
  }
  return 'forbidden';
}

export type SessionReadAccess = 'owner' | 'view_any' | 'not_found' | 'forbidden';

/**
 * 会话读取判定：
 *  - 跨租户一律 not_found（即使持有 chat.session.view_any 也不生效）
 *  - 本人会话 → owner
 *  - 同租户他人会话且持有显式权限 → view_any（调用方写 view_any_used 审计）
 *  - 其余 → forbidden（对外仍按 404 拒绝）
 */
export function decideSessionReadAccess(input: {
  actor: AccessActor;
  resource: AccessResource | null;
  canViewAny: boolean;
}): SessionReadAccess {
  const { actor, resource, canViewAny } = input;
  if (!resource) return 'not_found';
  if (!actor.tenantId || resource.tenantId !== actor.tenantId) return 'not_found';
  if ((resource.ownerUserIds ?? []).some((id) => Boolean(id) && id === actor.id)) {
    return 'owner';
  }
  return canViewAny ? 'view_any' : 'forbidden';
}
