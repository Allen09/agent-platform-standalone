import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { maskResponse } from '@/kernel/masking';
import { parsePage, textParam, tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/retention/archive?resource_type=instances&page=1
 *
 * 归档区查询（同时作为导出视图）：只返回本租户的归档数据，并按脱敏规则掩码。
 * 导出行为与查询共用同一条 `maskResponse` 通道，避免“新增导出接口漏脱敏”。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const resourceType = textParam(url, 'resource_type');

  const [list, total] = await Promise.all([
    queryDb<{
      id: string;
      resource_type: string;
      source_id: string;
      payload: Record<string, unknown>;
      archived_at: Date | string;
    }>(
      `SELECT id, resource_type, source_id, payload, archived_at
       FROM kernel_retention_archive
       WHERE tenant_id = $1 AND ($2::text IS NULL OR resource_type = $2)
       ORDER BY archived_at DESC
       LIMIT $3 OFFSET $4`,
      [tenantId, resourceType, pageSize, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total FROM kernel_retention_archive
       WHERE tenant_id = $1 AND ($2::text IS NULL OR resource_type = $2)`,
      [tenantId, resourceType],
    ),
  ]);

  const data = {
    tenant_id: tenantId,
    resource_type: resourceType,
    items: list.rows.map((row) => ({
      id: row.id,
      resource_type: row.resource_type,
      source_id: row.source_id,
      payload: row.payload ?? {},
      archived_at: new Date(row.archived_at).toISOString(),
    })),
    total: Number(total.rows[0]?.total ?? 0),
    page,
    page_size: pageSize,
  };
  const masked = await maskResponse({
    tenantId,
    data,
    endpoint: 'GET /api/v1/kernel/retention/archive',
    actor: { id: actor.id, role: actor.role },
  });
  return apiSuccess(masked);
}
