/**
 * 角色与资源归属的纯逻辑（服务端与前端共用）。
 *
 * 本文件不引入任何 Node/数据库依赖，可安全被打包进客户端组件。
 * 服务端相关查询（requireResourceWrite）见 lib/access.ts。
 */
import type { AuthUser, UserRole } from './auth';

export const ROLE_VALUES = ['admin', 'member', 'viewer'] as const satisfies readonly UserRole[];

/** 角色值白名单校验（用于 POST/PATCH 用户时拒绝非法角色） */
export function isRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (ROLE_VALUES as readonly string[]).includes(value);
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
