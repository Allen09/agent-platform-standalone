import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { getDelivery, resendDelivery } from '@/kernel/notify';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/notifications/deliveries/{id}/resend
 *
 * 人工重发死信：仅 failed / dead 可重发；重置尝试次数并立即到期。
 * 记录存在但不属于本租户 → 403 + 审计。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以重发通知', 403, 403);

  const tenantId = tenantOf(actor);
  const { id } = await params;
  const audit = createAuditApi({ scenarioKey: 'kernel.notify', tenantId });

  const existing = await getDelivery(id, tenantId);
  if (!existing) {
    return apiError('投递记录不存在', 404, 404);
  }

  try {
    const row = await resendDelivery({ id, tenantId });
    await audit.append({
      category: 'manual_intervention',
      action: 'notification.delivery_resent',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_notification_delivery',
      resourceId: id,
      payload: {
        tenant_id: tenantId,
        delivery_id: id,
        channel: row.channel,
        event_key: row.event_key,
        previous_status: existing.status,
        previous_attempts: existing.attempts,
        previous_error: existing.last_error,
      },
    });
    return apiSuccess({
      tenant_id: tenantId,
      delivery: {
        id: row.id,
        status: row.status,
        attempts: row.attempts,
        event_key: row.event_key,
        channel: row.channel,
      },
    });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '重发失败', 1, 409);
  }
}
