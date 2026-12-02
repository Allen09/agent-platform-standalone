import { runDeterministicStep } from '@/shapes/a-deterministic';
import {
  SHAPE_AVAILABILITY,
  type KernelContext,
  type ManifestFlow,
  type ManifestStep,
  type ScenarioManifest,
  type ScenarioPack,
  type ShapeType,
} from './contracts';
import { KernelError } from './errors';
import { invokeHandler } from './invoke';
import { runSafeRevert } from './safe-revert';

/** 流程最多嵌套两层（顶层 flow + 一层子 flow）；超过即视为组合非法 */
export const MAX_FLOW_DEPTH = 2;

function flowError(message: string, details?: Record<string, unknown>): KernelError {
  return new KernelError('FLOW_COMPOSITION_INVALID', message, { details });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 按 manifest.when 选中流程；未命中时回退默认流程（没有 flows 时返回 null，走旧 entry） */
export function resolveFlow(
  manifest: ScenarioManifest,
  input: Record<string, unknown>,
): ManifestFlow | null {
  const flows = manifest.flows ?? [];
  if (flows.length === 0) return null;
  for (const flow of flows) {
    if (!flow.when || flow.default) continue;
    const actual = input[flow.when.field];
    if (actual === undefined || actual === null) continue;
    if (String(actual) === flow.when.equals) return flow;
  }
  return flows.find((flow) => flow.default === true) ?? null;
}

interface FlowIndex {
  flowByKey: Map<string, ManifestFlow>;
  shapeById: Map<string, ManifestStep>;
}

function buildIndex(manifest: ScenarioManifest): FlowIndex {
  return {
    flowByKey: new Map((manifest.flows ?? []).map((flow) => [flow.key, flow])),
    shapeById: new Map((manifest.shapes ?? []).map((step) => [step.id, step])),
  };
}

function collectShapes(
  key: string,
  depth: number,
  index: FlowIndex,
  visiting: Set<string>,
): Set<ShapeType> {
  if (depth > MAX_FLOW_DEPTH) {
    throw flowError(`流程嵌套超过 ${MAX_FLOW_DEPTH} 层：${key}`, {
      reason: 'nesting_too_deep',
      flow: key,
      depth,
      maxDepth: MAX_FLOW_DEPTH,
    });
  }
  if (visiting.has(key)) {
    throw flowError(`流程存在循环引用：${key}`, { reason: 'flow_cycle', flow: key });
  }
  const flow = index.flowByKey.get(key);
  if (!flow) {
    throw flowError(`流程不存在：${key}`, { reason: 'flow_not_found', flow: key });
  }

  visiting.add(key);
  const shapes = new Set<ShapeType>();
  for (const ref of flow.steps ?? []) {
    if (ref.flow) {
      for (const shape of collectShapes(ref.flow, depth + 1, index, visiting)) shapes.add(shape);
    } else if (ref.step) {
      const step = index.shapeById.get(ref.step);
      if (step) shapes.add(step.type);
    }
  }
  visiting.delete(key);
  return shapes;
}

/**
 * 准入期组合合法性校验（纯校验，不落库）。
 *
 * 规则：
 *   1. 必须声明 flows，且恰好一个默认流程；非默认流程必须有 when 选择器；
 *   2. 步骤只能引用已声明的形态步骤或另一个流程，prepare/finalize/handler 必须已注册；
 *   3. 嵌套深度不超过 2 层（flow → 子 flow），禁止循环引用；
 *   4. 同一个流程（含其嵌套子流程）不得同时出现形态 B 与形态 C —— B 内嵌 C 拒绝；
 *      A→C 这类顺序组合合法；
 *   5. 组合里出现的形态必须在 SHAPE_AVAILABILITY 中开放。
 *
 * 校验发生在准入阶段：非法组合不会等到运行到一半才报错。
 */
export function validateFlowComposition(pack: ScenarioPack): void {
  const manifest = pack.manifest;
  const flows = manifest.flows ?? [];
  if (flows.length === 0) {
    throw flowError('manifest.flows 不能为空：必须用声明式流程描述执行路径', {
      reason: 'flows_missing',
      scenarioKey: manifest.key,
    });
  }

  const index = buildIndex(manifest);

  for (const flow of flows) {
    if (!flow.key) {
      throw flowError('流程缺少 key', { reason: 'flow_key_missing', scenarioKey: manifest.key });
    }
    if (index.flowByKey.get(flow.key) !== flow) {
      throw flowError(`流程 key 重复：${flow.key}`, { reason: 'flow_key_duplicate', flow: flow.key });
    }
  }

  const defaults = flows.filter((flow) => flow.default === true);
  if (defaults.length !== 1) {
    throw flowError('必须且只能声明一个默认流程（default=true）', {
      reason: 'default_flow_count',
      count: defaults.length,
    });
  }
  if (defaults[0].when) {
    throw flowError('默认流程不能声明 when 选择器', {
      reason: 'default_flow_selector',
      flow: defaults[0].key,
    });
  }

  const selectors = new Set<string>();
  for (const flow of flows) {
    if (flow.default) continue;
    if (!flow.when || !flow.when.field || !flow.when.equals) {
      throw flowError(`非默认流程必须声明 when 选择器：${flow.key}`, {
        reason: 'flow_selector_missing',
        flow: flow.key,
      });
    }
    const signature = `${flow.when.field}=${flow.when.equals}`;
    if (selectors.has(signature)) {
      throw flowError(`流程选择器重复：${signature}`, {
        reason: 'flow_selector_duplicate',
        flow: flow.key,
        selector: flow.when,
      });
    }
    selectors.add(signature);
  }

  for (const flow of flows) {
    if (!flow.steps || flow.steps.length === 0) {
      throw flowError(`流程没有步骤：${flow.key}`, { reason: 'flow_steps_empty', flow: flow.key });
    }
    if (flow.handler && !pack.handlers[flow.handler]) {
      throw new KernelError('HANDLER_NOT_FOUND', `流程处理器未注册：${flow.handler}`, {
        details: { flow: flow.key, handler: flow.handler },
      });
    }
    if (flow.finalize && !pack.handlers[flow.finalize]) {
      throw new KernelError('HANDLER_NOT_FOUND', `流程收尾处理器未注册：${flow.finalize}`, {
        details: { flow: flow.key, handler: flow.finalize },
      });
    }
    if (flow.resume && !pack.handlers[flow.resume]) {
      throw new KernelError('HANDLER_NOT_FOUND', `断点恢复处理器未注册：${flow.resume}`, {
        details: { flow: flow.key, handler: flow.resume },
      });
    }

    for (const ref of flow.steps) {
      const hasStep = Boolean(ref.step);
      const hasFlow = Boolean(ref.flow);
      if (hasStep === hasFlow) {
        throw flowError(`流程步骤必须且只能声明 step 或 flow：${flow.key}`, {
          reason: 'flow_step_ambiguous',
          flow: flow.key,
          step: ref.step ?? null,
          targetFlow: ref.flow ?? null,
        });
      }
      if (ref.step) {
        const step = index.shapeById.get(ref.step);
        if (!step) {
          throw flowError(`流程引用了未声明的形态步骤：${ref.step}`, {
            reason: 'flow_step_not_declared',
            flow: flow.key,
            step: ref.step,
          });
        }
        if (!SHAPE_AVAILABILITY[step.type]?.available) {
          throw flowError(`流程引用了未开放的形态：${step.type}`, {
            reason: 'flow_shape_unavailable',
            flow: flow.key,
            step: ref.step,
            shape: step.type,
          });
        }
      }
      if (ref.flow && !index.flowByKey.has(ref.flow)) {
        throw flowError(`流程引用了不存在的子流程：${ref.flow}`, {
          reason: 'flow_ref_not_found',
          flow: flow.key,
          targetFlow: ref.flow,
        });
      }
      if (ref.prepare && !pack.handlers[ref.prepare]) {
        throw new KernelError('HANDLER_NOT_FOUND', `准备处理器未注册：${ref.prepare}`, {
          details: { flow: flow.key, handler: ref.prepare },
        });
      }
    }
  }

  // 组合闭包：深度 / 环 / B+C 冲突
  for (const flow of flows) {
    const shapes = collectShapes(flow.key, 1, index, new Set<string>());
    if (shapes.has('B') && shapes.has('C')) {
      throw flowError(`形态 B 不能与形态 C 组合（B 内嵌 C）：${flow.key}`, {
        reason: 'b_embeds_c',
        flow: flow.key,
        shapes: Array.from(shapes),
      });
    }
  }
}

interface ShapeRunnerArgs {
  ctx: KernelContext;
  pack: ScenarioPack;
  step: ManifestStep;
  input: Record<string, unknown>;
  flowKey: string;
}

type ShapeRunner = (args: ShapeRunnerArgs) => Promise<unknown>;

function requireHandler(args: ShapeRunnerArgs): string {
  if (!args.step.handler) {
    throw new KernelError(
      'SHAPE_CONTRACT_VIOLATION',
      `形态 ${args.step.type} 步骤缺少处理器：${args.step.id}`,
      { details: { stepId: args.step.id, shape: args.step.type } },
    );
  }
  return args.step.handler;
}

/**
 * 形态 runner 注册表：内核按 manifest 声明的步骤形态分发。
 *
 * - A：内核直接驱动确定性工作流（runDeterministicStep），必要时由 shapes/a 开审批；
 * - B/C/D/F：形态语义由场景声明的处理器承载（有界循环 / Saga 正向步 / 事件反应 / 批处理条目）；
 * - E：内核直接开审批单，停在等待态。
 */
const SHAPE_RUNNERS: Record<ShapeType, ShapeRunner> = {
  A: async ({ ctx, pack, step, input }) => {
    if (!step.workflow_id) {
      throw new KernelError('SHAPE_CONTRACT_VIOLATION', `形态 A 步骤缺少 workflow_id：${step.id}`, {
        details: { stepId: step.id },
      });
    }
    return runDeterministicStep(
      ctx,
      {
        stepId: step.id,
        workflowId: step.workflow_id,
        graph: pack.graph,
        approvalStepId: step.approval_step,
        assigneeRule: step.assignee ?? 'org_manager',
        timeoutSeconds: step.timeout_seconds,
        timeoutAction: step.on_timeout,
        prompt: typeof input.approval_prompt === 'string' ? input.approval_prompt : undefined,
      },
      input,
    );
  },
  B: async (args) => invokeHandler(args.ctx, args.pack, requireHandler(args), args.input),
  C: async (args) => invokeHandler(args.ctx, args.pack, requireHandler(args), args.input),
  D: async (args) => invokeHandler(args.ctx, args.pack, requireHandler(args), args.input),
  F: async (args) => invokeHandler(args.ctx, args.pack, requireHandler(args), args.input),
  E: async ({ ctx, pack, step, input, flowKey }) => {
    if (step.handler) return invokeHandler(ctx, pack, step.handler, input);
    if (!ctx.instanceId) {
      throw new KernelError('SHAPE_CONTRACT_VIOLATION', '形态 E 必须在实例上下文内执行', {
        details: { stepId: step.id },
      });
    }
    // 审批卡：把人工决策需要看的输入字段落成三列（原始 / 修正后 / 当前）。
    // 原始与当前在打开时都等于提交值，审批人修正后由 decide 回写 revised/current。
    // 实例启动接口把业务输入包在 `input.input` 里，这里优先取内层。
    const cardInput = isRecord(input)
      ? {
          ...(isRecord(input.input) ? input.input : {}),
          ...Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'input')),
        }
      : {};
    const cardSource = Object.fromEntries(
      Object.entries(cardInput).filter(
        ([key]) => key !== 'item_id' && key !== 'approval_prompt',
      ),
    );
    const approval = await ctx.approval.open({
      instanceId: ctx.instanceId,
      stepId: step.id,
      runId: `flow:${ctx.instanceId}:${flowKey}`,
      nodeId: step.id,
      prompt:
        typeof cardInput.approval_prompt === 'string'
          ? cardInput.approval_prompt
          : step.description ?? `${step.id} 待审批`,
      assigneeRule: step.assignee,
      timeoutSeconds: step.timeout_seconds,
      timeoutAction: step.on_timeout,
      card:
        Object.keys(cardSource).length > 0
          ? { original: cardSource, revised: cardSource, current: cardSource }
          : undefined,
    });
    return { status: 'waiting_approval', approval_id: approval.id, step_id: step.id };
  },
};

function isTerminalResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const status = value.status;
  return status === 'waiting_approval' || status === 'failed' || status === 'rejected';
}

export interface FlowExecutionResult {
  flowKey: string;
  result: unknown;
  outputs: unknown[];
  /** 本次是否从 checkpoint 断点恢复 */
  resumed?: boolean;
  /** 恢复时的起始步骤下标 */
  startIndex?: number;
  /** 断点已标记完成（没有执行任何步骤） */
  alreadyCompleted?: boolean;
}

/**
 * 执行声明式流程。
 *
 * 顺序：prepare（可短路）→ 形态 runner → 汇总输出 → finalize（可选）。
 * 多步骤流程里，某一步停在等待审批/失败/拒绝时不再继续执行后续步骤；
 * 租户上下文（ctx）原样透传，编排层不引入任何绕过租户条件的查询。
 *
 * 断点：顶层流程（depth=1 且有实例上下文）在每一步前后落 checkpoint，
 * 恢复时从 stepIndex 继续，已完成步骤不重跑；cursor 保存流程输入。
 */
export async function executeFlow(args: {
  ctx: KernelContext;
  pack: ScenarioPack;
  flow: ManifestFlow;
  input: Record<string, unknown>;
  depth?: number;
  /** 从 checkpoint 断点恢复（已完成步骤不重跑） */
  resume?: boolean;
}): Promise<FlowExecutionResult> {
  const { ctx, pack, flow } = args;
  const depth = args.depth ?? 1;
  if (depth > MAX_FLOW_DEPTH) {
    throw flowError(`流程嵌套超过 ${MAX_FLOW_DEPTH} 层：${flow.key}`, {
      reason: 'nesting_too_deep',
      flow: flow.key,
      depth,
      maxDepth: MAX_FLOW_DEPTH,
    });
  }

  const index = buildIndex(pack.manifest);
  await ctx.trace.event('flow_started', 'kernel.flow', { flow: flow.key, depth });

  const instanceId = ctx.instanceId;
  const runId = depth === 1 && instanceId ? `flow:${instanceId}:${flow.key}` : null;

  if (flow.handler) {
    if (runId) {
      await ctx.checkpoints.save({
        runId,
        flowKey: flow.key,
        stepIndex: 0,
        stepId: flow.handler,
        input: args.input,
        outputs: [],
        status: 'running',
      });
    }
    const result = await invokeHandler(ctx, pack, flow.handler, args.input);
    if (runId) {
      await ctx.checkpoints.save({
        runId,
        flowKey: flow.key,
        stepIndex: flow.steps.length,
        stepId: null,
        input: args.input,
        outputs: [result],
        status: 'completed',
      });
    }
    await ctx.trace.event('flow_completed', 'kernel.flow', { flow: flow.key, driver: flow.handler });
    return { flowKey: flow.key, result, outputs: [] };
  }

  const outputs: unknown[] = [];
  let flowInput = { ...args.input };
  let startIndex = 0;
  let resumed = false;

  // ---------- 断点恢复：cursor 原样还原，已完成步骤不重跑 ----------
  if (runId && args.resume) {
    const checkpoint = await ctx.checkpoints.get(runId);
    if (checkpoint) {
      if (checkpoint.status === 'completed') {
        return {
          flowKey: flow.key,
          result: checkpoint.outputs.length > 0 ? checkpoint.outputs[checkpoint.outputs.length - 1] : null,
          outputs: checkpoint.outputs,
          resumed: true,
          startIndex: checkpoint.stepIndex,
          alreadyCompleted: true,
        };
      }
      startIndex = Math.min(checkpoint.stepIndex, flow.steps.length);
      flowInput = { ...(checkpoint.cursor ?? {}) };
      outputs.push(...(Array.isArray(checkpoint.outputs) ? checkpoint.outputs : []));
      resumed = true;
      await ctx.trace.event('flow_resumed', 'kernel.flow', {
        flow: flow.key,
        step_index: startIndex,
        step_id: checkpoint.stepId,
      });
    }
  }

  for (let i = startIndex; i < flow.steps.length; i += 1) {
    const ref = flow.steps[i];

    // 执行前落 checkpoint：崩溃时 step_id 指向正在执行的步骤，恢复会重跑该步（步骤需幂等）
    if (runId) {
      await ctx.checkpoints.save({
        runId,
        flowKey: flow.key,
        stepIndex: i,
        stepId: ref.flow ?? ref.step ?? null,
        input: flowInput,
        outputs,
        status: 'running',
      });
    }

    if (ref.flow) {
      const sub = index.flowByKey.get(ref.flow);
      if (!sub) {
        throw flowError(`流程引用了不存在的子流程：${ref.flow}`, {
          reason: 'flow_ref_not_found',
          flow: flow.key,
          targetFlow: ref.flow,
        });
      }
      const nested = await executeFlow({
        ctx,
        pack,
        flow: sub,
        input: flowInput,
        depth: depth + 1,
      });
      outputs.push(nested.result);
      if (isRecord(nested.result)) flowInput = { ...flowInput, ...nested.result };
      if (runId) {
        await ctx.checkpoints.save({
          runId,
          flowKey: flow.key,
          stepIndex: i + 1,
          stepId: null,
          input: flowInput,
          outputs,
          status: i + 1 >= flow.steps.length ? 'completed' : 'running',
        });
      }
      continue;
    }

    const step = index.shapeById.get(ref.step as string);
    if (!step) {
      throw flowError(`流程引用了未声明的形态步骤：${String(ref.step)}`, {
        reason: 'flow_step_not_declared',
        flow: flow.key,
        step: ref.step,
      });
    }

    let stepInput = { ...flowInput };
    if (ref.prepare) {
      const prepared = await invokeHandler(ctx, pack, ref.prepare, flowInput);
      if (isRecord(prepared) && prepared.stop_flow === true) {
        const result = 'result' in prepared ? prepared.result : null;
        outputs.push(result);
        if (runId) {
          await ctx.checkpoints.save({
            runId,
            flowKey: flow.key,
            stepIndex: i + 1,
            stepId: null,
            input: flowInput,
            outputs,
            status: 'completed',
          });
        }
        await ctx.trace.event('flow_stopped', 'kernel.flow', {
          flow: flow.key,
          step: step.id,
          reason: 'prepare_stop',
        });
        return { flowKey: flow.key, result, outputs, resumed, startIndex };
      }
      if (prepared !== undefined && prepared !== null) {
        const patch = isRecord(prepared) ? prepared : { prepared_value: prepared };
        stepInput = { ...stepInput, ...patch };
        // 准备阶段的业务字段（claim_id / amount_cents …）要留给后续步骤使用
        flowInput = { ...flowInput, ...patch };
      }
    }

    let out: unknown;
    try {
      out = await SHAPE_RUNNERS[step.type]({
        ctx,
        pack,
        step,
        input: stepInput,
        flowKey: flow.key,
      });
    } catch (err) {
      // 顶层流程失败：先按声明把状态收敛到安全值，再把原始错误抛给调用方
      if (depth === 1) {
        await runSafeRevert({
          ctx,
          pack,
          flowKey: flow.key,
          stepId: step.id,
          trigger: 'failed',
          reason: err instanceof Error ? err.message : String(err),
          input: stepInput,
        }).catch((revertErr) => {
          console.warn(
            '[kernel/flow] safe revert failed:',
            revertErr instanceof Error ? revertErr.message : String(revertErr),
          );
        });
      }
      throw err;
    }
    outputs.push(out);
    if (isRecord(out)) flowInput = { ...flowInput, ...out };

    // 终态失败/拒绝同样视为「流程失败」，按声明回到安全值
    if (
      depth === 1 &&
      isRecord(out) &&
      (out.status === 'failed' || out.status === 'rejected')
    ) {
      await runSafeRevert({
        ctx,
        pack,
        flowKey: flow.key,
        stepId: step.id,
        trigger: out.status,
        reason:
          typeof out.error === 'string'
            ? out.error
            : typeof out.reason === 'string'
              ? out.reason
              : `步骤返回终态 ${out.status}`,
        input: stepInput,
      }).catch((revertErr) => {
        console.warn(
          '[kernel/flow] safe revert failed:',
          revertErr instanceof Error ? revertErr.message : String(revertErr),
        );
      });
    }

    // 执行后落 checkpoint：步骤已完成，崩溃后不会重跑
    if (runId) {
      await ctx.checkpoints.save({
        runId,
        flowKey: flow.key,
        stepIndex: i + 1,
        stepId: null,
        input: flowInput,
        outputs,
        status: i + 1 >= flow.steps.length ? 'completed' : 'running',
      });
    }

    if (isTerminalResult(out) && flow.steps.length > 1) break;
  }

  const result = flow.finalize
    ? await invokeHandler(ctx, pack, flow.finalize, { input: flowInput, outputs })
    : outputs.length > 0
      ? outputs[outputs.length - 1]
      : null;

  if (runId) {
    await ctx.checkpoints.save({
      runId,
      flowKey: flow.key,
      stepIndex: outputs.length,
      stepId: null,
      input: flowInput,
      outputs,
      status: 'completed',
    });
  }

  await ctx.trace.event('flow_completed', 'kernel.flow', {
    flow: flow.key,
    steps: outputs.length,
  });
  return { flowKey: flow.key, result, outputs, resumed, startIndex };
}
