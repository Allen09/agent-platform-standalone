import type { BoundedLoopBudget, BoundedLoopStopReason } from './contracts';

/**
 * 内核侧硬上限。场景传入的预算只能在这个范围内收紧，不能放大 ——
 * 否则「有界」就退化成「由场景自己保证有界」。
 */
export const BOUNDED_LOOP_CEILING = {
  maxSteps: 16,
  maxToolCalls: 40,
  maxDurationMs: 120_000,
  maxCostUnits: 200,
  repeatThreshold: 3,
  maxNoProgressSteps: 2,
} as const;

export type NormalizedBudget = {
  -readonly [K in keyof typeof BOUNDED_LOOP_CEILING]: number;
};

function clamp(value: number | undefined, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ceiling;
  return Math.min(Math.floor(value), ceiling);
}

export function normalizeBudget(budget?: BoundedLoopBudget): NormalizedBudget {
  return {
    maxSteps: clamp(budget?.maxSteps, BOUNDED_LOOP_CEILING.maxSteps),
    maxToolCalls: clamp(budget?.maxToolCalls, BOUNDED_LOOP_CEILING.maxToolCalls),
    maxDurationMs: clamp(budget?.maxDurationMs, BOUNDED_LOOP_CEILING.maxDurationMs),
    maxCostUnits: clamp(budget?.maxCostUnits, BOUNDED_LOOP_CEILING.maxCostUnits),
    repeatThreshold: clamp(budget?.repeatThreshold, BOUNDED_LOOP_CEILING.repeatThreshold),
    maxNoProgressSteps: clamp(budget?.maxNoProgressSteps, BOUNDED_LOOP_CEILING.maxNoProgressSteps),
  };
}

export interface LoopGuardSnapshot {
  steps: number;
  toolCalls: number;
  costUnits: number;
  durationMs: number;
}

/**
 * 有界循环的计数器与终止判定（纯函数，不依赖数据库，便于单测）。
 *
 * 判定分层：
 *   - beforeTurn：轮次/时间（整轮维度，触发即终止）
 *   - beforeToolCall：工具次数/预算（只拦工具调用；此时 decide 仍可选择 finish）
 *   - beginTurn：重复动作签名（死循环）
 *   - recordResult：重复结果摘要（无进展）
 */
export function createLoopGuard(budget?: BoundedLoopBudget, now: () => number = Date.now) {
  const cfg = normalizeBudget(budget);
  const startedAt = now();

  let steps = 0;
  let toolCalls = 0;
  let costUnits = 0;
  let lastSignature: string | null = null;
  let repeated = 0;
  let lastResultDigest: string | null = null;
  let unchanged = 0;

  return {
    budget: cfg,

    snapshot(): LoopGuardSnapshot {
      return { steps, toolCalls, costUnits, durationMs: now() - startedAt };
    },

    beforeTurn(): BoundedLoopStopReason | null {
      if (steps >= cfg.maxSteps) return 'step_limit';
      if (now() - startedAt >= cfg.maxDurationMs) return 'timeout';
      return null;
    },

    beforeToolCall(): BoundedLoopStopReason | null {
      if (toolCalls >= cfg.maxToolCalls) return 'tool_call_limit';
      if (costUnits >= cfg.maxCostUnits) return 'budget_limit';
      return null;
    },

    /** 记一轮动作；连续相同签名达到阈值 → loop_detected */
    beginTurn(signature: string): BoundedLoopStopReason | null {
      steps += 1;
      repeated = signature === lastSignature ? repeated + 1 : 1;
      lastSignature = signature;
      return repeated >= cfg.repeatThreshold ? 'loop_detected' : null;
    },

    addCost(cost: number): void {
      if (Number.isFinite(cost)) costUnits += cost;
    },

    recordToolCall(cost: number): void {
      toolCalls += 1;
      if (Number.isFinite(cost)) costUnits += cost;
    },

    /** 记一次工具结果；连续相同摘要达到阈值 → no_progress */
    recordResult(digest: string): BoundedLoopStopReason | null {
      unchanged = digest === lastResultDigest ? unchanged + 1 : 1;
      lastResultDigest = digest;
      return unchanged >= cfg.maxNoProgressSteps ? 'no_progress' : null;
    },

    overBudget(): boolean {
      return costUnits >= cfg.maxCostUnits;
    },

    repeatCount(): number {
      return repeated;
    },
  };
}

export type LoopGuard = ReturnType<typeof createLoopGuard>;
