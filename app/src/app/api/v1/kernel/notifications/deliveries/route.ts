import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { listDeliveries } from '@/kernel/notify';
import { parsePage, textParam, tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/notifications/deliveries?status=&channel= —— 本租户投递状态 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const { items, total } = await listDeliveries(tenantId, {
    status: textParam(url, 'status'),
    channel: textParam(url, 'channel'),
    limit: pageSize,
    offset,
  });

  return apiSuccess({
    tenant_id: tenantId,
    items: items.map((row) => ({
      id: row.id,
      channel: row.channel,
      channel_id: row.channel_id,
      event_key: row.event_key,
      title: row.title,
      status: row.status,
      attempts: row.attempts,
      max_attempts: row.max_attempts,
      last_error: row.last_error,
      next_attempt_at: new Date(row.next_attempt_at).toISOString(),
      response_status: row.response_status,
      delivered_at: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    })),
    total,
    page,
    page_size: pageSize,
  });
}
