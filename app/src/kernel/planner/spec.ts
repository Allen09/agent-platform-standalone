import type { BoundedLoopBudget } from '@/shapes/b-bounded-loop/contracts';
import { KernelError } from '../errors';
import { createDeclaredToolStepResolver } from './generators';
import { createLlmTaskPlanGenerator } from './llm';
import type { TaskPlannerSpec } from './contracts';

/** 可持久化到 `kernel_task_plans.planner_options` 的最小重建选项。 */
export interface PlannerRuntimeOptions {
  model_alias?: string;
  available_tools?: Array<{
    name: string;
    description?: string;
    input_schema?: Record<string, unknown>;
  }>;
  compensation_steps?: Array<{ step_id: string; description?: string }>;
  temperature?: number;
  max_tokens?: number;
  timeout_ms?: number;
  system_prompt?: string;
  max_steps?: number;
  step_cost?: number;
  shape_step_id?: string;
  step_budget?: BoundedLoopBudget;
}

export function plannerOptionsOf(raw: unknown): PlannerRuntimeOptions {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as PlannerRuntimeOptions;
}

/**
 * 用「LLM 生成计划 + 声明式单工具执行」组装最小可运行规划器。
 *
 * 生成的计划仍由 runner 统一校验、落库、重规划；
 * 工具动作仍由 B 的统一工具出口执行（授权、策略、审计、预算都不绕过）。
 */
export function buildToolPlannerSpec(
  goal: string,
  options: PlannerRuntimeOptions,
  maxPlanSteps: number,
): TaskPlannerSpec {
  if (!options.model_alias) {
    throw new KernelError('PLAN_GENERATION_FAILED', '缺少 model_alias，无法构造 LLM 规划器');
  }
  return {
    goal,
    generatePlan: createLlmTaskPlanGenerator({
      model_alias: options.model_alias,
      available_tools: options.available_tools,
      compensation_steps: options.compensation_steps,
      temperature: options.temperature,
      max_tokens: options.max_tokens,
      timeout_ms: options.timeout_ms,
      system_prompt: options.system_prompt,
      max_steps: options.max_steps ?? maxPlanSteps,
    }),
    resolveStep: createDeclaredToolStepResolver({ stepCost: options.step_cost }),
    stepBudget: options.step_budget,
    stepCost: options.step_cost,
    shapeStepId: options.shape_step_id ?? 'task_planner',
    driver: 'llm',
    plannerOptions: options as Record<string, unknown>,
  };
}
