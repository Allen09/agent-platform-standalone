import type { KernelContext } from '@/kernel/contracts';

/**
 * 形态 F（批量作业）契约。
 *
 * 批次/条目两级：批次汇总结果，条目各自成败，允许部分成功。
 */

export type BatchItemStatus = 'pending' | 'succeeded' | 'failed' | 'skipped' | 'dead';

export type BatchStopReason =
  | 'completed'
  | 'item_limit'
  | 'timeout'
  | 'budget_limit'
  | 'denied'
  | 'failed';

export interface BatchItemInput {
  /** 条目业务键（同批次内唯一；重试时沿用） */
  itemKey: string;
  input: Record<string, unknown>;
}

export interface BatchSweepSpec {
  stepId: string;
  /** 单批条目上限（只能收紧内核上限 500） */
  maxItems?: number;
  maxDurationMs?: number;
  maxCostUnits?: number;
  /** 单条成本（默认 1）；批次开始前按 条数 × 单条成本 预检 */
  itemCost?: number;
  /** 单条最大尝试次数（含首次） */
  maxAttempts?: number;
  /** 重试一个历史批次中失败/死信条目（批次隔离，不改历史批次） */
  retryOfBatchId?: string;
  runItem(
    ctx: KernelContext,
    args: { item: BatchItemInput; attempt: number },
  ): Promise<unknown>;
}

export interface BatchItemRecord {
  id: string;
  itemKey: string;
  status: BatchItemStatus;
  attempts: number;
  output: unknown;
  error: string | null;
  durationMs: number | null;
}

export interface BatchSweepResult {
  batchId: string;
  status: 'succeeded' | 'partial' | 'failed';
  stopReason: BatchStopReason;
  totalItems: number;
  succeeded: number;
  failed: number;
  skipped: number;
  costUnits: number;
  durationMs: number;
  retryOfBatchId: string | null;
  items: BatchItemRecord[];
}
