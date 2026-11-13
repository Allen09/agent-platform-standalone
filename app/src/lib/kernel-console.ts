import type { KernelActor } from '@/kernel';

/**
 * 处置面（/kernel 控制台）的共享读模型工具。
 *
 * 这里只做「可见范围」与分页参数处理，不承载内核语义：
 * 实例可见性规则与 GET /api/v1/kernel/instances/{id} 保持一致
 * （admin / 发起人 / 同组织），不新增第二套判定。
 */
export interface PageQuery {
  page: number;
  pageSize: number;
  offset: number;
}

export function parsePage(url: URL, defaultSize = 20, maxSize = 100): PageQuery {
  const rawPage = Number(url.searchParams.get('page') ?? 1);
  const rawSize = Number(url.searchParams.get('page_size') ?? defaultSize);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.trunc(rawPage) : 1;
  const pageSize =
    Number.isFinite(rawSize) && rawSize >= 1
      ? Math.min(Math.trunc(rawSize), maxSize)
      : defaultSize;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function textParam(url: URL, name: string): string | null {
  const value = (url.searchParams.get(name) ?? '').trim();
  return value ? value : null;
}

/**
 * 当前请求所属租户。租户与组织正交：同组织的人可以分属不同租户，
 * 缺省归入 t-default（历史数据与系统身份的默认租户）。
 */
export function tenantOf(actor: {
  tenant_id?: string | null;
  tenantId?: string | null;
  team_id?: string | null;
  teamId?: string | null;
}): string {
  return actor.tenant_id ?? actor.tenantId ?? actor.team_id ?? actor.teamId ?? 't-default';
}

/**
 * 实例可见范围的 SQL 片段。$start 起依次为 tenantId / role / actorId / teamId 四个参数。
 * 租户条件是硬条件，与角色无关：admin 也不能跨租户。
 */
export function instanceVisibilityClause(start: number, alias = 'i'): string {
  return `( ${alias}.tenant_id = $${start} AND ( $${start + 1} = 'admin' OR ${alias}.initiator_user_id = $${start + 2} OR (${alias}.org_unit_id IS NOT NULL AND ${alias}.org_unit_id = $${start + 3}) ) )`;
}

export function instanceVisibilityParams(actor: KernelActor | {
  role: string;
  id: string;
  tenant_id?: string | null;
  tenantId?: string | null;
  team_id: string | null;
}): unknown[] {
  return [
    tenantOf(actor),
    actor.role,
    actor.id,
    'team_id' in actor ? actor.team_id : actor.teamId,
  ];
}

/** 当前用户能否处置该实例（写动作）：与只读可见范围同一口径，viewer 另由角色闸门拦 */
export function canOperateInstance(
  actor: { role: string; id: string; team_id: string | null },
  instance: { initiator_user_id: string | null; org_unit_id: string | null } | null,
): boolean {
  if (actor.role === 'admin') return true;
  if (!instance) return false;
  if (instance.initiator_user_id && instance.initiator_user_id === actor.id) return true;
  return Boolean(
    instance.org_unit_id && actor.team_id && instance.org_unit_id === actor.team_id,
  );
}

/** 配额窗口起点，必须与 kernel/quota 的 windowStart 完全一致 */
export function quotaWindowStart(window: string, now = new Date()): Date {
  if (window === 'day') {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  }
  if (window === 'month') {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }
  return new Date(Date.UTC(1970, 0, 1));
}
