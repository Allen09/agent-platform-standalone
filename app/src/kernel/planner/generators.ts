import { KernelError } from '../errors';
import type {
  PlanGenerationRequest,
  TaskPlan,
  TaskPlanGenerator,
  TaskPlanStep,
  TaskPlanStepExecution,
  TaskPlanStepResolver,
} from './contracts';
import type { BoundedDecide } from '@/shapes/b-bounded-loop/contracts';

/**
 * 显式计划生成器：计划由调用方直接给出（或按请求计算），
 * 规划器负责校验、落库、执行与重规划。适合确定性场景与测试。
 */
export function createExplicitPlanGenerator(
  source:
    | TaskPlan
    | TaskPlanStep[]
    | ((request: PlanGenerationRequest) => TaskPlan | TaskPlanStep[] | Promise<TaskPlan | TaskPlanStep[]>),
): TaskPlanGenerator {
  return async (_ctx, request) => {
    const value = typeof source === 'function' ? await source(request) : source;
    if (Array.isArray(value)) {
      return { goal: request.goal, steps: value };
    }
    return value;
  };
}

export interface DeclaredToolStepResolverOptions {
  /** 单步 B 固定成本（默认沿用规划器配置） */
  stepCost?: number;
}

/**
 * 参考执行器：计划步骤只声明一个工具时，用 B 跑「调用工具 → 收敛」两步。
 *
 * 这是最小可用实现；需要多工具 / 条件分支的步骤应由场景提供自己的 resolver，
 * 但最终仍只能经 `ctx.tools`（由 B 的 decide 返回 action=tool）执行。
 */
export function createDeclaredToolStepResolver(
  options: DeclaredToolStepResolverOptions = {},
): TaskPlanStepResolver {
  return (_ctx, step): TaskPlanStepExecution => {
    if (!step.tool) {
      throw new KernelError('PLAN_INVALID', `计划步骤 ${step.id} 未声明 tool，无法使用声明式执行器`);
    }
    const tool = step.tool;
    const args = step.args ?? {};
    const decide: BoundedDecide = async (_innerCtx, state) => {
      if (state.turn === 1) {
        return { action: 'tool', tool, args };
      }
      return { action: 'finish', output: state.scratch };
    };
    return { decide, budget: step.budget, stepCost: options.stepCost };
  };
}
