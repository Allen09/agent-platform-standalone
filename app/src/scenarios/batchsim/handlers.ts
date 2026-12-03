import { randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { runBatchSweep } from '@/shapes/f-batch-sweep';

const STEP_ID = 'sim_sweep';
const MAX_ITEMS = 500;
/** 每 100 条制造 1 条失败，保证 500 条用例稳定得到 5 条失败 */
const FAILURE_MODULUS = 100;

function clampCount(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value) || value <= 0) return MAX_ITEMS;
  return Math.max(1, Math.min(MAX_ITEMS, Math.floor(value)));
}

/**
 * 批量仿真（形态 F）。
 *
 * 500 条默认负载：495 条成功、5 条按确定性规则失败 → 批次 partial。
 * 失败条目逐条打开审批单（人工待办），并写入场景自己的 todo 表。
 */
export async function onSimSweep(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '批量仿真入口必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const count = clampCount(input.count ?? MAX_ITEMS);

  const items = Array.from({ length: count }, (_, index) => ({
    itemKey: `sim-${index + 1}`,
    input: { index: index + 1 },
  }));

  const result = await runBatchSweep(
    ctx,
    {
      stepId: STEP_ID,
      maxItems: MAX_ITEMS,
      maxDurationMs: 120_000,
      maxCostUnits: 1_000,
      itemCost: 1,
      maxAttempts: 1,
      runItem: async (_innerCtx, { item }) => {
        const index = Number(item.input.index);
        if (index % FAILURE_MODULUS === FAILURE_MODULUS - 1) {
          throw new Error(`SIMULATED_FAULT:${index}`);
        }
        return { index, status: 'simulated' };
      },
    },
    { ...input, items },
  );

  await queryDb(
    `INSERT INTO scn_batch_sim_jobs
       (id, tenant_id, instance_id, batch_id, status, stop_reason, total_items,
        succeeded, failed, cost_units)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      `bsj_${randomUUID()}`,
      ctx.tenantId,
      instanceId,
      result.batchId,
      result.status,
      result.stopReason,
      result.totalItems,
      result.succeeded,
      result.failed,
      result.costUnits,
    ],
  );

  const failedItems = result.items.filter((item) => item.status === 'failed');
  const todos: Array<{ item_key: string; approval_id: string }> = [];
  for (const item of failedItems) {
    const approval = await ctx.approval.open({
      instanceId,
      stepId: STEP_ID,
      runId: result.batchId,
      nodeId: `sim-${item.itemKey}`,
      prompt: `仿真批次 ${result.batchId} 条目 ${item.itemKey} 失败，请人工处理：${item.error ?? 'unknown'}`,
      payload: {
        batch_id: result.batchId,
        item_key: item.itemKey,
        error: item.error,
      },
      assigneeRule: 'org_manager',
      timeoutSeconds: 86_400,
      timeoutAction: 'reject',
    });
    todos.push({ item_key: item.itemKey, approval_id: approval.id });
    await queryDb(
      `INSERT INTO scn_batch_sim_todos (id, tenant_id, batch_id, item_key, status, error)
       VALUES ($1,$2,$3,$4,'pending',$5)
       ON CONFLICT (batch_id, item_key) DO NOTHING`,
      [approval.id, ctx.tenantId, result.batchId, item.itemKey, item.error],
    );
  }

  const overall = result.status === 'succeeded' ? 'completed' : result.status;
  const targetState =
    overall === 'completed' ? 'completed' : overall === 'partial' ? 'partial' : 'failed';
  await ctx.instances.transition(instanceId, targetState, {
    actor: ctx.actor,
    reason: `batch_sim_${result.status}`,
    event: 'batch_sim',
  });
  if (targetState === 'completed') {
    await ctx.instances.close(instanceId, 'succeeded');
  } else if (targetState === 'failed') {
    await ctx.instances.close(instanceId, 'failed');
  }
  // partial 不能关单：失败条目的审批待办还在 pending，关单会级联取消人工待办。
  // 对外返回 waiting_approval（在途），同时用 batch_status 保留批次真实结果。

  await ctx.audit.append({
    category: result.status === 'failed' ? 'error' : 'decision',
    action: result.status === 'failed' ? 'batch.sim.failed' : 'batch.sim.decision',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'sim_batch',
    resourceId: result.batchId,
    instanceId,
    runId: result.batchId,
    result: result.status === 'failed' ? 'failure' : 'success',
    payload: {
      status: result.status,
      total_items: result.totalItems,
      succeeded: result.succeeded,
      failed: result.failed,
      cost_units: result.costUnits,
      todo_count: todos.length,
    },
  });

  return {
    status: overall === 'partial' ? 'waiting_approval' : overall,
    batch_status: result.status,
    batch_id: result.batchId,
    total_items: result.totalItems,
    succeeded: result.succeeded,
    failed: result.failed,
    skipped: result.skipped,
    cost_units: result.costUnits,
    stop_reason: result.stopReason,
    todos,
    failed_items: failedItems.map((item) => ({ item_key: item.itemKey, error: item.error })),
  };
}
