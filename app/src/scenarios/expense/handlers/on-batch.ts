import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { runBatchSweep } from '@/shapes/f-batch-sweep';
import { INVOICE_NO_PATTERN, STANDARD_CENTS } from '../tools';

const STEP_BATCH_RECHECK = 'batch_recheck';

/**
 * 形态 F 在报销场景的落地：批量复核发票要素（报销前的批量试算）。
 *
 * 单条失败不影响整批：非法票号/金额、历史重复票都会让该条失败并进入重试；
 * 重试仍失败则该条 failed，批次结果 partial，可用同一批次 id 单独重试失败条目。
 */
export async function onBatchRecheck(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '批量入口必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;

  const result = await runBatchSweep(
    ctx,
    {
      stepId: STEP_BATCH_RECHECK,
      maxItems: 500,
      maxDurationMs: 60_000,
      maxCostUnits: 500,
      itemCost: 1,
      maxAttempts: 2,
      runItem: async (_ctx, { item, attempt }) => {
        const invoiceNo = String(item.input.invoice_no ?? '').trim();
        const amountCents = Number(item.input.amount_cents);
        const category = String(item.input.category ?? 'other');

        if (!INVOICE_NO_PATTERN.test(invoiceNo)) {
          throw new Error(`INVALID_INVOICE_NO: ${invoiceNo || '(empty)'}`);
        }
        if (!Number.isFinite(amountCents) || amountCents <= 0) {
          throw new Error(`INVALID_AMOUNT: ${String(item.input.amount_cents)}`);
        }

        const existing = await queryDb<{ id: string }>(
          `SELECT id FROM scn_expense_reimburse_claims
           WHERE invoice_no = $1 AND tenant_id = $2 AND status <> 'rejected' LIMIT 1`,
          [invoiceNo, ctx.tenantId],
        );
        if (existing.rows.length > 0) {
          throw new Error(`DUPLICATE_INVOICE: ${invoiceNo}`);
        }

        const standardCents = STANDARD_CENTS[category] ?? STANDARD_CENTS.other;
        return {
          invoice_no: invoiceNo,
          amount_cents: amountCents,
          category,
          standard_cents: standardCents,
          over_standard: amountCents > standardCents,
          attempt,
        };
      },
    },
    input,
  );

  if (result.status === 'succeeded') {
    await ctx.instances.transition(instanceId, 'archived', {
      actor: ctx.actor,
      reason: 'batch_recheck_completed',
      event: 'batch_completed',
    });
    await ctx.instances.close(instanceId, 'succeeded');
  } else if (result.status === 'partial') {
    await ctx.instances.transition(instanceId, 'pending_manager', {
      actor: ctx.actor,
      reason: 'batch_recheck_partial',
      event: 'batch_partial',
    });
  } else {
    await ctx.instances.transition(instanceId, 'rejected', {
      actor: ctx.actor,
      reason: `batch_recheck_${result.stopReason}`,
      event: 'batch_rejected',
    });
    await ctx.instances.close(instanceId, 'failed');
  }

  return {
    status: result.status,
    stop_reason: result.stopReason,
    batch_id: result.batchId,
    retry_of_batch_id: result.retryOfBatchId,
    total_items: result.totalItems,
    succeeded: result.succeeded,
    failed: result.failed,
    skipped: result.skipped,
    cost_units: result.costUnits,
    duration_ms: result.durationMs,
  };
}
