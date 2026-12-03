import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  RETENTION_RESOURCES,
  listRetentionPolicies,
  setRetentionPolicy,
  type RetentionAction,
  type RetentionResource,
} from '@/kernel/retention';
import { getRetentionSchedulerStatus } from '@/kernel/retention/scheduler';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/retention/policies
 * 本租户的有效保留策略（默认 + 租户覆盖）。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const tenantId = tenantOf(actor);
  const policies = await listRetentionPolicies(tenantId);
  return apiSuccess({
    tenant_id: tenantId,
    resource_types: RETENTION_RESOURCES,
    policies,
    scheduler: getRetentionSchedulerStatus(),
  });
}

/**
 * PUT /api/v1/kernel/retention/policies
 *
 * body: { resource_type, retain_days, action?: 'archive'|'delete', enabled?: boolean }
 *
 * 仅 admin；audit 资源会被强制归一为 archive（删除会断链）。
 */
export async function PUT(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以修改保留策略', 403, 403);

  const tenantId = tenantOf(actor);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  const resourceType = String(body.resource_type ?? '') as RetentionResource;
  const retainDays = Number(body.retain_days);
  const action =
    body.action === undefined ? undefined : (String(body.action) as RetentionAction);
  const enabled = body.enabled === undefined ? undefined : Boolean(body.enabled);

  try {
    const policy = await setRetentionPolicy({
      tenantId,
      resourceType,
      retainDays,
      action,
      enabled,
      actorId: actor.id,
    });
    await createAuditApi({ scenarioKey: 'kernel.retention', tenantId }).append({
      category: 'state_changed',
      action: 'retention.policy_updated',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_retention_policy',
      resourceId: `${tenantId}:${policy.resource_type}`,
      payload: {
        resource_type: policy.resource_type,
        retain_days: policy.retain_days,
        action: policy.action,
        enabled: policy.enabled,
      },
    });
    return apiSuccess({ tenant_id: tenantId, policy });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '保留策略更新失败', 1, 400);
  }
}
