import {
  chatCompletion,
  type ChatCompletionOptions,
  type ChatCompletionResult,
  type ChatMessage,
} from '@/lib/litellm';
import { KernelError } from '../errors';
import type { PlanGenerationRequest, TaskPlan, TaskPlanGenerator } from './contracts';

export interface LlmAvailableTool {
  name: string;
  description?: string;
  input_schema?: Record<string, unknown>;
}

export interface LlmCompensationStep {
  step_id: string;
  description?: string;
}

export interface LlmTaskPlanOptions {
  /** models 表 / model_aliases 中可解析的模型别名 */
  model_alias: string;
  temperature?: number;
  max_tokens?: number;
  timeout_ms?: number;
  system_prompt?: string;
  /** 场景 manifest 中可用的工具（模型只能从中选择） */
  available_tools?: LlmAvailableTool[];
  /** manifest 中声明了 compensate 的正向步骤（模型只能从中选择） */
  compensation_steps?: LlmCompensationStep[];
  /** 单次计划最多步骤（提示用；硬上限仍由 guard 校验） */
  max_steps?: number;
}

export interface LlmTaskPlanDeps {
  /** 测试注入；默认走现有 chatCompletion */
  chat?: (
    model: string,
    messages: ChatMessage[],
    options: ChatCompletionOptions,
  ) => Promise<ChatCompletionResult>;
}

/**
 * LLM 计划生成器：只产出显式计划数据，不直接执行任何动作。
 *
 * - 走现有模型调用（chatCompletion / 模型别名解析 / 记账 / 降级）；
 * - 产出的 JSON 仍由 runner 统一 normalize + validate，非法计划进入重规划；
 * - 工具最终仍由 B 的统一工具出口校验与执行。
 */
export function createLlmTaskPlanGenerator(
  options: LlmTaskPlanOptions,
  deps: LlmTaskPlanDeps = {},
): TaskPlanGenerator {
  const chat = deps.chat ?? chatCompletion;

  return async (ctx, request: PlanGenerationRequest): Promise<TaskPlan> => {
    const modelAlias = String(options.model_alias ?? '').trim();
    if (!modelAlias) {
      throw new KernelError('PLAN_GENERATION_FAILED', 'LLM 规划器缺少 model_alias');
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: options.system_prompt ?? defaultSystemPrompt() },
      { role: 'user', content: buildUserPrompt(options, request) },
    ];

    let result: ChatCompletionResult;
    try {
      result = await chat(modelAlias, messages, {
        temperature: options.temperature,
        max_tokens: options.max_tokens,
        timeout: options.timeout_ms,
        response_format: { type: 'json_object' },
        source: 'other',
        tenantId: ctx.tenantId,
        instanceId: ctx.instanceId ?? undefined,
      });
    } catch (err) {
      throw new KernelError(
        'PLAN_GENERATION_FAILED',
        `LLM 计划生成调用失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!result.success || !result.data) {
      throw new KernelError(
        'PLAN_GENERATION_FAILED',
        `LLM 计划生成失败：${result.error?.message ?? '模型未返回内容'}`,
      );
    }

    const parsed = parseJsonObject(result.data.content);
    if (!parsed) {
      throw new KernelError('PLAN_GENERATION_FAILED', 'LLM 未返回合法 JSON 计划');
    }
    return parsed as unknown as TaskPlan;
  };
}

function defaultSystemPrompt(): string {
  return [
    '你是后台治理层的任务规划器，只能输出显式计划 JSON。',
    '不要输出解释、Markdown 代码块或任何 JSON 之外的文字。',
    '计划中的步骤必须是有序、可审计的数据，不得包含可执行代码。',
    '每一步只声明一个工具；工具必须来自 available_tools。',
    '不确定时减少步骤，不要臆造工具或参数。',
  ].join('\n');
}

function buildUserPrompt(options: LlmTaskPlanOptions, request: PlanGenerationRequest): string {
  const maxSteps = Math.max(1, Math.min(Number(options.max_steps) || 8, 16));
  const schema = {
    goal: '与原目标一致',
    steps: [
      {
        id: 's1',
        title: '简短标题',
        intent: '本步要达成的目标',
        tool: 'available_tools 中的工具名',
        args: { '按该工具 input_schema 填写': true },
        compensate_steps: ['可选：compensation_steps 中的正向步骤 id'],
      },
    ],
    notes: '可选说明',
  };
  const payload = {
    goal: request.goal,
    input: request.input,
    attempt: request.attempt,
    max_steps: maxSteps,
    available_tools: options.available_tools ?? [],
    compensation_steps: options.compensation_steps ?? [],
    previous_plan: request.previousPlan,
    completed_steps: request.completedSteps.map((step) => step.id),
    failure: request.failure,
  };
  return [
    `请为以下任务生成最多 ${maxSteps} 步的显式计划。`,
    `输出 JSON 结构示例：${JSON.stringify(schema)}`,
    `任务上下文：${JSON.stringify(payload)}`,
    request.failure
      ? `上一次失败信息：${JSON.stringify(request.failure)}。请据此调整计划；不要重复已完成的步骤。`
      : '这是首次生成计划。',
  ].join('\n');
}

/** 容忍 ```json 包裹与前后杂讯，只取第一个完整 JSON 对象。 */
function parseJsonObject(content: string): Record<string, unknown> | null {
  if (typeof content !== 'string' || !content.trim()) return null;
  const text = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const direct = JSON.parse(text) as unknown;
    return isPlainObject(direct) ? direct : null;
  } catch {
    // 继续尝试从文本中截取
  }
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, index + 1)) as unknown;
          return isPlainObject(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
