import { queryDb } from '@/lib/db';
import { newId } from '../util';
import type {
  CreateTaskPlanRunInput,
  FinishTaskPlanRunInput,
  NormalizedTaskPlanBudget,
  RecordTaskPlanStepInput,
  SaveTaskPlanInput,
  TaskPlan,
  TaskPlanRunRecord,
  TaskPlanStatus,
  TaskPlanStep,
  TaskPlanStepRecord,
  TaskPlanStopReason,
  TaskPlanStore,
} from './contracts';

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function arrayOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

interface PlanRow {
  id: string;
  tenant_id: string;
  instance_id: string;
  scenario_key: string;
  goal: string;
  status: TaskPlanStatus;
  stop_reason: TaskPlanStopReason | null;
  budget: unknown;
  input: unknown;
  plan: unknown;
  plans: unknown;
  attempts: number | string;
  replans: number | string;
  usage: unknown;
  outputs: unknown;
  output: unknown;
  error: string | null;
  completed_steps: unknown;
  approval_id: string | null;
  pending_step_id: string | null;
  pending_step_index: number | null;
  driver: string | null;
  planner_options: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  ended_at: Date | string | null;
}

interface StepRow {
  id: string;
  plan_id: string;
  attempt: number | string;
  step_id: string;
  title: string | null;
  status: string;
  stop_reason: string | null;
  session_id: string | null;
  turns: number | string;
  tool_calls: number | string;
  cost_units: number | string;
  duration_ms: number | string;
  output: unknown;
  error: string | null;
  approval_id: string | null;
  compensation_id: string | null;
  compensation_status: string | null;
  compensation_error: string | null;
}

const PLAN_COLUMNS = `id, tenant_id, instance_id, scenario_key, goal, status, stop_reason, budget, input,
  plan, plans, attempts, replans, usage, outputs, output, error, completed_steps, approval_id,
  pending_step_id, pending_step_index, driver, planner_options, created_at, updated_at, ended_at`;

const STEP_COLUMNS = `id, plan_id, attempt, step_id, title, status, stop_reason, session_id, turns,
  tool_calls, cost_units, duration_ms, output, error, approval_id, compensation_id,
  compensation_status, compensation_error`;

function mapPlan(row: PlanRow): TaskPlanRunRecord {
  const plans = arrayOf<TaskPlan>(row.plans);
  const usage = objectOf(row.usage);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    instanceId: row.instance_id,
    scenarioKey: row.scenario_key,
    goal: row.goal,
    status: row.status,
    stopReason: row.stop_reason,
    budget: objectOf(row.budget) as unknown as NormalizedTaskPlanBudget,
    input: objectOf(row.input),
    plan: row.plan && typeof row.plan === 'object' ? (row.plan as TaskPlan) : null,
    plans,
    attempts: Number(row.attempts ?? 0),
    replans: Number(row.replans ?? 0),
    usage: {
      steps: Number(usage.steps ?? 0),
      toolCalls: Number(usage.toolCalls ?? 0),
      costUnits: Number(usage.costUnits ?? 0),
      durationMs: Number(usage.durationMs ?? 0),
      plans: Number(usage.plans ?? plans.length),
      replans: Number(usage.replans ?? row.replans ?? 0),
    },
    outputs: objectOf(row.outputs),
    output: row.output ?? null,
    error: row.error,
    completedSteps: arrayOf<TaskPlanStep>(row.completed_steps),
    approvalId: row.approval_id,
    pendingStepId: row.pending_step_id,
    pendingStepIndex: row.pending_step_index === null ? null : Number(row.pending_step_index),
    driver: row.driver ?? 'custom',
    plannerOptions: objectOf(row.planner_options),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    endedAt: iso(row.ended_at),
  };
}

function mapStep(row: StepRow): TaskPlanStepRecord {
  return {
    planId: row.plan_id,
    attempt: Number(row.attempt ?? 0),
    stepId: row.step_id,
    title: row.title ?? '',
    status: row.status as TaskPlanStepRecord['status'],
    stopReason: row.stop_reason ?? '',
    sessionId: row.session_id,
    steps: Number(row.turns ?? 0),
    toolCalls: Number(row.tool_calls ?? 0),
    costUnits: Number(row.cost_units ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
    output: row.output ?? null,
    error: row.error,
    approvalId: row.approval_id,
    compensationId: row.compensation_id,
    compensationStatus: row.compensation_status,
    compensationError: row.compensation_error,
  };
}

/**
 * 规划事实落库（`kernel_task_plan*`，迁移 043）。
 *
 * 只记录治理事实：计划结构、尝试次数、逐步执行结果与用量；
 * 不存业务表内容，也不替代内核审计链（审计由 runner 单独写入）。
 */
export function createDbTaskPlanStore(): TaskPlanStore {
  return {
    async createRun(input: CreateTaskPlanRunInput): Promise<void> {
      await queryDb(
        `INSERT INTO kernel_task_plans
           (id, tenant_id, instance_id, scenario_key, goal, status, budget, input, driver, planner_options)
         VALUES ($1,$2,$3,$4,$5,'running',$6::jsonb,$7::jsonb,$8,$9::jsonb)`,
        [
          input.id,
          input.tenantId,
          input.instanceId,
          input.scenarioKey,
          input.goal,
          json(input.budget),
          json(input.input),
          input.driver,
          json(input.plannerOptions),
        ],
      );
    },

    async markRunning(id: string): Promise<void> {
      await queryDb(
        `UPDATE kernel_task_plans
            SET status = 'running', stop_reason = NULL, ended_at = NULL, updated_at = NOW()
          WHERE id = $1 AND status IN ('waiting_approval','running')`,
        [id],
      );
    },

    async savePlan(input: SaveTaskPlanInput): Promise<void> {
      await queryDb(
        `UPDATE kernel_task_plans
            SET plan = $2::jsonb, plans = $3::jsonb, attempts = $4, replans = $5, updated_at = NOW()
          WHERE id = $1`,
        [input.id, json(input.plan), json(input.plans), input.attempts, input.replans],
      );
    },

    async recordStep(input: RecordTaskPlanStepInput): Promise<void> {
      await queryDb(
        `INSERT INTO kernel_task_plan_steps
           (id, plan_id, instance_id, attempt, step_id, title, status, stop_reason, session_id,
            turns, tool_calls, cost_units, duration_ms, output, error, approval_id,
            compensation_id, compensation_status, compensation_error)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18,$19)`,
        [
          newId('tps'),
          input.planId,
          input.instanceId,
          input.attempt,
          input.stepId,
          input.title,
          input.status,
          input.stopReason,
          input.sessionId,
          input.steps,
          input.toolCalls,
          input.costUnits,
          input.durationMs,
          json(input.output),
          input.error,
          input.approvalId,
          input.compensationId,
          input.compensationStatus,
          input.compensationError,
        ],
      );
    },

    async finishRun(input: FinishTaskPlanRunInput): Promise<void> {
      await queryDb(
        `UPDATE kernel_task_plans
            SET status = $2, stop_reason = $3, plans = $4::jsonb, attempts = $5, replans = $6,
                turns = $7, tool_calls = $8, cost_units = $9, duration_ms = $10,
                outputs = $11::jsonb, output = $12::jsonb, error = $13, usage = $14::jsonb,
                completed_steps = $15::jsonb, approval_id = $16, pending_step_id = $17,
                pending_step_index = $18, ended_at = NOW(), updated_at = NOW()
          WHERE id = $1`,
        [
          input.id,
          input.status,
          input.stopReason,
          json(input.plans),
          input.attempts,
          input.replans,
          input.steps,
          input.toolCalls,
          input.costUnits,
          input.durationMs,
          json(input.outputs),
          json(input.output),
          input.error,
          json(input.usage),
          json(input.completedSteps),
          input.approvalId ?? null,
          input.pendingStepId ?? null,
          input.pendingStepIndex ?? null,
        ],
      );
    },
  };
}

/** 读取一次计划运行（API / 审批续跑共用）。 */
export async function loadTaskPlanRun(
  id: string,
  tenantId: string,
): Promise<TaskPlanRunRecord | null> {
  const { rows } = await queryDb<PlanRow>(
    `SELECT ${PLAN_COLUMNS} FROM kernel_task_plans WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [id, tenantId],
  );
  return rows[0] ? mapPlan(rows[0]) : null;
}

/** 按审批单找等待续跑的计划。 */
export async function findTaskPlanRunByApproval(
  tenantId: string,
  approvalId: string,
): Promise<TaskPlanRunRecord | null> {
  const { rows } = await queryDb<PlanRow>(
    `SELECT ${PLAN_COLUMNS} FROM kernel_task_plans
      WHERE tenant_id = $1 AND approval_id = $2 AND status = 'waiting_approval'
      ORDER BY created_at DESC LIMIT 1`,
    [tenantId, approvalId],
  );
  return rows[0] ? mapPlan(rows[0]) : null;
}

/** 读取计划步骤事实（按创建顺序）。 */
export async function loadTaskPlanSteps(planId: string): Promise<TaskPlanStepRecord[]> {
  const { rows } = await queryDb<StepRow>(
    `SELECT ${STEP_COLUMNS} FROM kernel_task_plan_steps
      WHERE plan_id = $1 ORDER BY created_at ASC, attempt ASC`,
    [planId],
  );
  return rows.map(mapStep);
}
