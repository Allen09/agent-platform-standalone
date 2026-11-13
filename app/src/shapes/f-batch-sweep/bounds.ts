/**
 * 形态 F 的内核硬上限与纯函数判定。
 *
 * 「批量」失控的典型形态：一次投递把整库扫一遍。因此条目数、耗时、成本
 * 都在内核侧封顶，场景只能收紧。
 */
export const BATCH_SWEEP_CEILING = {
  maxItems: 500,
  maxDurationMs: 120_000,
  maxCostUnits: 5_000,
  maxAttempts: 3,
} as const;

export interface NormalizedBatchBudget {
  maxItems: number;
  maxDurationMs: number;
  maxCostUnits: number;
  maxAttempts: number;
  itemCost: number;
}

function clamp(value: number | undefined, ceiling: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), ceiling);
}

export function normalizeBatchBudget(budget?: {
  maxItems?: number;
  maxDurationMs?: number;
  maxCostUnits?: number;
  maxAttempts?: number;
  itemCost?: number;
}): NormalizedBatchBudget {
  return {
    maxItems: clamp(budget?.maxItems, BATCH_SWEEP_CEILING.maxItems, BATCH_SWEEP_CEILING.maxItems),
    maxDurationMs: clamp(
      budget?.maxDurationMs,
      BATCH_SWEEP_CEILING.maxDurationMs,
      BATCH_SWEEP_CEILING.maxDurationMs,
    ),
    maxCostUnits: clamp(
      budget?.maxCostUnits,
      BATCH_SWEEP_CEILING.maxCostUnits,
      BATCH_SWEEP_CEILING.maxCostUnits,
    ),
    maxAttempts: clamp(budget?.maxAttempts, BATCH_SWEEP_CEILING.maxAttempts, 2),
    itemCost: clamp(budget?.itemCost, BATCH_SWEEP_CEILING.maxCostUnits, 1),
  };
}

/** 批次预检：执行前拦下超限批次，而不是跑一半才发现 */
export function precheckBatch(
  itemCount: number,
  budget: NormalizedBatchBudget,
): BatchStopReasonLike | null {
  if (itemCount > budget.maxItems) return 'item_limit';
  if (itemCount * budget.itemCost > budget.maxCostUnits) return 'budget_limit';
  return null;
}

export type BatchStopReasonLike =
  | 'completed'
  | 'item_limit'
  | 'timeout'
  | 'budget_limit'
  | 'denied'
  | 'failed';

/** 批次汇总：允许部分成功 */
export function batchStatusOf(succeeded: number, failed: number): 'succeeded' | 'partial' | 'failed' {
  if (failed === 0) return 'succeeded';
  if (succeeded === 0) return 'failed';
  return 'partial';
}
