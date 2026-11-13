import type { AuthUser } from '@/lib/auth';
import type { PolicyDefinition } from './registry';

/**
 * 策略库的分层授权（平台管理员 / 租户管理员）。
 *
 * 分层口径（本文件即唯一判定点）：
 *   - 平台管理员：`role=admin` 且 `tenant_id` 等于平台租户（PLATFORM_TENANT_ID，默认 t-default）。
 *     可读写全部作用域（global / tenant / scenario / tool）。
 *   - 租户管理员：其余 `role=admin`。只能读写 `scope_type=tenant` 且 `scope_key=本租户` 的定义；
 *     平台级（global / scenario / tool）策略对其**不可见**（最小暴露），读取列表时直接过滤掉。
 *   - 其他角色：无策略库权限（403）。
 *
 * 运行期不受这里影响：`loadPolicyFromDb` 按 tool > scenario > tenant > global 解析，
 * 租户没有自己的策略时会自然回退到平台级 `expense.gate`，所以收窄治理面不会让场景跑不起来。
 */
export const PLATFORM_TENANT_ID = process.env.PLATFORM_TENANT_ID || 't-default';

export type PolicyActorScope =
  | { kind: 'platform'; tenantId: string }
  | { kind: 'tenant'; tenantId: string }
  | { kind: 'denied' };

export function policyActorScope(
  actor: Pick<AuthUser, 'role' | 'tenant_id'> | null | undefined,
): PolicyActorScope {
  if (!actor || actor.role !== 'admin') return { kind: 'denied' };
  const tenantId = actor.tenant_id || 't-default';
  if (tenantId === PLATFORM_TENANT_ID) return { kind: 'platform', tenantId };
  return { kind: 'tenant', tenantId };
}

/** 平台管理员判定（维护面/归档面与策略库共用同一口径） */
export function isPlatformAdmin(
  actor: Pick<AuthUser, 'role' | 'tenant_id'> | null | undefined,
): boolean {
  return policyActorScope(actor).kind === 'platform';
}

export function policyReadable(
  scope: PolicyActorScope,
  definition: Pick<PolicyDefinition, 'scopeType' | 'scopeKey'>,
): boolean {
  if (scope.kind === 'platform') return true;
  if (scope.kind === 'tenant') {
    return definition.scopeType === 'tenant' && definition.scopeKey === scope.tenantId;
  }
  return false;
}

export interface PolicyWriteRequest {
  scopeType?: string | null;
  scopeKey?: string | null;
}

/**
 * 写入/回滚前的目标作用域校验。
 *
 * 租户管理员省略 scope 时默认落到本租户；显式指向其他租户或平台级作用域一律拒绝。
 */
export function resolvePolicyWriteTarget(
  scope: PolicyActorScope,
  request: PolicyWriteRequest,
): { scopeType: 'global' | 'tenant' | 'scenario' | 'tool'; scopeKey: string } | { denied: string } {
  if (scope.kind === 'denied') return { denied: '无策略库写权限' };
  const scopeType = (request.scopeType ?? (scope.kind === 'tenant' ? 'tenant' : 'global')) as
    | 'global'
    | 'tenant'
    | 'scenario'
    | 'tool';
  const scopeKey = request.scopeKey ?? (scopeType === 'tenant' ? scope.tenantId : '*');
  if (scope.kind === 'platform') {
    if (scopeType === 'tenant' && !scopeKey) return { denied: 'tenant 作用域必须声明 scope_key' };
    return { scopeType, scopeKey };
  }
  if (scopeType !== 'tenant') {
    return { denied: '租户管理员只能维护本租户作用域策略' };
  }
  if (scopeKey !== scope.tenantId) {
    return { denied: '跨租户写入被拒绝' };
  }
  return { scopeType, scopeKey };
}
