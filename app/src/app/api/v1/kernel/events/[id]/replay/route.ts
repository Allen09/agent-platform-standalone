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

interface ReplayedRow {
  id: string;
  status: string;
  attempts: number;
  max_attempts: number;
  result: Record<string, unknown> | null;
}

/**
 * POST /api/v1/kernel/events/{id}/replay
 *
 * 重投死信事件：
 * - 只允许 dead → pending 的 CAS 迁移，重复重投返回 409（幂等保护，不会重复消费）；
 * - 清空 consumed_at / last_error 并把 attempts 归零，让形态 D 重新消费；
 * - 必须写内核审计（manual_intervention / kernel.event_replayed），不能只改表；
 * - 权限沿用实例写权限：admin / 发起人 / 同组织；viewer 只读。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读角色不能重投事件', 403, 403);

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
        action: 'kernel.event_replayed',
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
      action: 'kernel.event_replayed',
      eventId: event.id,
      eventKey: event.event_key,
      instanceId: instance?.id ?? event.instance_id,
      result: 'denied',
      payload: { reason: 'not_instance_authorized', current_status: event.status },
    });
    return apiError('无权重投该事件', 403, 403);
  }

  const { rows } = await queryDb<ReplayedRow>(
    `UPDATE kernel_events
     SET status = 'pending',
         attempts = 0,
         last_error = NULL,
         claimed_at = NULL,
         consumed_at = NULL,
         updated_at = NOW(),
         result = jsonb_build_object(
           'replay_count', COALESCE((result->>'replay_count')::int, 0) + 1,
           'last_replayed_at', to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'last_replayed_by', $2::text
         )
     WHERE id = $1 AND status = 'dead' AND tenant_id = $3
     RETURNING id, status, attempts, max_attempts, result`,
    [id, actor.id, tenantId],
  );
  const replayed = rows[0];

  if (!replayed) {
    const current = await loadKernelEvent(id, tenantId);
    await appendEventAudit({
      tenantId,
      scenarioKey: event.scenario_key,
      actor,
      action: 'kernel.event_replayed',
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
        msg: `事件当前状态为 ${current?.status ?? event.status}，只有 dead 可以重投`,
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
    action: 'kernel.event_replayed',
    eventId: event.id,
    eventKey: event.event_key,
    instanceId: instance?.id ?? event.instance_id,
    result: 'success',
    payload: {
      previous_status: 'dead',
      previous_attempts: event.attempts,
      previous_error: event.last_error,
      replay_count: Number(replayed.result?.replay_count ?? 1),
    },
  });
  if (!audit) {
    return apiError('事件已重投，但内核审计写入失败', 1, 500);
  }

  return apiSuccess({
    event_id: replayed.id,
    status: replayed.status,
    attempts: replayed.attempts,
    max_attempts: replayed.max_attempts,
    replay_count: Number(replayed.result?.replay_count ?? 1),
    audit: { id: audit.id, seq: audit.seq, action: 'kernel.event_replayed' },
  });
}
