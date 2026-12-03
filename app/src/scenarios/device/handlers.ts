import { randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { runBatchSweep } from '@/shapes/f-batch-sweep';
import { runEventReactor } from '@/shapes/d-event-reactor';
import type { EventEnvelope, EventReactionIntent } from '@/shapes/d-event-reactor/contracts';

export const DEVICE_EVENT_KEY = 'device.signal.received';

const STEP_REACTOR = 'device_reactor';
const STEP_CLEANUP = 'device_cleanup';
/** 不停机但会改变设备负载的动作：必须审批 */
const APPROVAL_ACTION = 'adjust_load';
const AUTO_ACTION = 'collect_diagnostics';

interface SignalRow {
  id: string;
  device_id: string;
  signal_key: string;
  action: string;
  severity: string;
  payload: Record<string, unknown>;
}

async function loadPendingSignals(tenantId: string, limit: number): Promise<SignalRow[]> {
  const { rows } = await queryDb<SignalRow>(
    `SELECT id, device_id, signal_key, action, severity, payload
     FROM scn_device_ops_signals
     WHERE tenant_id = $1 AND status = 'pending'
     ORDER BY created_at ASC
     LIMIT $2`,
    [tenantId, limit],
  );
  return rows;
}

function signalEvent(row: SignalRow): EventEnvelope {
  return {
    eventKey: DEVICE_EVENT_KEY,
    // 幂等键包含信号 id：验证脚本每次写入新信号即可重复演练
    idempotencyKey: `${row.id}:${row.signal_key}`,
    eventTime: new Date().toISOString(),
    payload: {
      signal_id: row.id,
      signal_key: row.signal_key,
      device_id: row.device_id,
      action: row.action,
      severity: row.severity,
      ...(row.payload ?? {}),
    },
  };
}

/**
 * 形态 D：平台内模拟信号 → 反应。
 *
 * 信号来源是平台自己的 scn_device_ops_signals 表（不接真实 MES）。
 * 低风险诊断自动执行；调整负载这类「不停机但影响生产」的动作必须审批，
 * 由形态 D 的审批闸门打开 kernel_approvals，实例停在 awaiting_approval。
 */
export async function onEventReactor(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '设备事件入口必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const instance = await ctx.instances.get(instanceId);
  const orgUnitId = instance?.orgUnitId ?? null;

  const supplied = Array.isArray(input.events) ? (input.events as EventEnvelope[]) : [];
  const events =
    supplied.length > 0
      ? supplied
      : (await loadPendingSignals(ctx.tenantId, 20)).map(signalEvent);

  if (events.length === 0) {
    return {
      status: 'completed',
      stop_reason: 'no_pending_signal',
      consumed: 0,
      awaiting_approval: 0,
      approval_ids: [],
    };
  }

  const result = await runEventReactor(
    ctx,
    {
      stepId: STEP_REACTOR,
      subscriptions: [DEVICE_EVENT_KEY],
      maxEvents: 20,
      maxDurationMs: 20_000,
      maxAttempts: 1,
      react: async (_innerCtx, { event }): Promise<EventReactionIntent> => {
        const action = String(event.payload.action ?? '');
        const severity = String(event.payload.severity ?? 'low');
        if (action === APPROVAL_ACTION && (severity === 'high' || severity === 'critical')) {
          return {
            action: 'apply',
            name: 'device.ops.adjust_load',
            requiresApproval: true,
            prompt: `设备 ${String(event.payload.device_id ?? '')} 调整负载（不停机动作），请审批`,
            assigneeRule: 'org_manager',
            timeoutSeconds: 3600,
            timeoutAction: 'reject',
          };
        }
        if (action === AUTO_ACTION) {
          return { action: 'apply', name: 'device.ops.collect_diagnostics' };
        }
        return { action: 'skip', reason: `UNSUPPORTED_SIGNAL:${action || '(empty)'}` };
      },
      apply: async (_innerCtx, { event, intent }) => {
        const approvalId =
          typeof intent.approvalId === 'string' && intent.approvalId ? intent.approvalId : null;
        const deviceId = String(event.payload.device_id ?? '');
        const signalKey = String(event.payload.signal_key ?? '');
        const signalId = String(event.payload.signal_id ?? '');
        const status = approvalId ? 'awaiting_approval' : 'applied';
        const actionId = `doa_${randomUUID()}`;

        await queryDb(
          `INSERT INTO scn_device_ops_actions
             (id, tenant_id, instance_id, signal_key, device_id, action_name, status, approval_id, detail)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
          [
            actionId,
            ctx.tenantId,
            instanceId,
            signalKey || null,
            deviceId,
            intent.name,
            status,
            approvalId,
            JSON.stringify({
              event_id: event.id,
              event_key: event.eventKey,
              idempotency_key: event.idempotencyKey,
              severity: event.payload.severity ?? null,
              approval_id: approvalId,
            }),
          ],
        );

        await queryDb(
          `UPDATE scn_device_ops_signals
           SET status = $3, updated_at = NOW()
           WHERE tenant_id = $1 AND (id = $2 OR signal_key = $4)`,
          [ctx.tenantId, signalId, status, signalKey],
        );

        await ctx.audit.append({
          category: 'created',
          action: 'device.ops.signal_created',
          actor: { id: ctx.actor.id, role: ctx.actor.role },
          resourceType: 'device_signal',
          resourceId: signalKey || signalId,
          instanceId,
          result: 'success',
          payload: {
            action_id: actionId,
            action_name: intent.name,
            device_id: deviceId,
            status,
            approval_id: approvalId,
            org_unit_id: orgUnitId,
          },
        });

        return { action_id: actionId, device_id: deviceId, status, approval_id: approvalId };
      },
    },
    { ...input, events },
  );

  const targetState =
    result.awaitingApproval > 0
      ? 'awaiting_approval'
      : result.status === 'completed'
        ? 'resolved'
        : result.status === 'failed'
          ? 'rejected'
          : 'awaiting_approval';

  // 已消费的信号不再留在 pending：否则下一轮会被反复读取（幂等键相同只会记重复）
  const signalIds = events
    .map((event) => String(event.payload?.signal_id ?? ''))
    .filter((value) => value.length > 0);
  if (signalIds.length > 0) {
    await queryDb(
      `UPDATE scn_device_ops_signals
       SET status = $3, updated_at = NOW()
       WHERE tenant_id = $1 AND id = ANY($2::text[]) AND status = 'pending'`,
      [ctx.tenantId, signalIds, targetState === 'resolved' ? 'applied' : targetState],
    );
  }

  await ctx.instances.transition(instanceId, targetState, {
    actor: ctx.actor,
    reason: `device_event_${result.stopReason}`,
    event: 'device_event',
  });
  if (targetState === 'resolved') {
    await ctx.instances.close(instanceId, 'succeeded');
  } else if (targetState === 'rejected') {
    await ctx.instances.close(instanceId, 'failed');
  }

  const approvals = await queryDb<{ id: string }>(
    `SELECT id FROM kernel_approvals
     WHERE run_id = $1 AND tenant_id = $2 AND status = 'pending'
     ORDER BY created_at ASC`,
    [`sdr_${instanceId}`, ctx.tenantId],
  );

  const status =
    result.status === 'completed' ? 'completed' : result.status === 'failed' ? 'failed' : 'waiting_approval';

  return {
    status,
    stop_reason: result.stopReason,
    consumed: result.consumed,
    skipped: result.skipped,
    failed: result.failed,
    awaiting_approval: result.awaitingApproval,
    approval_ids: approvals.rows.map((row) => row.id),
    ingested: result.ingested,
    events: result.events,
  };
}

/**
 * 形态 F：批量清扫陈旧信号。
 *
 * 输入优先用 input.items（可复现验证），没有条目时退回读取平台内 pending 信号。
 * 单条失败不影响整批；失败条目逐条打开审批单，作为人工待办。
 */
export async function onBatchCleanup(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '批量清扫入口必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;

  const inputItems = Array.isArray(input.items) ? input.items : [];
  const items =
    inputItems.length > 0
      ? inputItems
      : (await loadPendingSignals(ctx.tenantId, 50)).map((row) => ({
          itemKey: row.signal_key,
          input: {
            signal_key: row.signal_key,
            device_id: row.device_id,
            severity: row.severity,
            action: row.action,
          },
        }));

  const result = await runBatchSweep(
    ctx,
    {
      stepId: STEP_CLEANUP,
      maxItems: 200,
      maxDurationMs: 30_000,
      maxCostUnits: 500,
      itemCost: 1,
      maxAttempts: 1,
      runItem: async (_innerCtx, { item }) => {
        const deviceId = String(item.input.device_id ?? '');
        const severity = String(item.input.severity ?? 'low');
        const signalKey = String(item.input.signal_key ?? item.itemKey);
        if (severity === 'critical' || deviceId.includes('bad')) {
          throw new Error(`CLEANUP_BLOCKED:${deviceId || item.itemKey}`);
        }
        await queryDb(
          `UPDATE scn_device_ops_signals
           SET status = 'cleaned', updated_at = NOW()
           WHERE tenant_id = $1 AND signal_key = $2`,
          [ctx.tenantId, signalKey],
        );
        return { device_id: deviceId, signal_key: signalKey, status: 'cleaned' };
      },
    },
    { ...input, items },
  );

  const todos: Array<{ item_key: string; approval_id: string }> = [];
  for (const item of result.items.filter((entry) => entry.status === 'failed')) {
    const approval = await ctx.approval.open({
      instanceId,
      stepId: STEP_CLEANUP,
      runId: result.batchId,
      nodeId: `cleanup-${item.itemKey}`,
      prompt: `设备批量清扫条目 ${item.itemKey} 失败，请人工处理：${item.error ?? 'unknown'}`,
      payload: {
        batch_id: result.batchId,
        item_key: item.itemKey,
        device_id: item.itemKey,
        error: item.error,
      },
      assigneeRule: 'org_manager',
      timeoutSeconds: 86_400,
      timeoutAction: 'reject',
    });
    todos.push({ item_key: item.itemKey, approval_id: approval.id });
    await queryDb(
      `INSERT INTO scn_device_ops_actions
         (id, tenant_id, instance_id, signal_key, device_id, action_name, status, approval_id, detail)
       VALUES ($1,$2,$3,$4,$5,$6,'manual_todo',$7,$8::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [
        `doa_${randomUUID()}`,
        ctx.tenantId,
        instanceId,
        item.itemKey,
        String(item.itemKey),
        'device.ops.cleanup',
        approval.id,
        JSON.stringify({ batch_id: result.batchId, error: item.error }),
      ],
    );
  }

  const targetState =
    result.status === 'succeeded'
      ? 'resolved'
      : result.status === 'partial'
        ? 'awaiting_approval'
        : 'rejected';
  await ctx.instances.transition(instanceId, targetState, {
    actor: ctx.actor,
    reason: `device_cleanup_${result.status}`,
    event: 'device_cleanup',
  });
  if (targetState === 'resolved') {
    await ctx.instances.close(instanceId, 'succeeded');
  } else if (targetState === 'rejected') {
    await ctx.instances.close(instanceId, 'failed');
  }

  return {
    status:
      result.status === 'succeeded'
        ? 'completed'
        : result.status === 'partial'
          ? 'waiting_approval'
          : 'failed',
    batch_id: result.batchId,
    total_items: result.totalItems,
    succeeded: result.succeeded,
    failed: result.failed,
    skipped: result.skipped,
    cost_units: result.costUnits,
    stop_reason: result.stopReason,
    todos,
  };
}
