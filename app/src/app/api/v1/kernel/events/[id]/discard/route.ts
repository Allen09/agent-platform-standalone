import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { canOperateInstance, tenantOf } from '@/lib/kernel-console';
import {
  appendEventAudit,
  findEventTenant,
  loadEventInstance,
  loadKernelEvent,
} from '@/lib/kernel-event-ops';

export const runtime = 'nodejs';

interface DiscardedRow {
  id: string;
  status: string;
  last_error: string | null;
}

/**
 * POST /api/v1/kernel/events/{id}/discard
 *
 * 丢弃死信事件（dead → skipped），保留原因供后续追溯；
 * 与重投一样走 CAS（重复丢弃返回 409）并写内核审计（kernel.event_discarded）。
 * 权限：admin / 发起人 / 同组织；viewer 只读。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读角色不能丢弃事件', 403, 403);

  const { id } = await params;
  const tenantId = tenantOf(actor);
  const event = await loadKernelEvent(id, tenantId);
  if (!event) {
    const otherTenant = await findEventTenant(id);
    if (otherTenant) {
      await appendEventAudit({
        tenantId,
        scenarioKey: 'kernel.console',
        actor,
        action: 'kernel.event_discarded',
        eventId: id,
        eventKey: '',
        instanceId: null,
        result: 'denied',
        payload: { reason: 'cross_tenant_access', target_tenant_id: otherTenant },
      });
      return apiError('跨租户访问被拒绝', 403, 403);
    }
    return apiError('事件不存在', 404, 404);
  }

  const instance = await loadEventInstance(event, tenantId);
  if (!canOperateInstance(actor, instance)) {
    await appendEventAudit({
      tenantId,
      scenarioKey: event.scenario_key,
      actor,
      action: 'kernel.event_discarded',
      eventId: event.id,
      eventKey: event.event_key,
      instanceId: instance?.id ?? event.instance_id,
      result: 'denied',
      payload: { reason: 'not_instance_authorized', current_status: event.status },
    });
    return apiError('无权丢弃该事件', 403, 403);
  }

  const body = await request.json().catch(() => ({}));
  const reason =
    typeof body?.reason === 'string' && body.reason.trim()
      ? body.reason.trim().slice(0, 500)
      : 'discarded_by_operator';

  const { rows } = await queryDb<DiscardedRow>(
    `UPDATE kernel_events
     SET status = 'skipped',
         last_error = $3,
         consumed_at = NOW(),
         updated_at = NOW(),
         result = jsonb_build_object(
           'discarded_at', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'discarded_by', $2::text,
           'discard_reason', $3::text
         )
     WHERE id = $1 AND status = 'dead' AND tenant_id = $4
     RETURNING id, status, last_error`,
    [id, actor.id, reason, tenantId],
  );
  const discarded = rows[0];

  if (!discarded) {
    const current = await loadKernelEvent(id, tenantId);
    await appendEventAudit({
      tenantId,
      scenarioKey: event.scenario_key,
      actor,
      action: 'kernel.event_discarded',
      eventId: event.id,
      eventKey: event.event_key,
      instanceId: instance?.id ?? event.instance_id,
      result: 'denied',
      payload: {
        reason: 'event_not_dead',
        current_status: current?.status ?? event.status,
      },
    });
    return Response.json(
      {
        code: 1,
        msg: `事件当前状态为 ${current?.status ?? event.status}，只有 dead 可以丢弃`,
        data: {
          error_code: 'EVENT_NOT_DEAD',
          details: { event_id: event.id, status: current?.status ?? event.status },
        },
      },
      { status: 409 },
    );
  }

  const audit = await appendEventAudit({
    tenantId,
    scenarioKey: event.scenario_key,
    actor,
    action: 'kernel.event_discarded',
    eventId: event.id,
    eventKey: event.event_key,
    instanceId: instance?.id ?? event.instance_id,
    result: 'success',
    payload: {
      previous_status: 'dead',
      previous_attempts: event.attempts,
      previous_error: event.last_error,
      discard_reason: reason,
    },
  });
  if (!audit) {
    return apiError('事件已丢弃，但内核审计写入失败', 1, 500);
  }

  return apiSuccess({
    event_id: discarded.id,
    status: discarded.status,
    last_error: discarded.last_error,
    audit: { id: audit.id, seq: audit.seq, action: 'kernel.event_discarded' },
  });
}
