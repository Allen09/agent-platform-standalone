import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  listChannels,
  upsertChannel,
  NOTIFICATION_EVENTS,
  type NotificationChannelRow,
} from '@/kernel/notify';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

function toView(row: NotificationChannelRow) {
  return {
    id: row.id,
    channel: row.channel,
    endpoint: row.endpoint,
    credential_ref: row.credential_ref,
    events: row.events,
    enabled: row.enabled,
    max_attempts: row.max_attempts,
    backoff_ms: row.backoff_ms,
    updated_by: row.updated_by,
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** GET /api/v1/kernel/notifications/channels —— 本租户渠道配置 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const tenantId = tenantOf(actor);
  const rows = await listChannels(tenantId);
  return apiSuccess({
    tenant_id: tenantId,
    events: NOTIFICATION_EVENTS,
    items: rows.map(toView),
  });
}

/**
 * PUT /api/v1/kernel/notifications/channels
 *
 * body: { channel:'webhook'|'email', endpoint, credential_ref?, events?, enabled?,
 *         max_attempts?, backoff_ms? }
 *
 * 凭据只接受 env:NAME 引用；明文凭据直接 400。仅管理员。
 */
export async function PUT(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以配置通知渠道', 403, 403);

  const tenantId = tenantOf(actor);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const requestedTenant = String(body.tenant_id ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    await createAuditApi({ scenarioKey: 'kernel.notify', tenantId }).append({
      category: 'denied',
      action: 'notification.channel_cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_notification_channel',
      resourceId: requestedTenant,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: requestedTenant },
    });
    return apiError('不能配置其它租户的通知渠道', 403, 403);
  }

  try {
    const row = await upsertChannel({
      tenantId,
      channel: String(body.channel ?? ''),
      endpoint: String(body.endpoint ?? ''),
      credentialRef: body.credential_ref === undefined ? null : String(body.credential_ref),
      events: Array.isArray(body.events) ? body.events.map((item) => String(item)) : [],
      enabled: body.enabled === undefined ? true : Boolean(body.enabled),
      maxAttempts: body.max_attempts === undefined ? undefined : Number(body.max_attempts),
      backoffMs: body.backoff_ms === undefined ? undefined : Number(body.backoff_ms),
      actorId: actor.id,
    });
    await createAuditApi({ scenarioKey: 'kernel.notify', tenantId }).append({
      category: 'state_changed',
      action: 'notification.channel_upserted',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_notification_channel',
      resourceId: row.id,
      payload: {
        tenant_id: tenantId,
        channel: row.channel,
        endpoint: row.endpoint,
        credential_ref: row.credential_ref,
        events: row.events,
        enabled: row.enabled,
        max_attempts: row.max_attempts,
        backoff_ms: row.backoff_ms,
      },
    });
    return apiSuccess({ tenant_id: tenantId, channel: toView(row) });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '配置通知渠道失败', 1, 400);
  }
}
