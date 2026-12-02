import type { TaskPlan, TaskPlanStep } from './contracts';

const STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const MAX_TITLE_CHARS = 200;
const MAX_INTENT_CHARS = 2000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 把生成器返回值收敛成计划结构。
 * 只做形状归一，不做业务解释；非法字段保留给 validatePlan 报告，便于重规划反馈。
 */
export function normalizePlan(raw: unknown, fallbackGoal: string): TaskPlan {
  if (!isPlainObject(raw)) {
    return { goal: fallbackGoal, steps: [], notes: null };
  }
  const goal =
    typeof raw.goal === 'string' && raw.goal.trim() ? raw.goal.trim() : fallbackGoal.trim();
  const steps = Array.isArray(raw.steps)
    ? raw.steps.map((step) => {
        if (!isPlainObject(step)) return step as unknown as TaskPlanStep;
        // LLM 只输出 compensate_steps 列表；统一收敛成形态 C 需要的正向步骤结构
        if (!Array.isArray(step.compensation) && Array.isArray(step.compensate_steps)) {
          return {
            ...step,
            compensation: step.compensate_steps
              .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
              .map((item) => ({ stepId: item.trim() })),
          } as unknown as TaskPlanStep;
        }
        return step as unknown as TaskPlanStep;
      })
    : [];
  return {
    goal,
    steps,
    notes: typeof raw.notes === 'string' ? raw.notes : null,
  };
}

/**
 * 计划结构校验（纯函数）。
 *
 * 规则是「显式」的底线：步骤有序、id 唯一、数量受计划预算约束；
 * 工具是否可用不在这里判断——由 B 的统一工具出口按 manifest 声明与授权强制。
 */
export function validatePlan(plan: TaskPlan, maxPlanSteps: number): string[] {
  const errors: string[] = [];
  if (!plan.goal || !plan.goal.trim()) errors.push('计划缺少 goal');
  if (!Array.isArray(plan.steps)) {
    errors.push('计划必须包含 steps 数组');
    return errors;
  }
  if (plan.steps.length === 0) errors.push('计划至少包含一个步骤');
  if (plan.steps.length > maxPlanSteps) {
    errors.push(`计划步骤数 ${plan.steps.length} 超过上限 ${maxPlanSteps}`);
  }

  const seen = new Set<string>();
  plan.steps.forEach((step, index) => {
    const at = `第 ${index + 1} 步`;
    if (!isPlainObject(step)) {
      errors.push(`${at}必须是对象`);
      return;
    }
    const id = typeof step.id === 'string' ? step.id.trim() : '';
    if (!id) {
      errors.push(`${at}缺少 id`);
    } else if (!STEP_ID_PATTERN.test(id)) {
      errors.push(`${at} id 不合法：${id}（允许字母数字与 _ . : -）`);
    } else if (seen.has(id)) {
      errors.push(`${at} id 重复：${id}`);
    } else {
      seen.add(id);
    }

    if (typeof step.title !== 'string' || !step.title.trim()) {
      errors.push(`${at}缺少 title`);
    } else if (step.title.length > MAX_TITLE_CHARS) {
      errors.push(`${at} title 超过 ${MAX_TITLE_CHARS} 字符`);
    }

    if (typeof step.intent !== 'string' || !step.intent.trim()) {
      errors.push(`${at}缺少 intent`);
    } else if (step.intent.length > MAX_INTENT_CHARS) {
      errors.push(`${at} intent 超过 ${MAX_INTENT_CHARS} 字符`);
    }

    if (step.tool !== undefined && step.tool !== null) {
      if (typeof step.tool !== 'string' || !step.tool.trim()) {
        errors.push(`${at} tool 必须是非空字符串或 null`);
      }
    }

    if (step.args !== undefined && step.args !== null && !isPlainObject(step.args)) {
      errors.push(`${at} args 必须是 JSON 对象`);
    }

    if (step.budget !== undefined && step.budget !== null && !isPlainObject(step.budget)) {
      errors.push(`${at} budget 必须是对象`);
    }

    if (step.compensation !== undefined && step.compensation !== null) {
      if (!Array.isArray(step.compensation)) {
        errors.push(`${at} compensation 必须是数组`);
      } else {
        step.compensation.forEach((item, itemIndex) => {
          if (!isPlainObject(item) || typeof item.stepId !== 'string' || !item.stepId.trim()) {
            errors.push(`${at} compensation[${itemIndex}] 缺少 stepId`);
          }
        });
      }
    }
  });

  return errors;
}
