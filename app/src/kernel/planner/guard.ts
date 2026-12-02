import type { BoundedLoopBudget, BoundedLoopResult } from '@/shapes/b-bounded-loop/contracts';
import type {
  NormalizedTaskPlanBudget,
  TaskPlanBudget,
  TaskPlanStopReason,
} from './contracts';

/**
 * 计划级硬上限。场景传入的预算只能收紧，不能放大。
 * 单步 B 循环仍有自己的上限（BOUNDED_LOOP_CEILING），两层互不替代。
 */
export const PLANNER_CEILING = {
  maxSteps: 64,
  maxToolCalls: 160,
  maxDurationMs: 300_000,
  maxCostUnits: 800,
  maxPlanSteps: 16,
  maxReplans: 3,
} as const;

export const DEFAULT_TASK_PLAN_BUDGET: NormalizedTaskPlanBudget = {
  maxSteps: 24,
  maxToolCalls: 60,
  maxDurationMs: 120_000,
  maxCostUnits: 300,
  maxPlanSteps: 8,
  maxReplans: 2,
};

function clamp(value: number | undefined, ceiling: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), ceiling);
}

/** 重规划次数允许显式设为 0（关闭重规划），其它预算仍要求 > 0。 */
function clampReplans(value: number | undefined, ceiling: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(Math.floor(value), ceiling);
}

export function normalizeTaskPlanBudget(budget?: TaskPlanBudget): NormalizedTaskPlanBudget {
  return {
    maxSteps: clamp(budget?.maxSteps, PLANNER_CEILING.maxSteps, DEFAULT_TASK_PLAN_BUDGET.maxSteps),
    maxToolCalls: clamp(
      budget?.maxToolCalls,
      PLANNER_CEILING.maxToolCalls,
      DEFAULT_TASK_PLAN_BUDGET.maxToolCalls,
    ),
    maxDurationMs: clamp(
      budget?.maxDurationMs,
      PLANNER_CEILING.maxDurationMs,
      DEFAULT_TASK_PLAN_BUDGET.maxDurationMs,
    ),
    maxCostUnits: clamp(
      budget?.maxCostUnits,
      PLANNER_CEILING.maxCostUnits,
      DEFAULT_TASK_PLAN_BUDGET.maxCostUnits,
    ),
    maxPlanSteps: clamp(
      budget?.maxPlanSteps,
      PLANNER_CEILING.maxPlanSteps,
      DEFAULT_TASK_PLAN_BUDGET.maxPlanSteps,
    ),
    maxReplans: clampReplans(
      budget?.maxReplans,
      PLANNER_CEILING.maxReplans,
      DEFAULT_TASK_PLAN_BUDGET.maxReplans,
    ),
  };
}

export interface PlannerUsageSnapshot {
  steps: number;
  toolCalls: number;
  costUnits: number;
  durationMs: number;
}

/** 计划级剩余预算（传给单步 B 循环时只能更小） */
export interface RemainingLoopBudget {
  maxSteps: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxCostUnits: number;
}

export interface TaskPlanGuard {
  budget: NormalizedTaskPlanBudget;
  snapshot(): PlannerUsageSnapshot;
  /** 整轮维度：轮次 / 工具次数 / 预算 / 时间任一触顶即返回终止原因 */
  stopReason(): TaskPlanStopReason | null;
  recordLoop(result: Pick<BoundedLoopResult, 'steps' | 'toolCalls' | 'costUnits'>): void;
  remainingLoopBudget(): RemainingLoopBudget;
  canReplan(replans: number): boolean;
}

/**
 * 计划级计数器（纯函数，不依赖数据库）。
 *
 * 与 B 的 guard 分层一致：
 *   - 计划级限制跨步骤累计，防止「每步都合规、加起来无界」；
 *   - 剩余预算作为 B 的入参上限，B 自己仍会再做一次硬夹取。
 */
export function createTaskPlanGuard(
  budget?: TaskPlanBudget,
  options: { now?: () => number; used?: Partial<PlannerUsageSnapshot> } = {},
): TaskPlanGuard {
  const cfg = normalizeTaskPlanBudget(budget);
  const now = options.now ?? Date.now;
  const used = options.used ?? {};
  const usedSteps = Math.max(0, Math.floor(Number(used.steps) || 0));
  const usedToolCalls = Math.max(0, Math.floor(Number(used.toolCalls) || 0));
  const usedCostUnits = Math.max(0, Number(used.costUnits) || 0);
  const usedDurationMs = Math.max(0, Math.floor(Number(used.durationMs) || 0));
  // 续跑时把已消耗时长折算到起点，审批等待时间不计入计划时长
  const startedAt = now() - usedDurationMs;
  let steps = usedSteps;
  let toolCalls = usedToolCalls;
  let costUnits = usedCostUnits;

  return {
    budget: cfg,

    snapshot(): PlannerUsageSnapshot {
      return { steps, toolCalls, costUnits, durationMs: now() - startedAt };
    },

    stopReason(): TaskPlanStopReason | null {
      if (steps >= cfg.maxSteps) return 'step_limit';
      if (toolCalls >= cfg.maxToolCalls) return 'tool_call_limit';
      if (costUnits >= cfg.maxCostUnits) return 'budget_limit';
      if (now() - startedAt >= cfg.maxDurationMs) return 'timeout';
      return null;
    },

    recordLoop(result): void {
      if (Number.isFinite(result.steps)) steps += Math.max(0, Math.floor(result.steps));
      if (Number.isFinite(result.toolCalls)) toolCalls += Math.max(0, Math.floor(result.toolCalls));
      if (Number.isFinite(result.costUnits)) costUnits += Math.max(0, result.costUnits);
    },

    remainingLoopBudget(): RemainingLoopBudget {
      return {
        maxSteps: Math.max(0, cfg.maxSteps - steps),
        maxToolCalls: Math.max(0, cfg.maxToolCalls - toolCalls),
        maxDurationMs: Math.max(0, cfg.maxDurationMs - (now() - startedAt)),
        maxCostUnits: Math.max(0, cfg.maxCostUnits - costUnits),
      };
    },

    canReplan(replans: number): boolean {
      return replans < cfg.maxReplans;
    },
  };
}

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function pickTighter(base: number, ...values: Array<unknown>): number {
  const candidates = [base, ...values.map(positive)].filter(
    (value): value is number => typeof value === 'number' && value > 0,
  );
  return Math.max(1, Math.floor(Math.min(...candidates)));
}

function pickOptionalTighter(...values: Array<unknown>): number | undefined {
  const candidates = values
    .map(positive)
    .filter((value): value is number => typeof value === 'number' && value > 0);
  if (candidates.length === 0) return undefined;
  return Math.max(1, Math.floor(Math.min(...candidates)));
}

/**
 * 合并单步 B 预算：计划剩余预算是硬上限，步骤 / 执行器只能进一步收紧。
 * B 的 `normalizeBudget` 会把 0 视为「用默认上限」，所以这里必须保证结果 > 0；
 * 调用方在调用前已经用 `stopReason()` 挡住了剩余预算为 0 的情况。
 */
export function mergeLoopBudget(
  remaining: RemainingLoopBudget,
  ...overrides: Array<BoundedLoopBudget | undefined>
): BoundedLoopBudget {
  return {
    maxSteps: pickTighter(remaining.maxSteps, ...overrides.map((item) => item?.maxSteps)),
    maxToolCalls: pickTighter(remaining.maxToolCalls, ...overrides.map((item) => item?.maxToolCalls)),
    maxDurationMs: pickTighter(
      remaining.maxDurationMs,
      ...overrides.map((item) => item?.maxDurationMs),
    ),
    maxCostUnits: pickTighter(remaining.maxCostUnits, ...overrides.map((item) => item?.maxCostUnits)),
    repeatThreshold: pickOptionalTighter(...overrides.map((item) => item?.repeatThreshold)),
    maxNoProgressSteps: pickOptionalTighter(
      ...overrides.map((item) => item?.maxNoProgressSteps),
    ),
  };
}

const PLAN_BUDGET_STOPS = new Set<string>([
  'step_limit',
  'tool_call_limit',
  'budget_limit',
  'timeout',
]);

/** B 因预算 / 轮次触顶停止：重规划无法恢复，计划应直接收敛。 */
export function isPlannerBudgetStop(reason: string): reason is TaskPlanStopReason {
  return PLAN_BUDGET_STOPS.has(reason);
}
