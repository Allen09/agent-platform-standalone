import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { newId } from '@/kernel/util';
import { batchStatusOf, normalizeBatchBudget, precheckBatch } from './bounds';
import type {
  BatchItemInput,
  BatchItemRecord,
  BatchSweepResult,
  BatchSweepSpec,
  BatchStopReason,
} from './contracts';

interface ItemRow {
  id: string;
  item_key: string;
  input: Record<string, unknown>;
  seq: number;
  status: string;
  attempts: number;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeItems(raw: unknown): BatchItemInput[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry, index) => {
    const record =
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : {};
    const inner = record.input;
    const input =
      inner && typeof inner === 'object' && !Array.isArray(inner)
        ? (inner as Record<string, unknown>)
        : record;
    const keySource = record.item_key ?? record.itemKey;
    return {
      itemKey: typeof keySource === 'string' && keySource ? keySource : `item-${index + 1}`,
      input,
    };
  });
}

/**
 * 形态 F（批量作业）。
 *
 * 治理边界：
 *   - 条目数 / 耗时 / 成本在内核侧封顶，执行前按 条数×单条成本 预检，超限直接拒绝；
 *   - 每条独立执行、独立重试，失败不拖垮整批 → 批次结果可为 partial；
 *   - 失败条目可用 retryOfBatchId 单独重试（新批次隔离，不改历史批次）；
 *   - 配额按「批次」预扣（runs=1），条目预算走内核侧 cost 硬闸。
 */
export async function runBatchSweep(
  ctx: KernelContext,
  spec: BatchSweepSpec,
  input: Record<string, unknown>,
): Promise<BatchSweepResult> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '形态 F 必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const startedAt = Date.now();
  const budget = normalizeBatchBudget({
    maxItems: typeof input.max_items === 'number' ? input.max_items : spec.maxItems,
    maxDurationMs:
      typeof input.max_duration_ms === 'number' ? input.max_duration_ms : spec.maxDurationMs,
    maxCostUnits:
      typeof input.max_cost_units === 'number' ? input.max_cost_units : spec.maxCostUnits,
    maxAttempts: typeof input.max_attempts === 'number' ? input.max_attempts : spec.maxAttempts,
    itemCost: typeof input.item_cost === 'number' ? input.item_cost : spec.itemCost,
  });
  const retryOfBatchId =
    spec.retryOfBatchId ?? (typeof input.retry_of_batch_id === 'string' ? input.retry_of_batch_id : null);
  const batchId = newId('sfb');

  const insertBatch = async (
    patch: {
      status: string;
      stopReason: BatchStopReason | null;
      totalItems: number;
      costUnits: number;
      error?: string | null;
      ended?: boolean;
    },
  ): Promise<void> => {
    await queryDb(
      `INSERT INTO shape_f_batches
         (id, instance_id, tenant_id, step_id, status, stop_reason, budget, total_items,
          cost_units, retry_of_batch_id, error, ended_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,CASE WHEN $12 THEN NOW() ELSE NULL END)`,
      [
        batchId,
        instanceId,
        ctx.tenantId,
        spec.stepId,
        patch.status,
        patch.stopReason,
        JSON.stringify({
          maxItems: budget.maxItems,
          maxDurationMs: budget.maxDurationMs,
          maxCostUnits: budget.maxCostUnits,
          maxAttempts: budget.maxAttempts,
          itemCost: budget.itemCost,
        }),
        patch.totalItems,
        patch.costUnits,
        retryOfBatchId,
        patch.error ?? null,
        patch.ended === true,
      ],
    );
  };

  const audit = async (
    category: 'decision' | 'denied' | 'error',
    action: string,
    result: 'success' | 'failure' | 'denied',
    payload: Record<string, unknown>,
  ): Promise<void> => {
    try {
      await ctx.audit.append({
        category,
        action,
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_batch',
        resourceId: batchId,
        instanceId,
        runId: batchId,
        result,
        payload,
      });
    } catch (err) {
      console.warn('[shape/f] audit failed:', messageOf(err));
    }
  };

  // ---------- 1. 取条目：新批次 or 重试历史失败条目 ----------
  let items: BatchItemInput[] = [];
  if (retryOfBatchId) {
    const { rows } = await queryDb<ItemRow>(
      `SELECT id, item_key, input, seq, status, attempts
       FROM shape_f_items
       WHERE batch_id = $1 AND status IN ('failed','dead','skipped')
       ORDER BY seq ASC`,
      [retryOfBatchId],
    );
    items = rows.map((row) => ({ itemKey: row.item_key, input: row.input ?? {} }));
  } else {
    items = normalizeItems(input.items);
  }

  // ---------- 2. 预检：超限批次在执行前拒绝 ----------
  const rejected = precheckBatch(items.length, budget);
  if (rejected || items.length === 0) {
    const reason: BatchStopReason = rejected ?? 'failed';
    await insertBatch({
      status: 'failed',
      stopReason: reason,
      totalItems: items.length,
      costUnits: 0,
      error: items.length === 0 ? 'NO_ITEMS' : `PRECHECK_${reason.toUpperCase()}`,
      ended: true,
    });
    await audit('denied', 'shape_f.batch_rejected', 'denied', {
      stop_reason: reason,
      total_items: items.length,
      budget,
      error: items.length === 0 ? 'NO_ITEMS' : 'PRECHECK_FAILED',
    });
    await ctx.trace.event('batch_rejected', 'shape_f.rejected', {
      batch_id: batchId,
      stop_reason: reason,
      total_items: items.length,
      budget,
    });
    return {
      batchId,
      status: 'failed',
      stopReason: reason,
      totalItems: items.length,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      costUnits: 0,
      durationMs: Date.now() - startedAt,
      retryOfBatchId,
      items: [],
    };
  }

  // ---------- 3. 建批次 + 条目 ----------
  await insertBatch({
    status: 'running',
    stopReason: null,
    totalItems: items.length,
    costUnits: 0,
  });
  const itemIds = items.map(() => newId('sfi'));
  await queryDb(
    `INSERT INTO shape_f_items
       (id, batch_id, instance_id, tenant_id, seq, item_key, status, max_attempts, input)
     SELECT s.id, $1, $2, $3, s.seq, s.key, 'pending', $4, s.payload
     FROM UNNEST($5::text[], $6::integer[], $7::text[], $8::jsonb[])
       AS s(id, seq, key, payload)`,
    [
      batchId,
      instanceId,
      ctx.tenantId,
      budget.maxAttempts,
      itemIds,
      items.map((_, index) => index + 1),
      items.map((item) => item.itemKey),
      items.map((item) => JSON.stringify(item.input)),
    ],
  );

  await ctx.trace.event('run_linked', 'shape_f.batch', {
    batch_id: batchId,
    step_id: spec.stepId,
    total_items: items.length,
    retry_of_batch_id: retryOfBatchId,
    budget,
  });

  const reservation = await ctx.quota.reserve({ metric: 'runs', amount: 1 });

  // ---------- 4. 逐条执行（失败隔离 + 条目级重试 + 硬闸） ----------
  const records: BatchItemRecord[] = [];
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  let costUnits = 0;
  let budgetStop: 'timeout' | 'budget_limit' | null = null;
  const failedAuditBudget = 20;

  try {
    for (let index = 0; index < items.length; index += 1) {
      if (Date.now() - startedAt >= budget.maxDurationMs) {
        budgetStop = 'timeout';
        break;
      }
      if (costUnits + budget.itemCost > budget.maxCostUnits) {
        budgetStop = 'budget_limit';
        break;
      }

      const item = items[index];
      const itemId = itemIds[index];
      const itemStarted = Date.now();
      let attempt = 0;
      let output: unknown = null;
      let error: string | null = null;
      let ok = false;

      while (attempt < budget.maxAttempts) {
        attempt += 1;
        costUnits += budget.itemCost;
        try {
          output = await spec.runItem(ctx, { item, attempt });
          ok = true;
          error = null;
          break;
        } catch (err) {
          error = messageOf(err);
          if (costUnits + budget.itemCost > budget.maxCostUnits) break;
        }
      }

      const status = ok ? 'succeeded' : 'failed';
      const durationMs = Date.now() - itemStarted;
      if (ok) succeeded += 1;
      else failed += 1;

      await queryDb(
        `UPDATE shape_f_items
         SET status = $2, attempts = $3, output = $4::jsonb, error = $5,
             duration_ms = $6, updated_at = NOW()
         WHERE id = $1`,
        [itemId, status, attempt, output === null ? null : JSON.stringify(output), error, durationMs],
      );

      records.push({
        id: itemId,
        itemKey: item.itemKey,
        status,
        attempts: attempt,
        output,
        error,
        durationMs,
      });

      await ctx.trace.event('batch_item_finished', 'shape_f.item', {
        batch_id: batchId,
        item_key: item.itemKey,
        status,
        attempts: attempt,
        duration_ms: durationMs,
        error,
      });

      if (!ok && failed <= failedAuditBudget) {
        await audit('error', 'shape_f.item_failed', 'failure', {
          batch_id: batchId,
          item_key: item.itemKey,
          attempts: attempt,
          max_attempts: budget.maxAttempts,
          error,
        });
      }

      if ((index + 1) % 10 === 0) {
        await queryDb(
          `UPDATE shape_f_batches
           SET succeeded_items = $2, failed_items = $3, cost_units = $4, updated_at = NOW()
           WHERE id = $1`,
          [batchId, succeeded, failed, costUnits],
        );
      }
    }

    // 未执行到的条目明确记为 skipped，避免「看起来还在跑」
    const remaining = itemIds.slice(records.length);
    if (remaining.length > 0) {
      await queryDb(
        `UPDATE shape_f_items
         SET status = 'skipped', error = $2, updated_at = NOW()
         WHERE batch_id = $1 AND status = 'pending'`,
        [batchId, budgetStop === 'timeout' ? 'BATCH_TIMEOUT' : 'BATCH_BUDGET_LIMIT'],
      );
      skipped = remaining.length;
      for (const item of items.slice(records.length)) {
        records.push({
          id: '',
          itemKey: item.itemKey,
          status: 'skipped',
          attempts: 0,
          output: null,
          error: budgetStop === 'timeout' ? 'BATCH_TIMEOUT' : 'BATCH_BUDGET_LIMIT',
          durationMs: null,
        });
      }
    }
  } catch (err) {
    await queryDb(
      `UPDATE shape_f_batches
       SET status = 'failed', stop_reason = 'failed', succeeded_items = $2,
           failed_items = $3, skipped_items = $4, cost_units = $5, error = $6,
           ended_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [batchId, succeeded, failed, skipped, costUnits, messageOf(err)],
    );
    await ctx.quota.release(reservation);
    await audit('error', 'shape_f.batch_stopped', 'failure', {
      status: 'failed',
      error: messageOf(err),
      succeeded,
      failed,
      skipped,
    });
    throw err;
  }

  const status = batchStatusOf(succeeded, failed);
  const stopReason: BatchStopReason = budgetStop ?? (status === 'failed' ? 'failed' : 'completed');
  const durationMs = Date.now() - startedAt;

  await queryDb(
    `UPDATE shape_f_batches
     SET status = $2, stop_reason = $3, succeeded_items = $4, failed_items = $5,
         skipped_items = $6, cost_units = $7, ended_at = NOW(), updated_at = NOW()
     WHERE id = $1`,
    [batchId, status, stopReason, succeeded, failed, skipped, costUnits],
  );
  await ctx.quota.commit(reservation);

  // 统一计量：批量成本单位由形态 runner 记账（场景不得自行计数）
  if (costUnits > 0) {
    try {
      await ctx.meter.record('cost_units', costUnits);
    } catch (err) {
      console.warn('[shape/f] meter record failed:', messageOf(err));
    }
  }

  await audit(status === 'failed' ? 'error' : 'decision', 'shape_f.batch_stopped',
    status === 'failed' ? 'failure' : 'success', {
      status,
      stop_reason: stopReason,
      total_items: items.length,
      succeeded,
      failed,
      skipped,
      cost_units: costUnits,
      retry_of_batch_id: retryOfBatchId,
      duration_ms: durationMs,
    });
  await ctx.trace.event('batch_stopped', 'shape_f.stopped', {
    batch_id: batchId,
    status,
    stop_reason: stopReason,
    succeeded,
    failed,
    skipped,
    cost_units: costUnits,
    duration_ms: durationMs,
  });

  return {
    batchId,
    status,
    stopReason,
    totalItems: items.length,
    succeeded,
    failed,
    skipped,
    costUnits,
    durationMs,
    retryOfBatchId,
    items: records,
  };
}
