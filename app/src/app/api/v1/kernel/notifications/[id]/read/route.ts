import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/notifications/{id}/read
 *
 * 标记自己的通知为已读。租户 + 用户双重条件，越权访问返回 404（不泄露存在性）。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { id } = await params;
  const { rows } = await queryDb<{ id: string; read_at: Date | string | null }>(
    `UPDATE kernel_notifications
     SET read_at = COALESCE(read_at, NOW())
     WHERE id = $1 AND tenant_id = $2 AND user_id = $3
     RETURNING id, read_at`,
    [id, tenantOf(actor), actor.id],
  );
  if (!rows[0]) return apiError('通知不存在', 404, 404);
  return apiSuccess({
    id: rows[0].id,
    read_at: rows[0].read_at ? new Date(rows[0].read_at).toISOString() : null,
  });
}
