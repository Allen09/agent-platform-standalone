import { queryDb } from '@/lib/db';
import { KernelError } from '../errors';
import { newId } from '../util';

/**
 * 法律保留（legal hold）。
 *
 * - scope_type='tenant'：整个租户冻结，保留策略不得删除或归档任何资源；
 * - scope_type='resource'：只冻结指定资源（resource_type + resource_id）。
 *
 * 保留策略（retention）在执行前必须查询本模块；hold 本身按租户隔离，
 * 放置/解除只允许本租户管理员，跨租户一律 403 并留审计（由路由层负责）。
 */

export type LegalHoldScope = 'tenant' | 'resource';

export interface LegalHoldRow {
  id: string;
  tenant_id: string;
  scope_type: LegalHoldScope;
  resource_type: string | null;
  resource_id: string | null;
  reason: string;
  placed_by: string;
  placed_at: Date | string;
  released_by: string | null;
  released_at: Date | string | null;
}

const COLUMNS = `id, tenant_id, scope_type, resource_type, resource_id, reason,
  placed_by, placed_at, released_by, released_at`;

export async function listLegalHolds(
  tenantId: string,
  opts: { activeOnly?: boolean } = {},
): Promise<LegalHoldRow[]> {
  const { rows } = await queryDb<LegalHoldRow>(
    `SELECT ${COLUMNS} FROM kernel_legal_holds
     WHERE tenant_id = $1 AND ($2::boolean = FALSE OR released_at IS NULL)
     ORDER BY placed_at DESC, id DESC`,
    [tenantId, opts.activeOnly === true],
  );
  return rows;
}

export async function placeLegalHold(input: {
  tenantId: string;
  scopeType: LegalHoldScope;
  resourceType?: string | null;
  resourceId?: string | null;
  reason: string;
  actorId: string;
}): Promise<LegalHoldRow> {
  const reason = input.reason.trim();
  if (!reason) {
    throw new KernelError('MANIFEST_INVALID', '法律保留必须填写原因');
  }
  if (input.scopeType !== 'tenant' && input.scopeType !== 'resource') {
    throw new KernelError('MANIFEST_INVALID', 'scope_type 必须是 tenant 或 resource');
  }
  const resourceType = input.scopeType === 'resource' ? (input.resourceType ?? '').trim() : null;
  const resourceId = input.scopeType === 'resource' ? (input.resourceId ?? '').trim() : null;
  if (input.scopeType === 'resource' && (!resourceType || !resourceId)) {
    throw new KernelError('MANIFEST_INVALID', '资源级法律保留必须提供 resource_type 与 resource_id');
  }

  const existing = await queryDb<LegalHoldRow>(
    `SELECT ${COLUMNS} FROM kernel_legal_holds
     WHERE tenant_id = $1 AND released_at IS NULL AND scope_type = $2
       AND resource_type IS NOT DISTINCT FROM $3 AND resource_id IS NOT DISTINCT FROM $4
     ORDER BY placed_at DESC LIMIT 1`,
    [input.tenantId, input.scopeType, resourceType, resourceId],
  );
  if (existing.rows[0]) return existing.rows[0];

  const { rows } = await queryDb<LegalHoldRow>(
    `INSERT INTO kernel_legal_holds
       (id, tenant_id, scope_type, resource_type, resource_id, reason, placed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING ${COLUMNS}`,
    [newId('khl'), input.tenantId, input.scopeType, resourceType, resourceId, reason, input.actorId],
  );
  return rows[0];
}

export async function releaseLegalHold(input: {
  tenantId: string;
  id: string;
  actorId: string;
}): Promise<LegalHoldRow> {
  const { rows } = await queryDb<LegalHoldRow>(
    `UPDATE kernel_legal_holds
     SET released_at = NOW(), released_by = $3
     WHERE id = $1 AND tenant_id = $2 AND released_at IS NULL
     RETURNING ${COLUMNS}`,
    [input.id, input.tenantId, input.actorId],
  );
  if (!rows[0]) {
    throw new KernelError('LEGAL_HOLD_NOT_FOUND', '法律保留不存在或已解除', {
      details: { holdId: input.id, tenantId: input.tenantId },
    });
  }
  return rows[0];
}

/** 租户级冻结是否存在 */
export async function tenantHoldActive(tenantId: string): Promise<boolean> {
  const { rows } = await queryDb<{ n: string }>(
    `SELECT COUNT(*) AS n FROM kernel_legal_holds
     WHERE tenant_id = $1 AND scope_type = 'tenant' AND released_at IS NULL`,
    [tenantId],
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

/** 某类资源上处于 hold 的资源 id 列表（用于保留策略过滤） */
export async function activeResourceHoldIds(
  tenantId: string,
  resourceType: string,
): Promise<string[]> {
  const { rows } = await queryDb<{ resource_id: string }>(
    `SELECT resource_id FROM kernel_legal_holds
     WHERE tenant_id = $1 AND scope_type = 'resource' AND released_at IS NULL
       AND resource_type = $2 AND resource_id IS NOT NULL`,
    [tenantId, resourceType],
  );
  return rows.map((row) => row.resource_id);
}

/** 单资源是否被冻结（租户级冻结也算） */
export async function isResourceHeld(
  tenantId: string,
  resourceType: string,
  resourceId: string,
): Promise<boolean> {
  if (await tenantHoldActive(tenantId)) return true;
  const { rows } = await queryDb<{ n: string }>(
    `SELECT COUNT(*) AS n FROM kernel_legal_holds
     WHERE tenant_id = $1 AND scope_type = 'resource' AND released_at IS NULL
       AND resource_type = $2 AND resource_id = $3`,
    [tenantId, resourceType, resourceId],
  );
  return Number(rows[0]?.n ?? 0) > 0;
}
