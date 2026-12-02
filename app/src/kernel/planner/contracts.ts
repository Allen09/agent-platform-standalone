import type { CompensationForwardStep, KernelContext } from '@/kernel/contracts';
import type {
  BoundedDecide,
  BoundedLoopBudget,
  BoundedLoopRunner,
} from '@/shapes/b-bounded-loop/contracts';

/**
 * P3.2 显式任务规划器契约。
 *
 * 规划器只做三件事：
 *   1. 生成 / 重规划「显式计划」（步骤是有序、可审计的数据，不在循环里隐式决定）；
 *   2. 把每个计划步骤交给形态 B（有界自主循环）执行，复用 B 的轮次 / 工具 / 预算闸门；
 *   3. 计划级再套一层预算与重规划上限，任一步失败可在上限内重规划。
 *
 * 本层不直连任何外部系统：外部动作仍只能经 `ctx.tools` / `ctx.sandbox` 的统一出口。
 */

export type TaskPlanStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'waiting_approval';

export type TaskPlanStopReason =
  | 'completed'
  | 'plan_invalid'
  | 'plan_generation_failed'
  | 'replan_limit'
  | 'step_failed'
  | 'step_limit'
  | 'tool_call_limit'
  | 'timeout'
  | 'budget_limit'
  | 'denied'
  | 'approval_pending'
  | 'approval_rejected'
  | 'compensation_failed'
  | 'resume_failed'
  | 'failed';

/** 计划级预算。所有字段只能收紧，不能突破内核上限（见 guard.ts）。 */
export interface TaskPlanBudget {
  /** 整个计划最多执行多少个 B 轮次（跨步骤累计，默认 24） */
  maxSteps?: number;
  /** 整个计划最多调用多少次工具（跨步骤累计，默认 60） */
  maxToolCalls?: number;
  /** 整个计划最长持续时间（默认 120_000ms） */
  maxDurationMs?: number;
  /** 整个计划最多消耗多少预算单位（默认 300） */
  maxCostUnits?: number;
  /** 单次生成的计划最多包含多少步（默认 8） */
  maxPlanSteps?: number;
  /** 失败后最多重规划几次（默认 2；总生成次数 = 1 + maxReplans） */
  maxReplans?: number;
}

/** 归一化后的计划预算（全部为确定的正整数） */
export interface NormalizedTaskPlanBudget {
  maxSteps: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxCostUnits: number;
  maxPlanSteps: number;
  maxReplans: number;
}

/** 一个显式计划步骤：只描述意图与可选工具，不携带可执行代码。 */
export interface TaskPlanStep {
  /** 计划内稳定 id（同一次计划内唯一） */
  id: string;
  /** 人类可读标题 */
  title: string;
  /** 本步要达成的目标（供生成器 / 执行器解释） */
  intent: string;
  /** 可选：本步建议使用的工具（最终仍以 manifest 声明与内核授权为准） */
  tool?: string | null;
  /** 可选：工具入参（仅作参考；执行时仍走统一工具出口校验） */
  args?: Record<string, unknown> | null;
  /** 可选：本步 B 循环预算（只能收紧计划剩余预算） */
  budget?: BoundedLoopBudget;
  /**
   * 可选：本步失败时交给形态 C 补偿的正向步骤。
   *
   * 只补偿「失败步骤已经产生的部分副作用」；已成功完成的步骤不回滚。
   * 正向 stepId 必须已在 manifest 中声明 compensate，否则形态 C 会拒绝。
   */
  compensation?: CompensationForwardStep[] | null;
}

/** 显式多步计划 */
export interface TaskPlan {
  goal: string;
  steps: TaskPlanStep[];
  notes?: string | null;
}

/** 上一步失败的事实，回喂给重规划器（不包含原始工具结果全文） */
export interface PlanFailureFeedback {
  stepId: string;
  title: string;
  stopReason: string;
  error: string | null;
  sessionId: string | null;
  steps: number;
  toolCalls: number;
  costUnits: number;
  durationMs: number;
}

/** 计划生成 / 重规划请求 */
export interface PlanGenerationRequest {
  goal: string;
  input: Record<string, unknown>;
  /** 0 = 首次生成；>=1 = 第 N 次重规划 */
  attempt: number;
  previousPlan: TaskPlan | null;
  completedSteps: TaskPlanStep[];
  failure: PlanFailureFeedback | null;
}

export type TaskPlanGenerator = (
  ctx: KernelContext,
  request: PlanGenerationRequest,
) => Promise<TaskPlan>;

/** 把计划步骤翻译成形态 B 的逐轮决策 */
export interface TaskPlanStepExecution {
  decide: BoundedDecide;
  /** 单步 B 预算（会被计划剩余预算收紧） */
  budget?: BoundedLoopBudget;
  stepCost?: number;
}

export interface TaskPlanStepResolverContext {
  plan: TaskPlan;
  input: Record<string, unknown>;
  completedSteps: TaskPlanStep[];
}

export type TaskPlanStepResolver = (
  ctx: KernelContext,
  step: TaskPlanStep,
  context: TaskPlanStepResolverContext,
) => Promise<TaskPlanStepExecution> | TaskPlanStepExecution;

export interface TaskPlannerSpec {
  goal: string;
  /** 生成 / 重规划显式计划（只产出计划数据，不直接执行动作） */
  generatePlan: TaskPlanGenerator;
  /** 把计划步骤翻译成 B 的逐轮决策（场景提供；本层不猜业务） */
  resolveStep: TaskPlanStepResolver;
  budget?: TaskPlanBudget;
  /** 单个 B 轮次的固定成本（默认 1，与 B runner 对齐） */
  stepCost?: number;
  /** 各步未声明 B 预算时的默认值（仍会被计划剩余预算收紧） */
  stepBudget?: BoundedLoopBudget;
  /** 写入 `shape_b_sessions.step_id` 的形态步骤 id；缺省 `task_planner` */
  shapeStepId?: string;
  /** 计划驱动方式（custom / llm），用于审批续跑时重建生成器 */
  driver?: string;
  /** 重建生成器所需的最小选项（模型别名、可用工具、补偿候选等） */
  plannerOptions?: Record<string, unknown>;
}

export type TaskPlanStepStatus = 'completed' | 'failed' | 'skipped' | 'waiting_approval';

export interface TaskPlanStepRecord {
  planId: string;
  attempt: number;
  stepId: string;
  title: string;
  status: TaskPlanStepStatus;
  stopReason: string;
  sessionId: string | null;
  steps: number;
  toolCalls: number;
  costUnits: number;
  durationMs: number;
  output: unknown;
  error: string | null;
  /** 等待审批时关联的 kernel_approvals.id */
  approvalId: string | null;
  /** 失败步骤触发形态 C 补偿时的补偿单 id */
  compensationId: string | null;
  compensationStatus: string | null;
  compensationError: string | null;
}

export interface TaskPlanUsage {
  /** B 轮次总数 */
  steps: number;
  toolCalls: number;
  costUnits: number;
  durationMs: number;
  /** 成功生成的计划数 */
  plans: number;
  /** 实际发起的重规划次数 */
  replans: number;
}

export interface TaskPlanResult {
  planId: string;
  status: TaskPlanStatus;
  stopReason: TaskPlanStopReason;
  goal: string;
  attempts: number;
  replans: number;
  plans: TaskPlan[];
  steps: TaskPlanStepRecord[];
  outputs: Record<string, unknown>;
  output: unknown;
  error: string | null;
  budget: NormalizedTaskPlanBudget;
  usage: TaskPlanUsage;
  durationMs: number;
}

// ---------- 持久化 ----------

export interface CreateTaskPlanRunInput {
  id: string;
  tenantId: string;
  instanceId: string;
  scenarioKey: string;
  goal: string;
  budget: NormalizedTaskPlanBudget;
  /** 恢复计划时需要的入口输入（不含业务表内容） */
  input: Record<string, unknown>;
  /** 计划驱动方式：custom / llm；审批续跑据此重建生成器 */
  driver: string;
  /** 重建生成器所需的最小选项（模型别名、可用工具、补偿候选等） */
  plannerOptions: Record<string, unknown>;
}

export interface SaveTaskPlanInput {
  id: string;
  plan: TaskPlan;
  plans: TaskPlan[];
  attempts: number;
  replans: number;
}

export interface RecordTaskPlanStepInput extends TaskPlanStepRecord {
  instanceId: string;
}

export interface FinishTaskPlanRunInput {
  id: string;
  status: TaskPlanStatus;
  stopReason: TaskPlanStopReason;
  plans: TaskPlan[];
  attempts: number;
  replans: number;
  steps: number;
  toolCalls: number;
  costUnits: number;
  durationMs: number;
  outputs: Record<string, unknown>;
  output: unknown;
  error: string | null;
  /** 计划级用量快照（续跑时恢复剩余预算） */
  usage: TaskPlanUsage;
  /** 续跑所需：已完成步骤（含审批通过的待审批步骤） */
  completedSteps: TaskPlanStep[];
  approvalId?: string | null;
  pendingStepId?: string | null;
  pendingStepIndex?: number | null;
}

/** 规划事实落库接口；测试可注入内存实现，运行期默认走 `kernel_task_plan*` 表。 */
export interface TaskPlanStore {
  createRun(input: CreateTaskPlanRunInput): Promise<void>;
  /** 续跑时把等待态恢复为 running（幂等） */
  markRunning(id: string): Promise<void>;
  savePlan(input: SaveTaskPlanInput): Promise<void>;
  recordStep(input: RecordTaskPlanStepInput): Promise<void>;
  finishRun(input: FinishTaskPlanRunInput): Promise<void>;
}

/** 审批通过 / 拒绝后恢复计划所需的最小状态。 */
export interface TaskPlanResumeState {
  planId: string;
  tenantId: string;
  instanceId: string;
  scenarioKey: string;
  goal: string;
  input: Record<string, unknown>;
  budget: NormalizedTaskPlanBudget;
  plan: TaskPlan;
  plans: TaskPlan[];
  completedSteps: TaskPlanStep[];
  stepRecords: TaskPlanStepRecord[];
  outputs: Record<string, unknown>;
  lastOutput: unknown;
  attempts: number;
  replans: number;
  usage: TaskPlanUsage;
  approvalId: string;
  pendingStepId: string;
  pendingStepIndex: number | null;
  decision: 'approved' | 'rejected';
  plannerOptions: Record<string, unknown>;
}

/** 从 `kernel_task_plans` 读出的运行事实（供 API / 审批续跑）。 */
export interface TaskPlanRunRecord {
  id: string;
  tenantId: string;
  instanceId: string;
  scenarioKey: string;
  goal: string;
  status: TaskPlanStatus;
  stopReason: TaskPlanStopReason | null;
  budget: NormalizedTaskPlanBudget;
  input: Record<string, unknown>;
  plan: TaskPlan | null;
  plans: TaskPlan[];
  attempts: number;
  replans: number;
  usage: TaskPlanUsage;
  outputs: Record<string, unknown>;
  output: unknown;
  error: string | null;
  completedSteps: TaskPlanStep[];
  approvalId: string | null;
  pendingStepId: string | null;
  pendingStepIndex: number | null;
  driver: string;
  plannerOptions: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
}

export interface TaskPlannerDeps {
  /** 默认 runBoundedLoop；测试注入假实现 */
  runLoop?: BoundedLoopRunner;
  /** 默认数据库实现；测试注入内存实现 */
  store?: TaskPlanStore;
  /** 审批决策后携带既有计划状态继续执行 */
  resume?: TaskPlanResumeState;
}
