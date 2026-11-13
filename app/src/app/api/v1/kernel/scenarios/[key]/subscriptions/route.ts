import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  EVENT_KEY_PATTERN,
  getSubscriptionApprovalSetting,
  listSubscriptionChanges,
  resolveEffectiveSubscriptions,
  submitSubscriptionChange,
} from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/scenarios/{key}/subscriptions
 *
 * 当前租户在该场景上的事件订阅视图：
 *   - declared：场景包声明的默认订阅（发版决定）；
 *   - overrides：本租户的增订 / 退订记录；
 *   - effective：运行期实际生效的订阅集合（外部事件只有命中它才会被接收）。
 *
 * 租户条件来自登录身份，不接受 query 覆盖。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  await ensureKernelBooted();
  const { key } = await params;
  const tenantId = tenantOf(actor);

  const url = new URL(request.url);
  const requestedTenant = (url.searchParams.get('tenant_id') ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    const audit = createAuditApi({ scenarioKey: key, tenantId });
    await audit.append({
      category: 'denied',
      action: 'event_subscription.cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_event_subscription',
      resourceId: key,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: requestedTenant, operation: 'list' },
    });
    return apiError('不能查看其它租户的事件订阅', 403, 403);
  }

  const resolution = await resolveEffectiveSubscriptions({ scenarioKey: key, tenantId });
  const [pending, approval] = await Promise.all([
    listSubscriptionChanges({ tenantId, scenarioKey: key, status: 'pending', limit: 50 }),
    getSubscriptionApprovalSetting(tenantId),
  ]);

  return apiSuccess({
    tenant_id: tenantId,
    scenario_key: key,
    declared: resolution.declared,
    overrides: resolution.overrides.map((row) => ({
      event_key: row.event_key,
      enabled: row.enabled,
      updated_by: row.updated_by,
      updated_at: iso(row.updated_at),
    })),
    effective: resolution.effective,
    pending_changes: pending.map((row) => ({
      id: row.id,
      event_key: row.event_key,
      operation: row.operation,
      enabled: row.enabled,
      status: row.status,
      approval_version: row.approval_version,
      requested_by: row.requested_by,
      requested_at: iso(row.requested_at),
      assignee_user_id: row.assignee_user_id,
      emergency: row.emergency,
    })),
    approval: {
      emergency_enabled: approval.emergency_enabled,
      approver_user_id: approval.approver_user_id,
    },
  });
}

/**
 * POST /api/v1/kernel/scenarios/{key}/subscriptions
 *
 * body: { event_key: string, enabled?: boolean, tenant_id?: string }
 *
 * 新增或覆盖一个订阅（enabled 缺省为 true）。仅 admin，只能操作本租户：
 * tenant_id 显式传入且不等于登录租户 → 403 + 审计（admin 也不能跨租户）。
 * 写入后形态 D 下一次执行即按新集合判定，不需要重建或重启。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const { key } = await params;
  const audit = createAuditApi({ scenarioKey: key, tenantId });

  let body: {
    event_key?: unknown;
    enabled?: unknown;
    tenant_id?: unknown;
    emergency?: unknown;
    reason?: unknown;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  if (body.tenant_id !== undefined && String(body.tenant_id) !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'event_subscription.cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_event_subscription',
      resourceId: key,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: body.tenant_id },
    });
    return apiError('不能操作其它租户的事件订阅', 403, 403);
  }

  if (actor.role !== 'admin') return apiError('只有管理员可以变更事件订阅', 403, 403);

  const eventKey = String(body.event_key ?? '').trim();
  if (!EVENT_KEY_PATTERN.test(eventKey)) {
    return apiError('event_key 必须形如 invoice.received（小写、点分段）');
  }
  const enabled = body.enabled === undefined ? true : body.enabled;
  if (typeof enabled !== 'boolean') return apiError('enabled 必须是布尔值');

  try {
    const submitted = await submitSubscriptionChange({
      tenantId,
      scenarioKey: key,
      eventKey,
      operation: 'upsert',
      enabled,
      requestedBy: actor.id,
      actorRole: actor.role,
      emergency: body.emergency === true,
      reason: typeof body.reason === 'string' ? body.reason : null,
    });
    return Response.json(
      {
        code: 0,
        msg: submitted.applied ? 'success' : 'accepted',
        data: {
          tenant_id: tenantId,
          scenario_key: key,
          event_key: eventKey,
          enabled,
          applied: submitted.applied,
          emergency: submitted.change.emergency,
          change: {
            id: submitted.change.id,
            status: submitted.change.status,
            approval_version: submitted.change.approval_version,
            assignee_user_id: submitted.change.assignee_user_id,
            requested_at: iso(submitted.change.requested_at),
          },
          declared: submitted.declared,
          effective: submitted.effective,
        },
      },
      { status: submitted.applied ? 200 : 202 },
    );
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '订阅变更提交失败', 1, 403);
  }
}
