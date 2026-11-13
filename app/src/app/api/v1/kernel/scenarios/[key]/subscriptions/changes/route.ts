import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { listSubscriptionChanges } from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/scenarios/{key}/subscriptions/changes?status=pending
 *
 * 订阅变更单列表（严格本租户）。admin 可看待全部状态，普通用户只看自己提交的。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { key } = await params;
  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const requestedTenant = (url.searchParams.get('tenant_id') ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    return apiError('不能查看其它租户的订阅变更', 403, 403);
  }

  const status = (url.searchParams.get('status') ?? '').trim() || null;
  const rows = await listSubscriptionChanges({ tenantId, scenarioKey: key, status });
  const visible = actor.role === 'admin' ? rows : rows.filter((row) => row.requested_by === actor.id);

  return apiSuccess({
    tenant_id: tenantId,
    scenario_key: key,
    items: visible.map((row) => ({
      id: row.id,
      event_key: row.event_key,
      operation: row.operation,
      enabled: row.enabled,
      status: row.status,
      approval_version: row.approval_version,
      requested_by: row.requested_by,
      requested_at: iso(row.requested_at),
      assignee_user_id: row.assignee_user_id,
      decided_by: row.decided_by,
      decided_at: iso(row.decided_at),
      decision_comment: row.decision_comment,
      applied_at: iso(row.applied_at),
      emergency: row.emergency,
      reason: row.reason,
    })),
  });
}
