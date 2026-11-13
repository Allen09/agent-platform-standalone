import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { notificationStats } from '@/kernel/notify';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/notifications/stats —— 按渠道/状态统计 + 最近失败列表 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const stats = await notificationStats(tenantId);
  return apiSuccess({
    tenant_id: tenantId,
    by_channel: stats.by_channel,
    totals: stats.totals,
    recent_failures: stats.recent_failures.map((row) => ({
      id: row.id,
      channel: row.channel,
      event_key: row.event_key,
      status: row.status,
      attempts: row.attempts,
      max_attempts: row.max_attempts,
      last_error: row.last_error,
      next_attempt_at: new Date(row.next_attempt_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    })),
  });
}
