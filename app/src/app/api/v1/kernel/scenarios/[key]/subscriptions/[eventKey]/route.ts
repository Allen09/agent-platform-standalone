import { getCurrentUser } from '@/lib/auth';
import { apiError } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  EVENT_KEY_PATTERN,
  submitSubscriptionChange,
} from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

interface SubscriptionBody {
  enabled?: unknown;
  tenant_id?: unknown;
  emergency?: unknown;
  reason?: unknown;
}

async function readBody(request: Request): Promise<SubscriptionBody | null> {
  try {
    return (await request.json()) as SubscriptionBody;
  } catch {
    return null;
  }
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * PATCH /api/v1/kernel/scenarios/{key}/subscriptions/{eventKey}
 *
 * body: { enabled: boolean, tenant_id?: string, emergency?: boolean, reason?: string }
 *
 * 订阅变更不再直接生效：先写 pending 变更单（形态 E 审批闸门），
 * 批准后才落到 kernel_event_subscriptions。紧急通道需租户显式开启，且单独审计。
 * 仅 admin；显式传入别的 tenant_id → 403 + 审计拒绝。
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ key: string; eventKey: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { key, eventKey: rawEventKey } = await params;
  const eventKey = decodeURIComponent(rawEventKey);
  const tenantId = tenantOf(actor);
  const audit = createAuditApi({ scenarioKey: key, tenantId });

  const body = await readBody(request);
  if (!body) return apiError('请求体必须是 JSON');

  if (body.tenant_id !== undefined && String(body.tenant_id) !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'event_subscription.cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_event_subscription',
      resourceId: `${key}:${eventKey}`,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: body.tenant_id },
    });
    return apiError('不能操作其它租户的事件订阅', 403, 403);
  }

  if (actor.role !== 'admin') return apiError('只有管理员可以变更事件订阅', 403, 403);
  if (!EVENT_KEY_PATTERN.test(eventKey)) return apiError('event_key 不合法');
  if (typeof body.enabled !== 'boolean') return apiError('enabled 必须是布尔值');

  try {
    const submitted = await submitSubscriptionChange({
      tenantId,
      scenarioKey: key,
      eventKey,
      operation: 'upsert',
      enabled: body.enabled,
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
          enabled: body.enabled,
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

/**
 * DELETE /api/v1/kernel/scenarios/{key}/subscriptions/{eventKey}
 *
 * 删除租户级覆盖同样是审批变更（operation=delete）：
 * 批准后回落到场景包默认订阅，不是「永久退订」；永久退订请提交 enabled=false。
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ key: string; eventKey: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { key, eventKey: rawEventKey } = await params;
  const eventKey = decodeURIComponent(rawEventKey);
  const tenantId = tenantOf(actor);
  const audit = createAuditApi({ scenarioKey: key, tenantId });

  const url = new URL(request.url);
  const requestedTenant = (url.searchParams.get('tenant_id') ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'event_subscription.cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_event_subscription',
      resourceId: `${key}:${eventKey}`,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: requestedTenant },
    });
    return apiError('不能操作其它租户的事件订阅', 403, 403);
  }

  if (actor.role !== 'admin') return apiError('只有管理员可以变更事件订阅', 403, 403);
  if (!EVENT_KEY_PATTERN.test(eventKey)) return apiError('event_key 不合法');

  const emergency = url.searchParams.get('emergency') === 'true';
  const reason = (url.searchParams.get('reason') ?? '').trim() || null;

  try {
    const submitted = await submitSubscriptionChange({
      tenantId,
      scenarioKey: key,
      eventKey,
      operation: 'delete',
      requestedBy: actor.id,
      actorRole: actor.role,
      emergency,
      reason,
    });
    return Response.json(
      {
        code: 0,
        msg: submitted.applied ? 'success' : 'accepted',
        data: {
          tenant_id: tenantId,
          scenario_key: key,
          event_key: eventKey,
          operation: 'delete',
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
