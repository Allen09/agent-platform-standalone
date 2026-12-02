import { runBoundedLoop } from '@/shapes/b-bounded-loop';
import type { BoundedLoopResult } from '@/shapes/b-bounded-loop/contracts';
import type { AuditCategory, CompensationResult, KernelContext } from '../contracts';
import { KernelError } from '../errors';
import { newId, sha256, stableStringify } from '../util';
import type {
  PlanFailureFeedback,
  PlanGenerationRequest,
  TaskPlan,
  TaskPlanResult,
  TaskPlanStatus,
  TaskPlanStep,
  TaskPlanStepExecution,
  TaskPlanStepRecord,
  TaskPlanStopReason,
  TaskPlanStore,
  TaskPlanUsage,
  TaskPlannerDeps,
  TaskPlannerSpec,
  TaskPlanResumeState,
} from './contracts';
import {
  createTaskPlanGuard,
  isPlannerBudgetStop,
  mergeLoopBudget,
  type RemainingLoopBudget,
} from './guard';
import { createDbTaskPlanStore } from './store';
import { normalizePlan, validatePlan } from './validate';

const PLAN_FAILURE_STEP_ID = '__plan__';

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeStepCost(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 1;
}

function failureOf(
  step: TaskPlanStep,
  stopReason: string,
  error: string | null,
  loop: BoundedLoopResult | null,
): PlanFailureFeedback {
  return {
    stepId: step.id,
    title: step.title,
    stopReason,
    error,
    sessionId: loop?.sessionId ?? null,
    steps: loop?.steps ?? 0,
    toolCalls: loop?.toolCalls ?? 0,
    costUnits: loop?.costUnits ?? 0,
    durationMs: loop?.durationMs ?? 0,
  };
}

function syntheticFailure(stopReason: string, error: string | null): PlanFailureFeedback {
  return {
    stepId: PLAN_FAILURE_STEP_ID,
    title: '计划生成',
    stopReason,
    error,
    sessionId: null,
    steps: 0,
    toolCalls: 0,
    costUnits: 0,
    durationMs: 0,
  };
}

async function appendAudit(
  ctx: KernelContext,
  planId: string,
  instanceId: string,
  category: AuditCategory,
  action: string,
  result: 'success' | 'failure' | 'denied',
  payload: Record<string, unknown>,
): Promise<void> {
  await ctx.audit.append({
    category,
    action,
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'kernel_task_plan',
    resourceId: planId,
    instanceId,
    runId: planId,
    result,
    payload,
  });
}

async function traceEvent(
  ctx: KernelContext,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await ctx.trace.event(type, 'task_planner', payload);
  } catch (err) {
    // trace 是观测通道，失败不能覆盖已经发生的执行事实
    console.warn('[kernel/planner] trace failed:', messageOf(err));
  }
}

function planDigest(plan: TaskPlan): string {
  return sha256(stableStringify(plan));
}

interface StepExtra {
  approvalId?: string | null;
  compensation?: CompensationResult | null;
  compensationError?: string | null;
}

function stepRecord(
  planId: string,
  attempt: number,
  step: TaskPlanStep,
  status: TaskPlanStepRecord['status'],
  stopReason: string,
  loop: BoundedLoopResult | null,
  output: unknown,
  error: string | null,
  extra: StepExtra = {},
): TaskPlanStepRecord {
  return {
    planId,
    attempt,
    stepId: step.id,
    title: step.title,
    status,
    stopReason,
    sessionId: loop?.sessionId ?? null,
    steps: loop?.steps ?? 0,
    toolCalls: loop?.toolCalls ?? 0,
    costUnits: loop?.costUnits ?? 0,
    durationMs: loop?.durationMs ?? 0,
    output,
    error,
    approvalId: extra.approvalId ?? null,
    compensationId: extra.compensation?.id ?? null,
    compensationStatus: extra.compensation?.status ?? null,
    compensationError: extra.compensationError ?? extra.compensation?.error ?? null,
  };
}

/**
 * 执行一个显式计划（P3.2）。
 *
 * 控制流：
 *   生成计划 → 校验 → 逐步交给形态 B 执行 → 任一步失败在上限内重规划 → 收敛。
 *
 * 强制边界：
 *   - 计划级轮次 / 工具次数 / 时长 / 预算跨步骤累计（guard.ts）；
 *   - 单步 B 预算只能收紧计划剩余预算；
 *   - 重规划次数有硬上限（默认 2，内核上限 3）；
 *   - 所有计划生成、拒绝、重规划、步骤起止、最终收敛都写内核审计。
 */
export async function runTaskPlan(
  ctx: KernelContext,
  spec: TaskPlannerSpec,
  input: Record<string, unknown>,
  deps: TaskPlannerDeps = {},
): Promise<TaskPlanResult> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '任务规划器必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const resume: TaskPlanResumeState | null = deps.resume ?? null;
  const planId = resume?.planId ?? newId('tp');
  const store: TaskPlanStore = deps.store ?? createDbTaskPlanStore();
  const runLoop = deps.runLoop ?? runBoundedLoop;
  const guard = createTaskPlanGuard(resume?.budget ?? spec.budget, { used: resume?.usage });
  const goal = String(resume?.goal ?? spec.goal ?? '').trim();
  if (!goal) {
    throw new KernelError('PLAN_INVALID', '任务规划器缺少 goal');
  }
  const runInput = resume?.input ?? input;

  const plans: TaskPlan[] = resume?.plans.slice() ?? [];
  const stepRecords: TaskPlanStepRecord[] = resume?.stepRecords.slice() ?? [];
  const completedSteps: TaskPlanStep[] = resume?.completedSteps.slice() ?? [];
  const outputs: Record<string, unknown> = { ...(resume?.outputs ?? {}) };
  let lastOutput: unknown = resume?.lastOutput ?? null;
  let currentPlan: TaskPlan | null = resume?.plan ?? null;
  // 审批通过后续跑：首轮直接复用既有计划，不再调用生成器
  let seededPlan: TaskPlan | null = resume?.plan ?? null;
  let failure: PlanFailureFeedback | null = null;
  let attempts = resume?.attempts ?? 0;
  let replans = resume?.replans ?? 0;
  let finished = false;

  const audit = (
    category: AuditCategory,
    action: string,
    result: 'success' | 'failure' | 'denied',
    payload: Record<string, unknown>,
  ): Promise<void> => appendAudit(ctx, planId, instanceId, category, action, result, payload);

  const trace = (type: string, payload: Record<string, unknown>): Promise<void> =>
    traceEvent(ctx, type, payload);

  /**
   * 失败步骤的部分副作用交给形态 C：只补偿该步声明的正向步骤，
   * 已成功完成的步骤不回滚；补偿失败时计划必须停下转人工，不能假装成功。
   */
  const compensateFailure = async (step: TaskPlanStep): Promise<CompensationResult | null> => {
    if (!step.compensation || step.compensation.length === 0) return null;
    await audit('decision', 'planner.compensation_triggered', 'success', {
      plan_id: planId,
      attempt: attempts,
      step_id: step.id,
      title: step.title,
      forward_steps: step.compensation.map((item) => item.stepId),
    });
    try {
      const result = await ctx.compensation.run({
        forwardSteps: step.compensation,
        reason: `task_plan_step_failed:${step.id}`,
        trigger: 'task_planner_step_failed',
        maxAttempts: 2,
      });
      const ok = result.status === 'completed';
      await audit(ok ? 'compensated' : 'error', `planner.compensation_${ok ? 'completed' : 'failed'}`, ok ? 'success' : 'failure', {
        plan_id: planId,
        attempt: attempts,
        step_id: step.id,
        compensation_id: result.id,
        status: result.status,
        stop_reason: result.stopReason,
        approval_id: result.approvalId,
        error: result.error,
      });
      await trace(`planner.compensation_${ok ? 'completed' : 'failed'}`, {
        plan_id: planId,
        step_id: step.id,
        compensation_id: result.id,
        status: result.status,
      });
      return result;
    } catch (err) {
      const message = messageOf(err);
      await audit('error', 'planner.compensation_failed', 'failure', {
        plan_id: planId,
        attempt: attempts,
        step_id: step.id,
        error: message,
      });
      return {
        id: '',
        status: 'failed',
        stopReason: 'step_failed',
        steps: [],
        approvalId: null,
        error: message,
      };
    }
  };

  const finish = async (
    status: TaskPlanStatus,
    stopReason: TaskPlanStopReason,
    extra: {
      output?: unknown;
      error?: string | null;
      approvalId?: string | null;
      pendingStepId?: string | null;
      pendingStepIndex?: number | null;
    } = {},
  ): Promise<TaskPlanResult> => {
    if (finished) {
      throw new KernelError('PLAN_INVALID', '任务规划器重复收敛');
    }
    finished = true;
    const snapshot = guard.snapshot();
    const output = extra.output !== undefined ? extra.output : lastOutput;
    const usage: TaskPlanUsage = {
      steps: snapshot.steps,
      toolCalls: snapshot.toolCalls,
      costUnits: snapshot.costUnits,
      durationMs: snapshot.durationMs,
      plans: plans.length,
      replans,
    };
    const result: TaskPlanResult = {
      planId,
      status,
      stopReason,
      goal,
      attempts,
      replans,
      plans,
      steps: stepRecords,
      outputs,
      output,
      error: extra.error ?? null,
      budget: guard.budget,
      usage,
      durationMs: snapshot.durationMs,
    };

    try {
      await store.finishRun({
        id: planId,
        status,
        stopReason,
        plans,
        attempts,
        replans,
        steps: usage.steps,
        toolCalls: usage.toolCalls,
        costUnits: usage.costUnits,
        durationMs: usage.durationMs,
        outputs,
        output,
        error: result.error,
        usage,
        completedSteps,
        approvalId: extra.approvalId ?? null,
        pendingStepId: extra.pendingStepId ?? null,
        pendingStepIndex: extra.pendingStepIndex ?? null,
      });
    } catch (err) {
      console.warn('[kernel/planner] finish persist failed:', messageOf(err));
    }

    try {
      const settled = status === 'completed' || status === 'waiting_approval';
      await audit(
        settled ? 'decision' : stopReason === 'denied' ? 'denied' : 'error',
        status === 'completed' ? 'planner.completed' : 'planner.stopped',
        settled ? 'success' : stopReason === 'denied' ? 'denied' : 'failure',
        {
          plan_id: planId,
          goal,
          status,
          stop_reason: stopReason,
          attempts,
          replans,
          plans: plans.length,
          completed_steps: completedSteps.map((step) => step.id),
          steps: usage.steps,
          tool_calls: usage.toolCalls,
          cost_units: usage.costUnits,
          duration_ms: usage.durationMs,
          approval_id: extra.approvalId ?? null,
          pending_step_id: extra.pendingStepId ?? null,
          error: result.error,
        },
      );
    } catch (err) {
      console.warn('[kernel/planner] finish audit failed:', messageOf(err));
    }

    await trace('planner.finished', {
      plan_id: planId,
      status,
      stop_reason: stopReason,
      attempts,
      replans,
      steps: usage.steps,
      tool_calls: usage.toolCalls,
      cost_units: usage.costUnits,
    });

    return result;
  };

  if (resume) {
    await store.markRunning(planId);
    await audit('decision', 'planner.resumed', 'success', {
      plan_id: planId,
      goal,
      approval_id: resume.approvalId,
      pending_step_id: resume.pendingStepId,
      completed_steps: completedSteps.map((step) => step.id),
      attempts,
      replans,
    });
    await trace('planner.resumed', {
      plan_id: planId,
      approval_id: resume.approvalId,
      pending_step_id: resume.pendingStepId,
    });
  } else {
    await store.createRun({
      id: planId,
      tenantId: ctx.tenantId,
      instanceId,
      scenarioKey: ctx.scenarioKey,
      goal,
      budget: guard.budget,
      input: runInput,
      driver: spec.driver ?? 'custom',
      plannerOptions: spec.plannerOptions ?? {},
    });
    await audit('decision', 'planner.started', 'success', {
      plan_id: planId,
      goal,
      budget: guard.budget,
      scenario_key: ctx.scenarioKey,
      instance_id: instanceId,
      driver: spec.driver ?? 'custom',
    });
    await trace('planner.started', { plan_id: planId, goal, budget: guard.budget });
  }

  try {
    for (;;) {
      const blocked = guard.stopReason();
      if (blocked) {
        return await finish('stopped', blocked, {
          error: `计划预算已用尽：${blocked}`,
        });
      }

      attempts += 1;
      let generated: TaskPlan;
      if (seededPlan) {
        generated = seededPlan;
        seededPlan = null;
      } else {
        const request: PlanGenerationRequest = {
          goal,
          input: runInput,
          attempt: replans,
          previousPlan: currentPlan,
          completedSteps: completedSteps.slice(),
          failure,
        };
        try {
          generated = await spec.generatePlan(ctx, request);
        } catch (err) {
          const message = messageOf(err);
          failure = syntheticFailure('plan_generation_failed', message);
          await audit('error', 'planner.plan_generation_failed', 'failure', {
            plan_id: planId,
            attempt: attempts,
            replans,
            error: message,
          });
          if (!guard.canReplan(replans)) {
            return await finish('failed', 'plan_generation_failed', { error: message });
          }
          replans += 1;
          await audit('decision', 'planner.replan_requested', 'success', {
            plan_id: planId,
            attempt: attempts,
            replans,
            reason: 'plan_generation_failed',
            error: message,
          });
          await trace('planner.replan_requested', {
            plan_id: planId,
            attempt: attempts,
            replans,
            reason: 'plan_generation_failed',
          });
          continue;
        }
      }

      const plan = normalizePlan(generated, goal);
      const errors = validatePlan(plan, guard.budget.maxPlanSteps);
      if (errors.length > 0) {
        const message = errors.join('；');
        failure = syntheticFailure('plan_invalid', message);
        await audit('denied', 'planner.plan_rejected', 'denied', {
          plan_id: planId,
          attempt: attempts,
          errors,
          plan_digest: planDigest(plan),
        });
        if (!guard.canReplan(replans)) {
          return await finish('failed', 'plan_invalid', { error: message });
        }
        replans += 1;
        await audit('decision', 'planner.replan_requested', 'success', {
          plan_id: planId,
          attempt: attempts,
          replans,
          reason: 'plan_invalid',
          plan_digest: planDigest(plan),
          error: message,
        });
        await trace('planner.replan_requested', {
          plan_id: planId,
          attempt: attempts,
          replans,
          reason: 'plan_invalid',
        });
        continue;
      }

      currentPlan = plan;
      // 续跑会复用既有计划：同一计划不重复写入历史
      if (!plans.some((item) => planDigest(item) === planDigest(plan))) {
        plans.push(plan);
      }
      await store.savePlan({
        id: planId,
        plan,
        plans,
        attempts,
        replans,
      });
      await audit('decision', 'planner.plan_generated', 'success', {
        plan_id: planId,
        attempt: attempts,
        replans,
        plan_digest: planDigest(plan),
        step_count: plan.steps.length,
        step_ids: plan.steps.map((step) => step.id),
        completed_steps: completedSteps.map((step) => step.id),
        failure: failure ? failure.stepId : null,
      });
      await trace('planner.plan_generated', {
        plan_id: planId,
        attempt: attempts,
        replans,
        step_count: plan.steps.length,
      });

      let stepFailed = false;

      for (const step of plan.steps) {
        const blockedBeforeStep = guard.stopReason();
        if (blockedBeforeStep) {
          return await finish('stopped', blockedBeforeStep, {
            error: `计划预算已用尽：${blockedBeforeStep}`,
          });
        }

        // 重规划可能重复描述已完成的步骤：按 id 跳过，避免重复产生副作用
        if (completedSteps.some((item) => item.id === step.id)) {
          const record = stepRecord(
            planId,
            attempts,
            step,
            'skipped',
            'completed',
            null,
            null,
            null,
          );
          stepRecords.push(record);
          await store.recordStep({ ...record, instanceId });
          await audit('decision', 'planner.step_skipped', 'success', {
            plan_id: planId,
            attempt: attempts,
            step_id: step.id,
            title: step.title,
            reason: 'already_completed',
          });
          continue;
        }

        let execution: TaskPlanStepExecution;
        try {
          execution = await spec.resolveStep(ctx, step, {
            plan,
            input: runInput,
            completedSteps: completedSteps.slice(),
          });
          if (!execution || typeof execution.decide !== 'function') {
            throw new KernelError(
              'PLAN_INVALID',
              `计划步骤 ${step.id} 的执行器未返回 decide 函数`,
            );
          }
        } catch (err) {
          const message = messageOf(err);
          failure = failureOf(step, 'failed', message, null);
          const record = stepRecord(planId, attempts, step, 'failed', 'failed', null, null, message);
          stepRecords.push(record);
          await store.recordStep({ ...record, instanceId });
          await audit('error', 'planner.step_failed', 'failure', {
            plan_id: planId,
            attempt: attempts,
            step_id: step.id,
            title: step.title,
            stop_reason: 'failed',
            error: message,
          });
          await trace('planner.step_failed', {
            plan_id: planId,
            step_id: step.id,
            stop_reason: 'failed',
          });
          stepFailed = true;
          break;
        }

        const remaining: RemainingLoopBudget = guard.remainingLoopBudget();
        const stepBudget = mergeLoopBudget(
          remaining,
          spec.stepBudget,
          step.budget,
          execution.budget,
        );
        const stepCost = normalizeStepCost(execution.stepCost ?? spec.stepCost);

        await audit('decision', 'planner.step_started', 'success', {
          plan_id: planId,
          attempt: attempts,
          step_id: step.id,
          title: step.title,
          tool: step.tool ?? null,
          budget: stepBudget,
        });
        await trace('planner.step_started', {
          plan_id: planId,
          attempt: attempts,
          step_id: step.id,
          budget: stepBudget,
        });

        let loop: BoundedLoopResult;
        try {
          loop = await runLoop(
            ctx,
            {
              stepId: spec.shapeStepId ?? 'task_planner',
              decide: execution.decide,
              budget: stepBudget,
              stepCost,
            },
            runInput,
          );
        } catch (err) {
          const message = messageOf(err);
          failure = failureOf(step, 'failed', message, null);
          // B runner 抛异常时可能已经产生部分副作用，同样交给形态 C
          const compensation = await compensateFailure(step);
          const record = stepRecord(planId, attempts, step, 'failed', 'failed', null, null, message, {
            compensation,
          });
          stepRecords.push(record);
          await store.recordStep({ ...record, instanceId });
          await audit('error', 'planner.step_failed', 'failure', {
            plan_id: planId,
            attempt: attempts,
            step_id: step.id,
            title: step.title,
            stop_reason: 'failed',
            error: message,
            compensation_id: compensation?.id ?? null,
            compensation_status: compensation?.status ?? null,
          });
          await trace('planner.step_failed', {
            plan_id: planId,
            step_id: step.id,
            stop_reason: 'failed',
          });
          if (compensation && compensation.status !== 'completed') {
            return await finish('failed', 'compensation_failed', {
              output: lastOutput,
              error: compensation.error ?? '失败步骤的补偿未完成',
            });
          }
          stepFailed = true;
          break;
        }

        guard.recordLoop(loop);

        if (loop.stopReason === 'completed') {
          const record = stepRecord(
            planId,
            attempts,
            step,
            'completed',
            'completed',
            loop,
            loop.output,
            null,
          );
          stepRecords.push(record);
          await store.recordStep({ ...record, instanceId });
          completedSteps.push(step);
          outputs[step.id] = loop.output;
          lastOutput = loop.output;
          await audit('decision', 'planner.step_completed', 'success', {
            plan_id: planId,
            attempt: attempts,
            step_id: step.id,
            title: step.title,
            session_id: loop.sessionId,
            steps: loop.steps,
            tool_calls: loop.toolCalls,
            cost_units: loop.costUnits,
          });
          await trace('planner.step_completed', {
            plan_id: planId,
            attempt: attempts,
            step_id: step.id,
            session_id: loop.sessionId,
          });
          continue;
        }

        // 等待审批是「停在人」而不是「失败」：不触补偿、不重规划，记录待审批步骤供审批后续跑
        if (loop.stopReason === 'approval_pending') {
          const pendingStepIndex = plan.steps.findIndex((item) => item.id === step.id);
          const waiting = stepRecord(
            planId,
            attempts,
            step,
            'waiting_approval',
            'approval_pending',
            loop,
            loop.output,
            loop.error ?? null,
            { approvalId: loop.approvalId ?? null },
          );
          stepRecords.push(waiting);
          await store.recordStep({ ...waiting, instanceId });
          await audit('decision', 'planner.step_waiting_approval', 'success', {
            plan_id: planId,
            attempt: attempts,
            step_id: step.id,
            title: step.title,
            session_id: loop.sessionId,
            approval_id: loop.approvalId ?? null,
          });
          await trace('planner.step_waiting_approval', {
            plan_id: planId,
            step_id: step.id,
            approval_id: loop.approvalId ?? null,
          });
          return await finish('waiting_approval', 'approval_pending', {
            output: lastOutput,
            error: loop.error ?? null,
            approvalId: loop.approvalId ?? null,
            pendingStepId: step.id,
            pendingStepIndex: pendingStepIndex >= 0 ? pendingStepIndex : null,
          });
        }

        failure = failureOf(step, loop.stopReason, loop.error ?? null, loop);
        // 失败步骤的部分副作用交给形态 C；补偿失败立即收敛，不进入重规划
        const compensation = await compensateFailure(step);
        const record = stepRecord(
          planId,
          attempts,
          step,
          'failed',
          loop.stopReason,
          loop,
          loop.output,
          loop.error ?? null,
          { compensation },
        );
        stepRecords.push(record);
        await store.recordStep({ ...record, instanceId });
        const denied = loop.stopReason === 'denied';
        await audit(denied ? 'denied' : 'error', 'planner.step_failed', denied ? 'denied' : 'failure', {
          plan_id: planId,
          attempt: attempts,
          step_id: step.id,
          title: step.title,
          session_id: loop.sessionId,
          stop_reason: loop.stopReason,
          steps: loop.steps,
          tool_calls: loop.toolCalls,
          cost_units: loop.costUnits,
          error: loop.error ?? null,
        });
        await trace('planner.step_failed', {
          plan_id: planId,
          attempt: attempts,
          step_id: step.id,
          session_id: loop.sessionId,
          stop_reason: loop.stopReason,
        });

        // 补偿失败：已交给形态 C 但未成功，转人工，不能继续重规划
        if (compensation && compensation.status !== 'completed') {
          return await finish('failed', 'compensation_failed', {
            output: lastOutput,
            error: compensation.error ?? '失败步骤的补偿未完成',
          });
        }
        // 计划预算触顶：重规划也无法恢复，直接收敛
        if (isPlannerBudgetStop(loop.stopReason)) {
          return await finish('stopped', loop.stopReason, {
            output: lastOutput,
            error: loop.error ?? null,
          });
        }

        stepFailed = true;
        break;
      }

      if (!stepFailed) {
        return await finish('completed', 'completed', { output: lastOutput });
      }

      if (!guard.canReplan(replans)) {
        const stopReason: TaskPlanStopReason =
          guard.budget.maxReplans > 0 ? 'replan_limit' : 'step_failed';
        return await finish('failed', stopReason, {
          output: lastOutput,
          error: failure?.error ?? '计划步骤失败且无剩余重规划次数',
        });
      }

      replans += 1;
      await audit('decision', 'planner.replan_requested', 'success', {
        plan_id: planId,
        attempt: attempts,
        replans,
        failed_step: failure?.stepId ?? null,
        stop_reason: failure?.stopReason ?? null,
        error: failure?.error ?? null,
        plan_digest: planDigest(plan),
        completed_steps: completedSteps.map((item) => item.id),
      });
      await trace('planner.replan_requested', {
        plan_id: planId,
        attempt: attempts,
        replans,
        failed_step: failure?.stepId ?? null,
        stop_reason: failure?.stopReason ?? null,
      });
    }
  } catch (err) {
    if (finished) throw err;
    return await finish('failed', 'failed', {
      output: lastOutput,
      error: messageOf(err),
    });
  }
}
