import type { ApprovalRecord, CompensationResult, KernelContext } from '../contracts';
import { KernelError } from '../errors';
import type {
  TaskPlanResult,
  TaskPlanRunRecord,
  TaskPlanStep,
  TaskPlanStepRecord,
} from './contracts';
import { runTaskPlan } from './runner';
import { buildToolPlannerSpec, plannerOptionsOf } from './spec';
import { createDbTaskPlanStore, loadTaskPlanSteps } from './store';

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function rejectedStepRecord(
  record: TaskPlanRunRecord,
  step: TaskPlanStep | null,
  compensation: CompensationResult | null,
  error: string | null,
): TaskPlanStepRecord | null {
  if (!step) return null;
  return {
    planId: record.id,
    attempt: Math.max(record.attempts, 1),
    stepId: step.id,
    title: step.title,
    status: 'failed',
    stopReason:
      compensation && compensation.status !== 'completed' ? 'compensation_failed' : 'approval_rejected',
    sessionId: null,
    steps: 0,
    toolCalls: 0,
    costUnits: 0,
    durationMs: 0,
    output: null,
    error,
    approvalId: record.approvalId,
    compensationId: compensation?.id ?? null,
    compensationStatus: compensation?.status ?? null,
    compensationError: compensation?.error ?? null,
  };
}

async function compensateRejectedStep(
  ctx: KernelContext,
  record: TaskPlanRunRecord,
  step: TaskPlanStep | null,
): Promise<CompensationResult | null> {
  if (!step?.compensation || step.compensation.length === 0) return null;
  try {
    return await ctx.compensation.run({
      forwardSteps: step.compensation,
      reason: `task_plan_approval_rejected:${step.id}`,
      trigger: 'task_planner_approval_rejected',
      maxAttempts: 2,
    });
  } catch (err) {
    return {
      id: '',
      status: 'failed',
      stopReason: 'step_failed',
      steps: [],
      approvalId: null,
      error: messageOf(err),
    };
  }
}

/**
 * 审批通过 / 拒绝后的计划续跑。
 *
 * - approved：把待审批步骤视为已完成，从后续步骤继续；若后续步骤失败，仍按既有规则重规划；
 * - rejected：待审批步骤记失败，若声明了 compensation 则交给形态 C，计划终止。
 *
 * 计划事实（计划 / 已完成步骤 / 用量 / 生成器选项）来自 `kernel_task_plans`，
 * 因此续跑不依赖原进程内存。
 */
export async function resumeTaskPlanAfterApproval(
  ctx: KernelContext,
  record: TaskPlanRunRecord,
  approval: ApprovalRecord,
): Promise<TaskPlanResult> {
  const store = createDbTaskPlanStore();
  const loadedSteps = await loadTaskPlanSteps(record.id);
  const pendingStep =
    record.plan?.steps.find((step) => step.id === record.pendingStepId) ?? null;

  if (approval.status !== 'approved') {
    const compensation = await compensateRejectedStep(ctx, record, pendingStep);
    const failedRecord = rejectedStepRecord(
      record,
      pendingStep,
      compensation,
      approval.decisionComment ?? '审批被拒绝',
    );
    const steps = failedRecord ? [...loadedSteps, failedRecord] : loadedSteps;
    if (failedRecord) await store.recordStep({ ...failedRecord, instanceId: record.instanceId });

    const stopReason =
      compensation && compensation.status !== 'completed' ? 'compensation_failed' : 'approval_rejected';
    const result: TaskPlanResult = {
      planId: record.id,
      status: 'failed',
      stopReason,
      goal: record.goal,
      attempts: record.attempts,
      replans: record.replans,
      plans: record.plans,
      steps,
      outputs: record.outputs,
      output: record.output,
      error: approval.decisionComment ?? '审批被拒绝，计划终止',
      budget: record.budget,
      usage: record.usage,
      durationMs: record.usage.durationMs,
    };
    await store.finishRun({
      id: record.id,
      status: 'failed',
      stopReason,
      plans: record.plans,
      attempts: record.attempts,
      replans: record.replans,
      steps: record.usage.steps,
      toolCalls: record.usage.toolCalls,
      costUnits: record.usage.costUnits,
      durationMs: record.usage.durationMs,
      outputs: record.outputs,
      output: record.output,
      error: result.error,
      usage: record.usage,
      completedSteps: record.completedSteps,
      approvalId: record.approvalId,
      pendingStepId: record.pendingStepId,
      pendingStepIndex: record.pendingStepIndex,
    });
    try {
      await ctx.audit.append({
        category: 'denied',
        action: 'planner.approval_rejected',
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_task_plan',
        resourceId: record.id,
        instanceId: record.instanceId,
        runId: record.id,
        result: 'denied',
        payload: {
          plan_id: record.id,
          approval_id: approval.id,
          pending_step_id: record.pendingStepId,
          compensation_id: compensation?.id ?? null,
          compensation_status: compensation?.status ?? null,
          error: result.error,
        },
      });
    } catch (err) {
      console.warn('[kernel/planner] reject audit failed:', messageOf(err));
    }
    return result;
  }

  if (!record.plan) {
    throw new KernelError('PLAN_INVALID', '等待审批的计划缺少 plan 数据，无法续跑');
  }
  const options = plannerOptionsOf(record.plannerOptions);
  let spec: ReturnType<typeof buildToolPlannerSpec>;
  try {
    spec = buildToolPlannerSpec(record.goal, options, record.budget.maxPlanSteps);
  } catch (err) {
    // 审批已经落账；续跑装配失败也必须把计划收敛，避免永久停在 waiting_approval
    const message = messageOf(err);
    await store.finishRun({
      id: record.id,
      status: 'failed',
      stopReason: 'resume_failed',
      plans: record.plans,
      attempts: record.attempts,
      replans: record.replans,
      steps: record.usage.steps,
      toolCalls: record.usage.toolCalls,
      costUnits: record.usage.costUnits,
      durationMs: record.usage.durationMs,
      outputs: record.outputs,
      output: record.output,
      error: message,
      usage: record.usage,
      completedSteps: record.completedSteps,
      approvalId: record.approvalId,
      pendingStepId: record.pendingStepId,
      pendingStepIndex: record.pendingStepIndex,
    });
    try {
      await ctx.audit.append({
        category: 'error',
        action: 'planner.resume_failed',
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_task_plan',
        resourceId: record.id,
        instanceId: record.instanceId,
        runId: record.id,
        result: 'failure',
        payload: { plan_id: record.id, approval_id: approval.id, error: message },
      });
    } catch (auditErr) {
      console.warn('[kernel/planner] resume failure audit failed:', messageOf(auditErr));
    }
    return {
      planId: record.id,
      status: 'failed',
      stopReason: 'resume_failed',
      goal: record.goal,
      attempts: record.attempts,
      replans: record.replans,
      plans: record.plans,
      steps: loadedSteps,
      outputs: record.outputs,
      output: record.output,
      error: message,
      budget: record.budget,
      usage: record.usage,
      durationMs: record.usage.durationMs,
    };
  }
  const completedSteps = record.completedSteps.slice();
  if (pendingStep && !completedSteps.some((step) => step.id === pendingStep.id)) {
    completedSteps.push(pendingStep);
  }
  const approvalOutput = {
    approved: true,
    approval_id: approval.id,
    step_id: pendingStep?.id ?? record.pendingStepId,
  };
  const outputs = { ...record.outputs };
  if (pendingStep) outputs[pendingStep.id] = approvalOutput;

  return runTaskPlan(ctx, spec, record.input, {
    store,
    resume: {
      planId: record.id,
      tenantId: record.tenantId,
      instanceId: record.instanceId,
      scenarioKey: record.scenarioKey,
      goal: record.goal,
      input: record.input,
      budget: record.budget,
      plan: record.plan,
      plans: record.plans,
      completedSteps,
      stepRecords: loadedSteps,
      outputs,
      lastOutput: pendingStep ? approvalOutput : record.output,
      attempts: record.attempts,
      replans: record.replans,
      usage: record.usage,
      approvalId: approval.id,
      pendingStepId: record.pendingStepId ?? '',
      pendingStepIndex: record.pendingStepIndex,
      decision: 'approved',
      plannerOptions: record.plannerOptions,
    },
  });
}
