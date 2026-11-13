import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { listTenantArchives } from '@/kernel/audit/archives';
import { parsePage, tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/audit/archives —— 本租户归档区间清单（含首尾哈希） */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const { items, total } = await listTenantArchives(tenantId, { limit: pageSize, offset });

  return apiSuccess({
    tenant_id: tenantId,
    items: items.map((row) => ({
      id: row.id,
      from_seq: Number(row.from_seq),
      to_seq: Number(row.to_seq),
      row_count: Number(row.row_count),
      first_prev_hash: row.first_prev_hash,
      first_hash: row.first_hash,
      last_hash: row.last_hash,
      created_at: new Date(row.created_at).toISOString(),
    })),
    total,
    page,
    page_size: pageSize,
  });
}
