import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { parsePage, tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/retention/audit-archives
 *
 * 审计归档清单：区间、行数、首尾 hash。审计账本本身 append-only 不删除，
 * 这份清单用于向外部审计方证明「归档动作保留了校验所需信息」。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);

  const [list, total] = await Promise.all([
    queryDb<{
      id: string;
      from_seq: string | number;
      to_seq: string | number;
      row_count: number;
      first_prev_hash: string | null;
      first_hash: string | null;
      last_hash: string | null;
      created_at: Date | string;
    }>(
      `SELECT id, from_seq, to_seq, row_count, first_prev_hash, first_hash, last_hash, created_at
       FROM kernel_audit_archives
       WHERE tenant_id = $1
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [tenantId, pageSize, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total FROM kernel_audit_archives WHERE tenant_id = $1`,
      [tenantId],
    ),
  ]);

  return apiSuccess({
    tenant_id: tenantId,
    items: list.rows.map((row) => ({
      id: row.id,
      from_seq: Number(row.from_seq),
      to_seq: Number(row.to_seq),
      row_count: Number(row.row_count),
      first_prev_hash: row.first_prev_hash,
      first_hash: row.first_hash,
      last_hash: row.last_hash,
      created_at: new Date(row.created_at).toISOString(),
    })),
    total: Number(total.rows[0]?.total ?? 0),
    page,
    page_size: pageSize,
  });
}
