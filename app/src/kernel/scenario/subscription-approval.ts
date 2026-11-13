import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { newId } from '../util';
import {
  deleteTenantEventSubscription,
  resolveEffectiveSubscriptions,
  setTenantEventSubscription,
  type EffectiveSubscriptions,
} from './subscriptions';

/**
 * 订阅变更审批（形态 E 闸门）。
 *
 * 约束：
 *   - 订阅的增 / 改 / 删不再直接落事实表，先写一条 pending 变更单；
 *   - 批准后才真正改 `kernel_event_subscriptions`，驳回保持原状；
 *   - 决策只允许同租户的 assignee 或 admin，且用 approval_version 做 CAS；
 *   - 紧急通道默认关闭，必须显式配置才允许「提交即生效」，并单独写审计；
 *   - 所有动作（提交 / 批准 / 驳回 / 紧急生效）都写审计。
 */
export interface SubscriptionChangeRow {
  id: string;
  tenant_id: string;
  scenario_key: string;
  event_key: string;
  operation: 'upsert' | 'delete';
  enabled: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  approval_version: number;
  requested_by: string;
  requested_at: Date | string;
  assignee_user_id: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  decision_comment: string | null;
  applied_at: Date | string | null;
  emergency: boolean;
  reason: string | null;
}

const CHANGE_COLUMNS = `id, tenant_id, scenario_key, event_key, operation, enabled, status,
  approval_version, requested_by, requested_at, assignee_user_id, decided_by, decided_at,
  decision_comment, applied_at, emergency, reason`;

export interface SubscriptionApprovalSetting {
  tenant_id: string;
  emergency_enabled: boolean;
  approver_user_id: string | null;
  updated_by: string | null;
  updated_at: Date | string | null;
}

export async function getSubscriptionApprovalSetting(
  tenantId: string,
): Promise<SubscriptionApprovalSetting> {
  const { rows } = await queryDb<SubscriptionApprovalSetting>(
    `SELECT tenant_id, emergency_enabled, approver_user_id, updated_by, updated_at
     FROM kernel_subscription_approval_settings WHERE tenant_id = $1 LIMIT 1`,
    [tenantId],
  );
  return (
    rows[0] ?? {
      tenant_id: tenantId,
      emergency_enabled: false,
      approver_user_id: null,
      updated_by: null,
      updated_at: null,
    }
  );
}

export async function setSubscriptionApprovalSetting(input: {
  tenantId: string;
  emergencyEnabled: boolean;
  approverUserId: string | null;
  actorId: string;
}): Promise<SubscriptionApprovalSetting> {
  const { rows } = await queryDb<SubscriptionApprovalSetting>(
    `INSERT INTO kernel_subscription_approval_settings
       (tenant_id, emergency_enabled, approver_user_id, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (tenant_id) DO UPDATE
       SET emergency_enabled = EXCLUDED.emergency_enabled,
           approver_user_id = EXCLUDED.approver_user_id,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING tenant_id, emergency_enabled, approver_user_id, updated_by, updated_at`,
    [input.tenantId, input.emergencyEnabled, input.approverUserId, input.actorId],
  );
  return rows[0];
}

/** 默认审批人：租户管理员（显式配置优先） */
export async function resolveSubscriptionApprover(tenantId: string): Promise<string | null> {
  const setting = await getSubscriptionApprovalSetting(tenantId);
  if (setting.approver_user_id) return setting.approver_user_id;
  const { rows } = await queryDb<{ id: string }>(
    `SELECT id FROM users WHERE tenant_id = $1 AND role = 'admin' ORDER BY id ASC LIMIT 1`,
    [tenantId],
  );
  return rows[0]?.id ?? null;
}

async function notify(input: {
  tenantId: string;
  userId: string | null;
  kind: string;
  title: string;
  body?: string | null;
  resourceId: string;
}): Promise<void> {
  if (!input.userId) return;
  try {
    await queryDb(
      `INSERT INTO kernel_notifications
         (id, tenant_id, user_id, kind, title, body, resource_type, resource_id)
       VALUES ($1,$2,$3,$4,$5,$6,'kernel_event_subscription_change',$7)`,
      [newId('knt'), input.tenantId, input.userId, input.kind, input.title, input.body ?? null, input.resourceId],
    );
  } catch (err) {
    console.warn(
      '[kernel/subscription] notify failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function listSubscriptionChanges(input: {
  tenantId: string;
  scenarioKey?: string | null;
  status?: string | null;
  limit?: number;
}): Promise<SubscriptionChangeRow[]> {
  const { rows } = await queryDb<SubscriptionChangeRow>(
    `SELECT ${CHANGE_COLUMNS} FROM kernel_subscription_change_requests
     WHERE tenant_id = $1
       AND ($2::text IS NULL OR scenario_key = $2)
       AND ($3::text IS NULL OR status = $3)
     ORDER BY requested_at DESC
     LIMIT $4`,
    [input.tenantId, input.scenarioKey ?? null, input.status ?? null, Math.min(input.limit ?? 50, 200)],
  );
  return rows;
}

export async function getSubscriptionChange(
  changeId: string,
): Promise<SubscriptionChangeRow | null> {
  const { rows } = await queryDb<SubscriptionChangeRow>(
    `SELECT ${CHANGE_COLUMNS} FROM kernel_subscription_change_requests WHERE id = $1 LIMIT 1`,
    [changeId],
  );
  return rows[0] ?? null;
}

async function applyChange(change: SubscriptionChangeRow): Promise<EffectiveSubscriptions> {
  if (change.operation === 'delete') {
    await deleteTenantEventSubscription({
      scenarioKey: change.scenario_key,
      tenantId: change.tenant_id,
      eventKey: change.event_key,
    });
  } else {
    await setTenantEventSubscription({
      scenarioKey: change.scenario_key,
      tenantId: change.tenant_id,
      eventKey: change.event_key,
      enabled: change.enabled,
      actorId: change.decided_by ?? change.requested_by,
    });
  }
  return resolveEffectiveSubscriptions({
    scenarioKey: change.scenario_key,
    tenantId: change.tenant_id,
  });
}

export interface SubmitResult {
  change: SubscriptionChangeRow;
  applied: boolean;
  effective: string[];
  declared: string[];
}

/**
 * 提交订阅变更。
 *
 * emergency=true 时：
 *   - 必须该租户已显式开启紧急通道，否则拒绝（不静默降级为普通审批）；
 *   - 立即生效，并把 emergency=true + 操作者写进审计，便于事后单独追。
 */
export async function submitSubscriptionChange(input: {
  tenantId: string;
  scenarioKey: string;
  eventKey: string;
  operation: 'upsert' | 'delete';
  enabled?: boolean;
  requestedBy: string;
  actorRole: string;
  emergency?: boolean;
  reason?: string | null;
}): Promise<SubmitResult> {
  const setting = await getSubscriptionApprovalSetting(input.tenantId);
  const emergency = Boolean(input.emergency);

  if (emergency && !setting.emergency_enabled) {
    throw new KernelError('APPROVAL_FORBIDDEN', '本租户未开启订阅变更紧急通道', {
      details: { tenantId: input.tenantId, emergency_enabled: false },
    });
  }

  const assignee = await resolveSubscriptionApprover(input.tenantId);
  const id = newId('ksc');
  const status = emergency ? 'approved' : 'pending';
  const { rows } = await queryDb<SubscriptionChangeRow>(
    `INSERT INTO kernel_subscription_change_requests
       (id, tenant_id, scenario_key, event_key, operation, enabled, status,
        requested_by, assignee_user_id, decided_by, decided_at, decision_comment, applied_at,
        emergency, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING ${CHANGE_COLUMNS}`,
    [
      id,
      input.tenantId,
      input.scenarioKey,
      input.eventKey,
      input.operation,
      input.operation === 'delete' ? false : input.enabled ?? true,
      status,
      input.requestedBy,
      assignee,
      emergency ? input.requestedBy : null,
      emergency ? new Date().toISOString() : null,
      emergency ? input.reason ?? '紧急通道：提交即生效' : null,
      null,
      emergency,
      input.reason ?? null,
    ],
  );
  let change = rows[0];

  const audit = createAuditApi({ scenarioKey: input.scenarioKey, tenantId: input.tenantId });
  await audit.append({
    category: 'state_changed',
    action: 'event_subscription.change_requested',
    actor: { id: input.requestedBy, role: input.actorRole },
    resourceType: 'kernel_event_subscription_change',
    resourceId: change.id,
    payload: {
      scenario_key: input.scenarioKey,
      event_key: input.eventKey,
      operation: input.operation,
      enabled: change.enabled,
      assignee_user_id: assignee,
      emergency,
      reason: input.reason ?? null,
    },
  });

  let effective: string[] = [];
  let declared: string[] = [];
  let applied = false;
  if (emergency) {
    const resolution = await applyChange(change);
    effective = resolution.effective;
    declared = resolution.declared;
    const appliedAt = new Date().toISOString();
    const updated = await queryDb<SubscriptionChangeRow>(
      `UPDATE kernel_subscription_change_requests
       SET applied_at = $2 WHERE id = $1 AND tenant_id = $3
       RETURNING ${CHANGE_COLUMNS}`,
      [change.id, appliedAt, input.tenantId],
    );
    change = updated.rows[0] ?? change;
    applied = true;
    await audit.append({
      category: 'manual_intervention',
      action: 'event_subscription.emergency_applied',
      actor: { id: input.requestedBy, role: input.actorRole },
      resourceType: 'kernel_event_subscription_change',
      resourceId: change.id,
      result: 'success',
      payload: {
        scenario_key: input.scenarioKey,
        event_key: input.eventKey,
        operation: input.operation,
        enabled: change.enabled,
        emergency: true,
        reason: input.reason ?? null,
        effective_subscriptions: effective,
      },
    });
  } else {
    const resolution = await resolveEffectiveSubscriptions({
      scenarioKey: input.scenarioKey,
      tenantId: input.tenantId,
    });
    effective = resolution.effective;
    declared = resolution.declared;
    await notify({
      tenantId: input.tenantId,
      userId: assignee,
      kind: 'subscription.change_pending',
      title: '有新的订阅变更待审批',
      body: `${input.scenarioKey} / ${input.eventKey} / ${input.operation}`,
      resourceId: change.id,
    });
  }

  return { change, applied, effective, declared };
}

export interface DecideResult {
  change: SubscriptionChangeRow;
  effective: string[];
  declared: string[];
}

/**
 * 审批订阅变更。
 *
 * 授权：viewer 拒绝；非 assignee 且非 admin 拒绝；跨租户由路由层先拦。
 * CAS：status='pending' AND approval_version=$expected，冲突返回 APPROVAL_CONFLICT。
 * 批准后在同一请求内应用变更，并把 applied_at 落库；驳回只改状态，不动订阅。
 */
export async function decideSubscriptionChange(input: {
  changeId: string;
  tenantId: string;
  actor: { id: string; role: string };
  decision: 'approved' | 'rejected';
  comment?: string | null;
  expectedVersion?: number;
}): Promise<DecideResult> {
  const change = await getSubscriptionChange(input.changeId);
  if (!change || change.tenant_id !== input.tenantId) {
    throw new KernelError('APPROVAL_NOT_FOUND', `订阅变更单不存在：${input.changeId}`);
  }
  const audit = createAuditApi({ scenarioKey: change.scenario_key, tenantId: input.tenantId });

  if (input.actor.role === 'viewer') {
    await audit.append({
      category: 'denied',
      action: 'event_subscription.change_denied',
      actor: { id: input.actor.id, role: input.actor.role },
      resourceType: 'kernel_event_subscription_change',
      resourceId: change.id,
      result: 'denied',
      payload: { reason: 'role_read_only' },
    });
    throw new KernelError('APPROVAL_FORBIDDEN', '只读角色不能审批订阅变更');
  }
  if (input.actor.role !== 'admin' && change.assignee_user_id !== input.actor.id) {
    await audit.append({
      category: 'denied',
      action: 'event_subscription.change_denied',
      actor: { id: input.actor.id, role: input.actor.role },
      resourceType: 'kernel_event_subscription_change',
      resourceId: change.id,
      result: 'denied',
      payload: { reason: 'not_assignee', assignee: change.assignee_user_id },
    });
    throw new KernelError('APPROVAL_FORBIDDEN', '无权处理该订阅变更单');
  }
  if (change.status !== 'pending') {
    throw new KernelError('APPROVAL_NOT_PENDING', '订阅变更单已被处理', {
      details: { changeId: change.id, status: change.status },
    });
  }

  const version = input.expectedVersion ?? change.approval_version;
  const { rows } = await queryDb<SubscriptionChangeRow>(
    `UPDATE kernel_subscription_change_requests
     SET status = $2, decided_by = $3, decided_at = NOW(), decision_comment = $4
     WHERE id = $1 AND tenant_id = $5 AND status = 'pending' AND approval_version = $6
     RETURNING ${CHANGE_COLUMNS}`,
    [change.id, input.decision, input.actor.id, input.comment ?? null, input.tenantId, version],
  );
  if (!rows[0]) {
    throw new KernelError('APPROVAL_CONFLICT', '订阅变更单已被处理或版本已变化，请刷新后重试', {
      details: { changeId: change.id, expectedVersion: version },
    });
  }
  let updated = rows[0];
  let resolution: EffectiveSubscriptions = {
    declared: [],
    overrides: [],
    effective: [],
  };

  if (input.decision === 'approved') {
    resolution = await applyChange(updated);
    const applied = await queryDb<SubscriptionChangeRow>(
      `UPDATE kernel_subscription_change_requests
       SET applied_at = NOW() WHERE id = $1 AND tenant_id = $2
       RETURNING ${CHANGE_COLUMNS}`,
      [updated.id, input.tenantId],
    );
    updated = applied.rows[0] ?? updated;
  } else {
    resolution = await resolveEffectiveSubscriptions({
      scenarioKey: change.scenario_key,
      tenantId: input.tenantId,
    });
  }

  await audit.append({
    category: 'decision',
    action:
      input.decision === 'approved'
        ? 'event_subscription.change_approved'
        : 'event_subscription.change_rejected',
    actor: { id: input.actor.id, role: input.actor.role },
    resourceType: 'kernel_event_subscription_change',
    resourceId: change.id,
    payload: {
      scenario_key: change.scenario_key,
      event_key: change.event_key,
      operation: change.operation,
      enabled: change.enabled,
      comment: input.comment ?? null,
      approval_version: version,
      applied: input.decision === 'approved',
      effective_subscriptions: resolution.effective,
    },
  });

  await notify({
    tenantId: input.tenantId,
    userId: change.requested_by,
    kind: 'subscription.change_decided',
    title: input.decision === 'approved' ? '你的订阅变更已通过' : '你的订阅变更被拒绝',
    body: input.comment ?? null,
    resourceId: change.id,
  });

  return {
    change: updated,
    effective: resolution.effective,
    declared: resolution.declared,
  };
}
