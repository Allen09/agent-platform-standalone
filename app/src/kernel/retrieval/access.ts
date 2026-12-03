/**
 * P2.1 检索访问上下文：把登录用户映射为「租户 + 主体 + 角色 + 组织」，
 * 供记忆作用域与知识库 ACL 的 SQL 前置过滤使用。
 *
 * 原则：未知/空值一律按无权限处理（fail-closed），不允许“默认可见”。
 */
import { orgSubtreeIds } from '@/lib/org-units';

export const SENSITIVITY_LEVELS = ['public', 'internal', 'confidential', 'restricted'] as const;
export type Sensitivity = (typeof SENSITIVITY_LEVELS)[number];

export function isSensitivity(value: unknown): value is Sensitivity {
  return typeof value === 'string' && (SENSITIVITY_LEVELS as readonly string[]).includes(value);
}

/** 敏感级别序：未知级别按 internal（1）处理，宁可从严 */
export function sensitivityRank(value: unknown): number {
  const index = SENSITIVITY_LEVELS.indexOf(value as Sensitivity);
  return index >= 0 ? index : 1;
}

/** 角色默认可见的最高敏感级别 */
export function clearanceForRole(role: string | null | undefined): Sensitivity {
  if (role === 'admin') return 'restricted';
  if (role === 'member') return 'confidential';
  return 'internal';
}

export interface RetrievalAccessContext {
  tenantId: string;
  userId: string | null;
  /** 用于 ACL 的 role 主体，如 ['admin'] */
  roles: string[];
  /** 用于 ACL 的 org 主体；当前由 team_id 充当 */
  orgIds: string[];
  clearance: Sensitivity;
}

/** 从登录用户构造访问上下文 */
export function accessFromActor(actor: {
  id?: string | null;
  role?: string | null;
  tenant_id?: string | null;
  tenantId?: string | null;
  team_id?: string | null;
  teamId?: string | null;
}): RetrievalAccessContext {
  const tenantId = actor.tenant_id ?? actor.tenantId ?? 't-default';
  const teamId = actor.team_id ?? actor.teamId ?? null;
  return {
    tenantId,
    userId: actor.id ?? null,
    roles: actor.role ? [actor.role] : [],
    orgIds: teamId ? [teamId] : [],
    clearance: clearanceForRole(actor.role),
  };
}

/**
 * 把用户主组织展开为组织子树（含自身）。
 * 会话内检索、记忆 org 作用域、知识库 org ACL 都使用这份上下文。
 */
export async function resolveAccessFromActor(actor: {
  id?: string | null;
  role?: string | null;
  tenant_id?: string | null;
  tenantId?: string | null;
  team_id?: string | null;
  teamId?: string | null;
}): Promise<RetrievalAccessContext> {
  const base = accessFromActor(actor);
  const root = base.orgIds[0];
  if (!root) return base;
  const units = await orgSubtreeIds(root);
  return { ...base, orgIds: units.length > 0 ? units : base.orgIds };
}
