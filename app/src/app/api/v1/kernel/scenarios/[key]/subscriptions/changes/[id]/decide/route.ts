import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { decideSubscriptionChange, getSubscriptionChange } from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/scenarios/{key}/subscriptions/changes/{id}/decide
 *
 * body: { decision: 'approved'|'rejected', comment?, expected_version? }
 *
 * 形态 E 闸门：只有 assignee 本人或 admin 能批；
 * 批准后立即应用订阅变更，驳回保持原状；全程写审计。
 * 跨租户变更单一律 403 + 审计（admin 也不能跨租户）。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string; id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { key, id } = await params;
  const tenantId = tenantOf(actor);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  const decision = String(body.decision ?? '');
  if (decision !== 'approved' && decision !== 'rejected') {
    return apiError('decision 必须是 approved 或 rejected');
  }

  const change = await getSubscriptionChange(id);
  if (!change) return apiError('订阅变更单不存在', 404, 404);
  if (change.tenant_id !== tenantId) {
    await createAuditApi({ scenarioKey: change.scenario_key, tenantId }).append({
      category: 'denied',
      action: 'event_subscription.change_cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_event_subscription_change',
      resourceId: id,
      result: 'denied',
      payload: {
        reason: 'cross_tenant_access',
        tenant_id: tenantId,
        target_tenant_id: change.tenant_id,
      },
    });
    return apiError('跨租户审批被拒绝', 403, 403);
  }
  if (change.scenario_key !== key) {
    return apiError('变更单不属于该场景', 404, 404);
  }

  try {
    const result = await decideSubscriptionChange({
      changeId: id,
      tenantId,
      actor: { id: actor.id, role: actor.role },
      decision,
      comment: typeof body.comment === 'string' ? body.comment : null,
      expectedVersion:
        typeof body.expected_version === 'number' ? body.expected_version : undefined,
    });
    return apiSuccess({
      tenant_id: tenantId,
      scenario_key: key,
      change: {
        id: result.change.id,
        event_key: result.change.event_key,
        operation: result.change.operation,
        status: result.change.status,
        approval_version: result.change.approval_version,
        decided_by: result.change.decided_by,
        applied_at: result.change.applied_at
          ? new Date(result.change.applied_at).toISOString()
          : null,
      },
      applied: decision === 'approved',
      declared: result.declared,
      effective: result.effective,
    });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '订阅变更审批失败', 1, 409);
  }
}
