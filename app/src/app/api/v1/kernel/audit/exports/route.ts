import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { listAuditExports } from '@/kernel/audit/export';
import { parsePage, tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/audit/exports —— 本租户导出记录（谁、区间、行数、内容哈希） */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const { items, total } = await listAuditExports(tenantId, { limit: pageSize, offset });

  return apiSuccess({
    tenant_id: tenantId,
    items: items.map((row) => ({
      id: row.id,
      format: row.format,
      from_seq: Number(row.from_seq),
      to_seq: Number(row.to_seq),
      row_count: Number(row.row_count),
      first_prev_hash: row.first_prev_hash,
      last_head_hash: row.last_head_hash,
      content_sha256: row.content_sha256,
      requested_by: row.requested_by,
      created_at: new Date(row.created_at).toISOString(),
    })),
    total,
    page,
    page_size: pageSize,
  });
}
