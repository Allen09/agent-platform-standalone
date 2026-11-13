import { createAuditApi } from '@/kernel/audit';
import { queryDb } from '@/lib/db';

export interface KernelEventRow {
  id: string;
  tenant_id: string;
  scenario_key: string;
  event_key: string;
  idempotency_key: string;
  status: string;
  instance_id: string | null;
  consumed_by_instance_id: string | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  result: Record<string, unknown> | null;
}

export interface KernelInstanceBrief {
  id: string;
  initiator_user_id: string | null;
  org_unit_id: string | null;
  state: string;
  scenario_key: string;
}

/** 读事件必须带租户：跨租户事件等同于不存在（由调用方决定是否记越权审计） */
export async function loadKernelEvent(
  id: string,
  tenantId: string,
): Promise<KernelEventRow | null> {
  const { rows } = await queryDb<KernelEventRow>(
    `SELECT id, tenant_id, scenario_key, event_key, idempotency_key, status, instance_id,
            consumed_by_instance_id, attempts, max_attempts, last_error, result
     FROM kernel_events WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [id, tenantId],
  );
  return rows[0] ?? null;
}

/** 事件是否存在于其它租户（仅用于区分 404 与越租户 403，不返回内容） */
export async function findEventTenant(id: string): Promise<string | null> {
  const { rows } = await queryDb<{ tenant_id: string }>(
    `SELECT tenant_id FROM kernel_events WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0]?.tenant_id ?? null;
}

export async function loadEventInstance(
  event: KernelEventRow,
  tenantId: string,
): Promise<KernelInstanceBrief | null> {
  const instanceId = event.consumed_by_instance_id ?? event.instance_id;
  if (!instanceId) return null;
  const { rows } = await queryDb<KernelInstanceBrief>(
    `SELECT id, initiator_user_id, org_unit_id, state, scenario_key
     FROM kernel_instances_all WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [instanceId, tenantId],
  );
  return rows[0] ?? null;
}

/** 重投 / 丢弃必须写内核审计（分类 manual_intervention），不能只改表状态 */
export async function appendEventAudit(input: {
  tenantId: string;
  scenarioKey: string;
  actor: { id: string; role: string };
  action: string;
  eventId: string;
  eventKey: string;
  instanceId: string | null;
  result: 'success' | 'denied' | 'failure';
  payload: Record<string, unknown>;
}): Promise<{ id: string; seq: number } | null> {
  try {
    const audit = createAuditApi({ scenarioKey: input.scenarioKey, tenantId: input.tenantId });
    const written = await audit.append({
      category: 'manual_intervention',
      action: input.action,
      actor: { id: input.actor.id, role: input.actor.role },
      resourceType: 'kernel_event',
      resourceId: input.eventId,
      instanceId: input.instanceId,
      result: input.result,
      payload: { tenant_id: input.tenantId, ...input.payload },
    });
    return { id: written.id, seq: written.seq };
  } catch (err) {
    console.warn(
      '[kernel/events] audit failed:',
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}
