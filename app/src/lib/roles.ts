/**
 * 角色与资源归属的纯逻辑（服务端与前端共用）。
 *
 * 本文件不引入任何 Node/数据库依赖，可安全被打包进客户端组件。
 * 服务端相关查询（requireResourceWrite）见 lib/access.ts。
 */
import type { AssignedRole, AuthUser, UserRole } from './auth';

/** 分配角色白名单（落库值）；support/compliance/quality_admin 为只读角色，仅通过显式权限扩展能力 */
export const ROLE_VALUES = [
  'admin',
  'member',
  'viewer',
  'support',
  'compliance',
  'quality_admin',
] as const satisfies readonly AssignedRole[];

/** 角色值白名单校验（用于 POST/PATCH 用户时拒绝非法角色） */
export function isRole(value: unknown): value is AssignedRole {
  return typeof value === 'string' && (ROLE_VALUES as readonly string[]).includes(value);
}

export const PERMISSIONS = {
  /** 查看同租户内其他用户的会话与消息（跨租户无效；admin 不自动获得） */
  CHAT_SESSION_VIEW_ANY: 'chat.session.view_any',
  /** 质量闭环管理：评测集/回归/闸门/反馈/badcase/导出；不含发布豁免等高危动作 */
  QUALITY_ADMIN: 'quality.admin',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export interface PermissionDefinition {
  key: Permission;
  name: string;
  description: string;
  roles: readonly AssignedRole[];
}

/** 权限目录：角色绑定关系集中在此，管理界面直接复用 */
export const PERMISSION_CATALOG: readonly PermissionDefinition[] = [
  {
    key: PERMISSIONS.CHAT_SESSION_VIEW_ANY,
    name: '查看他人会话',
    description:
      '允许查看同租户内其他用户的会话与消息。仅同租户生效，跨租户一律拒绝；管理员身份不自动获得。',
    roles: ['support', 'compliance'],
  },
  {
    key: PERMISSIONS.QUALITY_ADMIN,
    name: '质量管理',
    description:
      '管理评测集、回归、质量闸门、反馈、badcase 与导出。仅限质量管理员与管理员；发布豁免等高危动作仍只允许管理员。',
    roles: ['admin', 'quality_admin'],
  },
];

export function permissionDefinition(permission: string): PermissionDefinition | null {
  return PERMISSION_CATALOG.find((p) => p.key === permission) ?? null;
}

/** 角色是否被显式授予某权限；未在目录中声明的角色（含 admin）默认没有 */
export function hasPermission(
  role: AssignedRole | string | null | undefined,
  permission: string,
): boolean {
  if (!role) return false;
  return permissionDefinition(permission)?.roles.includes(role as AssignedRole) ?? false;
}

export function permissionsForRole(role: AssignedRole | string | null | undefined): string[] {
  if (!role) return [];
  return PERMISSION_CATALOG.filter((p) => p.roles.includes(role as AssignedRole)).map((p) => p.key);
}

/** 只读角色（含 support/compliance/quality_admin）：既有 route 的写操作守卫统一用该判断 */
export function isReadOnlyRole(role: UserRole | AssignedRole | string | null | undefined): boolean {
  return (
    role === 'viewer' ||
    role === 'support' ||
    role === 'compliance' ||
    role === 'quality_admin'
  );
}

/**
 * 质量闭环管理能力：管理员或质量管理员。
 * 只决定质量域接口是否放行，不授予其它资源的写权限。
 */
export function canManageQuality(
  role: AssignedRole | string | null | undefined,
): boolean {
  return hasPermission(role, PERMISSIONS.QUALITY_ADMIN);
}

/** 写操作的角色门槛：admin / member；viewer 返回 false */
export function canWrite(user: Pick<AuthUser, 'role'> | null | undefined): boolean {
  return !!user && (user.role === 'admin' || user.role === 'member');
}

/**
 * 资源级写权限：admin 恒可写；member 仅可写自己创建的资源；
 * owner 为空（历史数据）时仅 admin 可写，不回退为“谁都能改”。
 */
export function canWriteResource(
  user: Pick<AuthUser, 'id' | 'role'> | null | undefined,
  ownerId: string | null | undefined,
): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'member') return false;
  if (!ownerId) return false;
  return ownerId === user.id;
}

export type InvocationDetailAccess = 'full' | 'masked' | 'denied';

/**
 * 机理模型调用明细的可见级别：
 *  - admin：完整；
 *  - 创建者本人（member/viewer）：完整；
 *  - 其他 member：脱敏；
 *  - 其他 viewer：拒绝。
 */
export function invocationDetailAccess(
  user: Pick<AuthUser, 'id' | 'role'> | null | undefined,
  modelOwnerId: string | null | undefined,
): InvocationDetailAccess {
  if (!user) return 'denied';
  if (user.role === 'admin') return 'full';
  if (modelOwnerId && modelOwnerId === user.id) return 'full';
  if (user.role === 'member') return 'masked';
  return 'denied';
}

/** 脱敏标记对象：调用明细的输入/输出/参数快照统一替换为该标记 */
export const MASKED_PAYLOAD = { masked: true, note: '无权查看他人调用明细，已脱敏' } as const;

/**
 * 对调用记录做脱敏：遮盖 inputs / params_snapshot / outputs（以及混合模型 steps 中的载荷）。
 * 保留 status / latency_ms / created_at 等可观测字段，便于非创建者排查问题。
 */
export function maskInvocationRecord<T extends Record<string, unknown>>(record: T): T {
  const out: Record<string, unknown> = { ...record };
  for (const key of ['inputs', 'params_snapshot', 'outputs']) {
    if (key in out) out[key] = MASKED_PAYLOAD;
  }
  if ('steps' in out) {
    out.steps = Array.isArray(out.steps)
      ? (out.steps as unknown[]).map(() => ({ ...MASKED_PAYLOAD }))
      : MASKED_PAYLOAD;
  }
  return out as T;
}
