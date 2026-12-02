import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { maskResponse } from '@/kernel/masking';

export const runtime = 'nodejs';

interface InstanceRow {
  id: string;
  scenario_key: string;
  scenario_version: string;
  state: string;
  outcome: string | null;
  initiator_user_id: string | null;
  org_unit_id: string | null;
  payload: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
  closed_at: Date | string | null;
}

interface EventRow {
  id: string;
  seq: string | number;
  type: string;
  name: string;
  payload: Record<string, unknown>;
  duration_ms: number | null;
  created_at: Date | string;
}

interface AuditRow {
  id: string;
  seq: string | number;
  category: string;
  action: string;
  actor_id: string | null;
  actor_role: string | null;
  resource_type: string | null;
  resource_id: string | null;
  result: string;
  payload: Record<string, unknown> | null;
  hash: string;
  created_at: Date | string;
}

interface ShapeARunRow {
  id: string;
  step_id: string;
  workflow_id: string;
  run_id: string;
  status: string;
  created_at: Date | string;
}

interface ShapeBSessionRow {
  id: string;
  step_id: string;
  status: string;
  stop_reason: string | null;
  budget: Record<string, unknown>;
  steps: number;
  tool_calls: number;
  cost_units: string | number;
  error: string | null;
  started_at: Date | string;
  ended_at: Date | string | null;
}

interface ShapeBTurnRow {
  id: string;
  session_id: string;
  turn: number;
  action: string;
  tool_name: string | null;
  args_digest: string | null;
  result_digest: string | null;
  decision: string;
  stop_reason: string | null;
  duration_ms: number | null;
  payload: Record<string, unknown>;
  created_at: Date | string;
}

interface ShapeDEventRow {
  id: string;
  event_key: string;
  idempotency_key: string;
  event_time: Date | string;
  status: string;
  attempts: number;
  max_attempts: number;
  instance_id: string | null;
  consumed_by_instance_id: string | null;
  last_error: string | null;
  result: Record<string, unknown> | null;
  consumed_at: Date | string | null;
  created_at: Date | string;
}

interface SafeRevertRow {
  id: string;
  target: string;
  failed_step_id: string | null;
  reason: string | null;
  status: string;
  output: Record<string, unknown> | null;
  error: string | null;
  created_at: Date | string;
  finished_at: Date | string | null;
}

interface TaskPlanRow {
  id: string;
  goal: string;
  status: string;
  stop_reason: string | null;
  budget: Record<string, unknown>;
  plan: Record<string, unknown> | null;
  plans: unknown[];
  attempts: number;
  replans: number;
  turns: number;
  tool_calls: number;
  cost_units: string | number;
  duration_ms: number;
  approval_id: string | null;
  pending_step_id: string | null;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  ended_at: Date | string | null;
}

interface TaskPlanStepRow {
  id: string;
  plan_id: string;
  attempt: number;
  step_id: string;
  title: string | null;
  status: string;
  stop_reason: string | null;
  session_id: string | null;
  turns: number;
  tool_calls: number;
  cost_units: string | number;
  duration_ms: number;
  output: unknown;
  error: string | null;
  approval_id: string | null;
  compensation_id: string | null;
  compensation_status: string | null;
  compensation_error: string | null;
  created_at: Date | string;
}

interface JobRow {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  max_attempts: number;
  run_at: Date | string;
  last_error: string | null;
  finished_at: Date | string | null;
}

interface ShapeFBatchRow {
  id: string;
  step_id: string;
  status: string;
  stop_reason: string | null;
  budget: Record<string, unknown>;
  total_items: number;
  succeeded_items: number;
  failed_items: number;
  skipped_items: number;
  cost_units: string | number;
  retry_of_batch_id: string | null;
  error: string | null;
  started_at: Date | string;
  ended_at: Date | string | null;
}

interface ShapeFItemRow {
  id: string;
  batch_id: string;
  seq: number;
  item_key: string;
  status: string;
  attempts: number;
  max_attempts: number;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  error: string | null;
  duration_ms: number | null;
  created_at: Date | string;
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function numValue(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** 错误码到可读原因的兜底文案；审计里自带 error 时优先用审计原文。 */
const ERROR_HINTS: Record<string, string> = {
  ADAPTER_HTTP_ERROR: '外部 HTTP 服务不可用、超时或返回非 2xx',
  ADAPTER_HTTP_BLOCKED: '目标地址属于私网/回环，适配器拒绝访问',
  ADAPTER_SQL_ERROR: 'SQL 适配器执行失败',
  ADAPTER_INPUT_INVALID: '适配器入参缺失或不可解析',
  TOOL_OUTPUT_INVALID: '工具出参结构不符合声明',
  TOOL_INPUT_INVALID: '工具入参不合法或超过上限',
  TOOL_EXEC_FAILED: '工具执行失败',
  TOOL_TIMEOUT: '工具调用超时',
  TOOL_NOT_FOUND: '工具未声明',
  TOOL_IDEMPOTENCY_KEY_MISSING: '缺少幂等业务键',
  POLICY_APPROVAL_REQUIRED: '策略命中：需要人工审批后放行',
  POLICY_DENIED: '策略命中拒绝规则',
  STATE_TRANSITION_INVALID: '状态转换未声明或守卫未通过',
  STATE_EVENT_REQUIRED: '状态流转缺少事件',
  COMPENSATION_FAILED: '补偿执行失败',
  SAFE_REVERT_FAILED: '安全回退执行失败',
};

/** 幂等重放不是失败，不能算进「失败环节」 */
function isFailureAudit(row: AuditRow): boolean {
  if (row.action === 'tool.idempotent_replay') return false;
  if (row.result === 'failure') return true;
  return row.result === 'denied';
}

/**
 * GET /api/v1/kernel/instances/{id}
 *
 * 执行详情视图的数据源：实例本体 + 运行事件（trace）+ 审计链 + 形态 A/B 的执行事实。
 * 可见范围：发起人 / 同组织成员 / admin；不暴露给其它组织。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { id } = await params;
  const tenantId = tenantOf(actor);

  const { rows } = await queryDb<InstanceRow>(
    `SELECT id, scenario_key, scenario_version, state, outcome, initiator_user_id,
            org_unit_id, payload, created_at, updated_at, closed_at
     FROM kernel_instances_all WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [id, tenantId],
  );
  const instance = rows[0];
  if (!instance) {
    // 跨租户访问：明确拒绝并留审计，不泄露实例内容
    const other = await queryDb<{ tenant_id: string }>(
      `SELECT tenant_id FROM kernel_instances_all WHERE id = $1 LIMIT 1`,
      [id],
    );
    if (other.rows[0]) {
      try {
        const audit = createAuditApi({ scenarioKey: 'kernel.console', tenantId });
        await audit.append({
          category: 'denied',
          action: 'kernel.instance_cross_tenant_denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_instance',
          resourceId: id,
          instanceId: id,
          result: 'denied',
          payload: {
            reason: 'cross_tenant_access',
            tenant_id: tenantId,
            target_tenant_id: other.rows[0].tenant_id,
          },
        });
      } catch (err) {
        console.warn('[kernel/instances] cross-tenant audit failed:', err);
      }
      return apiError('跨租户访问被拒绝', 403, 403);
    }
    return apiError('实例不存在', 404, 404);
  }

  const visible =
    actor.role === 'admin' ||
    instance.initiator_user_id === actor.id ||
    (instance.org_unit_id !== null && instance.org_unit_id === actor.team_id);
  if (!visible) return apiError('无权查看该实例', 403, 403);

  const [events, audit, shapeA, sessions, turns, dEvents, fBatches, fItems, ledger, llmCost, safeReverts, jobs, taskPlans, taskPlanSteps] =
    await Promise.all([
    queryDb<EventRow>(
      `SELECT id, seq, type, name, payload, duration_ms, created_at
       FROM kernel_run_events_all WHERE instance_id = $1 AND tenant_id = $2 ORDER BY seq ASC LIMIT 500`,
      [id, tenantId],
    ),
    queryDb<AuditRow>(
      `SELECT id, seq, category, action, actor_id, actor_role, resource_type, resource_id,
              result, payload, hash, created_at
       FROM kernel_audit_events WHERE instance_id = $1 AND tenant_id = $2 ORDER BY seq ASC LIMIT 500`,
      [id, tenantId],
    ),
    queryDb<ShapeARunRow>(
      `SELECT id, step_id, workflow_id, run_id, status, created_at
       FROM shape_a_runs WHERE instance_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`,
      [id, tenantId],
    ),
    queryDb<ShapeBSessionRow>(
      `SELECT id, step_id, status, stop_reason, budget, steps, tool_calls, cost_units,
              error, started_at, ended_at
       FROM shape_b_sessions WHERE instance_id = $1 AND tenant_id = $2 ORDER BY started_at ASC`,
      [id, tenantId],
    ),
    queryDb<ShapeBTurnRow>(
      `SELECT id, session_id, turn, action, tool_name, args_digest, result_digest,
              decision, stop_reason, duration_ms, payload, created_at
       FROM shape_b_turns WHERE instance_id = $1 AND tenant_id = $2 ORDER BY created_at ASC, turn ASC LIMIT 500`,
      [id, tenantId],
    ),
    queryDb<ShapeDEventRow>(
      `SELECT id, event_key, idempotency_key, event_time, status, attempts, max_attempts,
              instance_id, consumed_by_instance_id, last_error, result, consumed_at, created_at
       FROM kernel_events
       WHERE (instance_id = $1 OR consumed_by_instance_id = $1) AND tenant_id = $2
       ORDER BY created_at ASC LIMIT 500`,
      [id, tenantId],
    ),
    queryDb<ShapeFBatchRow>(
      `SELECT id, step_id, status, stop_reason, budget, total_items, succeeded_items,
              failed_items, skipped_items, cost_units, retry_of_batch_id, error,
              started_at, ended_at
       FROM shape_f_batches WHERE instance_id = $1 AND tenant_id = $2 ORDER BY started_at ASC`,
      [id, tenantId],
    ),
    queryDb<ShapeFItemRow>(
      `SELECT id, batch_id, seq, item_key, status, attempts, max_attempts, input, output,
              error, duration_ms, created_at
       FROM shape_f_items WHERE instance_id = $1 AND tenant_id = $2 ORDER BY seq ASC LIMIT 500`,
      [id, tenantId],
    ),
    queryDb<{ metric: string; reserved: string; consumed: string }>(
      `SELECT metric, reserved, consumed FROM kernel_usage_ledger
       WHERE tenant_id = $1 AND instance_id = $2 ORDER BY metric ASC`,
      [tenantId, id],
    ),
    queryDb<{ calls: string; tokens: string; cost: string }>(
      `SELECT COUNT(*) AS calls,
              COALESCE(SUM(total_tokens), 0) AS tokens,
              COALESCE(SUM(cost), 0) AS cost
       FROM llm_usage_logs WHERE tenant_id = $1 AND instance_id = $2`,
      [tenantId, id],
    ),
    queryDb<SafeRevertRow>(
      `SELECT id, target, failed_step_id, reason, status, output, error, created_at, finished_at
       FROM kernel_safe_reverts WHERE instance_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`,
      [id, tenantId],
    ),
    queryDb<JobRow>(
      `SELECT id, kind, status, attempts, max_attempts, run_at, last_error, finished_at
       FROM kernel_jobs WHERE instance_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`,
      [id, tenantId],
    ),
    queryDb<TaskPlanRow>(
      `SELECT id, goal, status, stop_reason, budget, plan, plans, attempts, replans,
              turns, tool_calls, cost_units, duration_ms, approval_id, pending_step_id,
              error, created_at, updated_at, ended_at
       FROM kernel_task_plans WHERE instance_id = $1 AND tenant_id = $2
       ORDER BY created_at DESC LIMIT 20`,
      [id, tenantId],
    ),
    queryDb<TaskPlanStepRow>(
      `SELECT id, plan_id, attempt, step_id, title, status, stop_reason, session_id,
              turns, tool_calls, cost_units, duration_ms, output, error, approval_id,
              compensation_id, compensation_status, compensation_error, created_at
       FROM kernel_task_plan_steps WHERE instance_id = $1
       ORDER BY created_at ASC LIMIT 500`,
      [id],
    ),
  ]);

  // ---------- 异常聚合：只读现有事实（实例 / 审计 / 回退 / 任务 / 事件 / 批量条目），不新建事实表 ----------
  const failureAudits = audit.rows.filter(isFailureAudit);
  const failureAudit = failureAudits[0] ?? null;
  const failurePayload = (failureAudit?.payload ?? {}) as Record<string, unknown>;
  const failureCode = str(failurePayload.error_code) ?? str(failurePayload.reason);
  // 工具出口会写两条失败审计（一条带 attempts，一条带 side_effect/preflight），这里取第一个能拿到的尝试次数
  const failureAttempts =
    failureAudits
      .map((row) => numValue((row.payload as Record<string, unknown> | null)?.attempts))
      .find((value) => value !== null) ?? null;
  const failure = failureAudit
    ? {
        stage:
          str(failurePayload.tool) ??
          str(failurePayload.step_id) ??
          str(failurePayload.flow_key) ??
          failureAudit.action,
        tool: str(failurePayload.tool),
        error_code: failureCode,
        reason:
          str(failurePayload.error) ??
          str(failurePayload.message) ??
          (failureCode ? ERROR_HINTS[failureCode] ?? null : null) ??
          str(failurePayload.reason),
        occurred_at: iso(failureAudit.created_at),
        attempts: failureAttempts,
        action: failureAudit.action,
        audit_seq: Number(failureAudit.seq),
      }
    : null;

  const queuedJobs = jobs.rows.filter((row) => row.status === 'queued');
  const deadJobs = jobs.rows.filter((row) => row.status === 'dead');
  const deadEvents = dEvents.rows.filter((row) => row.status === 'dead');
  const failedItems = fItems.rows.filter((row) => row.status === 'failed' || row.status === 'dead');
  const nextRetryAt = queuedJobs
    .map((row) => iso(row.run_at))
    .filter((value): value is string => Boolean(value))
    .sort()[0] ?? null;
  const jobAttempts = jobs.rows.map((row) => row.attempts);
  const jobMaxAttempts = jobs.rows.map((row) => row.max_attempts);

  const compensationStarted = audit.rows.find((row) => row.action === 'compensation.started') ?? null;
  const compensationCompleted = audit.rows.find((row) => row.action === 'compensation.completed') ?? null;
  const compensationFailed = audit.rows.find((row) => row.action === 'compensation.failed') ?? null;
  const compensationSteps =
    ((compensationCompleted?.payload as Record<string, unknown> | null)?.steps as unknown[] | undefined) ?? [];

  const safeRevertStarted = audit.rows.find((row) => row.action === 'safe_revert.started') ?? null;
  const lastRevert = safeReverts.rows[safeReverts.rows.length - 1] ?? null;

  const diagnostics = {
    failure,
    retry: {
      tool_attempts: failure?.attempts ?? null,
      job_attempts: jobAttempts.length > 0 ? Math.max(...jobAttempts) : 0,
      job_max_attempts: jobMaxAttempts.length > 0 ? Math.max(...jobMaxAttempts) : 0,
      next_retry_at: nextRetryAt,
      queued_jobs: queuedJobs.length,
      dead_jobs: deadJobs.length,
      failed_items: failedItems.length,
      jobs: jobs.rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        attempts: row.attempts,
        max_attempts: row.max_attempts,
        next_run_at: row.status === 'queued' ? iso(row.run_at) : null,
        last_error: row.last_error,
        finished_at: iso(row.finished_at),
      })),
    },
    dead_letter: {
      in_dlq: deadJobs.length > 0 || deadEvents.length > 0,
      jobs: deadJobs.map((row) => ({
        id: row.id,
        kind: row.kind,
        attempts: row.attempts,
        max_attempts: row.max_attempts,
        last_error: row.last_error,
      })),
      events: deadEvents.map((row) => ({
        id: row.id,
        event_key: row.event_key,
        attempts: row.attempts,
        max_attempts: row.max_attempts,
        last_error: row.last_error,
      })),
    },
    compensation: {
      triggered: Boolean(compensationStarted),
      completed: Boolean(compensationCompleted),
      failed: Boolean(compensationFailed),
      reason: str((compensationStarted?.payload as Record<string, unknown> | null)?.reason),
      steps: compensationSteps,
    },
    safe_revert: {
      triggered: Boolean(safeRevertStarted) || safeReverts.rows.length > 0,
      target: lastRevert?.target ?? str((safeRevertStarted?.payload as Record<string, unknown> | null)?.target),
      status: lastRevert?.status ?? null,
      failed_step_id: lastRevert?.failed_step_id ?? null,
      reason:
        lastRevert?.reason ??
        str((safeRevertStarted?.payload as Record<string, unknown> | null)?.reason),
      started_at: iso(safeRevertStarted?.created_at ?? lastRevert?.created_at ?? null),
      finished_at: iso(lastRevert?.finished_at ?? null),
      error: lastRevert?.error ?? null,
    },
    timeline: audit.rows.map((row) => {
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const summary =
        str(payload.error) ??
        str(payload.reason) ??
        str(payload.decision) ??
        (payload.from && payload.to ? `${String(payload.from)} → ${String(payload.to)}` : null) ??
        str(payload.final_state);
      return {
        seq: Number(row.seq),
        at: iso(row.created_at),
        category: row.category,
        action: row.action,
        result: row.result,
        actor_id: row.actor_id,
        actor_role: row.actor_role,
        summary,
      };
    }),
  };

  const data = {
    instance: {
      id: instance.id,
      scenario_key: instance.scenario_key,
      scenario_version: instance.scenario_version,
      state: instance.state,
      outcome: instance.outcome,
      initiator_user_id: instance.initiator_user_id,
      org_unit_id: instance.org_unit_id,
      payload: instance.payload ?? {},
      created_at: iso(instance.created_at),
      updated_at: iso(instance.updated_at),
      closed_at: iso(instance.closed_at),
    },
    shape_a_runs: shapeA.rows.map((row) => ({
      id: row.id,
      step_id: row.step_id,
      workflow_id: row.workflow_id,
      run_id: row.run_id,
      status: row.status,
      created_at: iso(row.created_at),
    })),
    shape_b: {
      sessions: sessions.rows.map((row) => ({
        id: row.id,
        step_id: row.step_id,
        status: row.status,
        stop_reason: row.stop_reason,
        budget: row.budget ?? {},
        steps: row.steps,
        tool_calls: row.tool_calls,
        cost_units: Number(row.cost_units),
        error: row.error,
        started_at: iso(row.started_at),
        ended_at: iso(row.ended_at),
      })),
      turns: turns.rows.map((row) => ({
        id: row.id,
        session_id: row.session_id,
        turn: row.turn,
        action: row.action,
        tool_name: row.tool_name,
        args_digest: row.args_digest,
        result_digest: row.result_digest,
        decision: row.decision,
        stop_reason: row.stop_reason,
        duration_ms: row.duration_ms,
        payload: row.payload ?? {},
        created_at: iso(row.created_at),
      })),
    },
    costs: {
      metering: ledger.rows.map((row) => ({
        metric: row.metric,
        reserved: Number(row.reserved ?? 0),
        consumed: Number(row.consumed ?? 0),
        used: Number(row.reserved ?? 0) + Number(row.consumed ?? 0),
      })),
      llm: {
        calls: Number(llmCost.rows[0]?.calls ?? 0),
        tokens: Number(llmCost.rows[0]?.tokens ?? 0),
        // LLM 成本（与 cost_units 分开：一个是模型花费，一个是动作成本单位）
        llm_cost: Number(Number(llmCost.rows[0]?.cost ?? 0).toFixed(6)),
      },
      total_cost_units: ledger.rows
        .filter((row) => row.metric === 'cost_units')
        .reduce((sum, row) => sum + Number(row.consumed ?? 0), 0),
    },
    planner: {
      plans: taskPlans.rows.map((row) => ({
        id: row.id,
        goal: row.goal,
        status: row.status,
        stop_reason: row.stop_reason,
        budget: row.budget ?? {},
        plan: row.plan ?? null,
        plan_count: Array.isArray(row.plans) ? row.plans.length : 0,
        attempts: row.attempts,
        replans: row.replans,
        steps: row.turns,
        tool_calls: row.tool_calls,
        cost_units: Number(row.cost_units ?? 0),
        duration_ms: row.duration_ms,
        approval_id: row.approval_id,
        pending_step_id: row.pending_step_id,
        error: row.error,
        created_at: iso(row.created_at),
        updated_at: iso(row.updated_at),
        ended_at: iso(row.ended_at),
      })),
      steps: taskPlanSteps.rows.map((row) => ({
        id: row.id,
        plan_id: row.plan_id,
        attempt: row.attempt,
        step_id: row.step_id,
        title: row.title,
        status: row.status,
        stop_reason: row.stop_reason,
        session_id: row.session_id,
        steps: row.turns,
        tool_calls: row.tool_calls,
        cost_units: Number(row.cost_units ?? 0),
        duration_ms: row.duration_ms,
        output: row.output ?? null,
        error: row.error,
        approval_id: row.approval_id,
        compensation_id: row.compensation_id,
        compensation_status: row.compensation_status,
        compensation_error: row.compensation_error,
        created_at: iso(row.created_at),
      })),
    },
    shape_d: {
      events: dEvents.rows.map((row) => ({
        id: row.id,
        event_key: row.event_key,
        idempotency_key: row.idempotency_key,
        event_time: iso(row.event_time),
        status: row.status,
        attempts: row.attempts,
        max_attempts: row.max_attempts,
        instance_id: row.instance_id,
        consumed_by_instance_id: row.consumed_by_instance_id,
        last_error: row.last_error,
        result: row.result ?? null,
        consumed_at: iso(row.consumed_at),
        created_at: iso(row.created_at),
      })),
    },
    shape_f: {
      batches: fBatches.rows.map((row) => ({
        id: row.id,
        step_id: row.step_id,
        status: row.status,
        stop_reason: row.stop_reason,
        budget: row.budget ?? {},
        total_items: row.total_items,
        succeeded_items: row.succeeded_items,
        failed_items: row.failed_items,
        skipped_items: row.skipped_items,
        cost_units: Number(row.cost_units),
        retry_of_batch_id: row.retry_of_batch_id,
        error: row.error,
        started_at: iso(row.started_at),
        ended_at: iso(row.ended_at),
      })),
      items: fItems.rows.map((row) => ({
        id: row.id,
        batch_id: row.batch_id,
        seq: row.seq,
        item_key: row.item_key,
        status: row.status,
        attempts: row.attempts,
        max_attempts: row.max_attempts,
        input: row.input ?? {},
        output: row.output ?? null,
        error: row.error,
        duration_ms: row.duration_ms,
        created_at: iso(row.created_at),
      })),
    },
    events: events.rows.map((row) => ({
      id: row.id,
      seq: Number(row.seq),
      type: row.type,
      name: row.name,
      payload: row.payload ?? {},
      duration_ms: row.duration_ms,
      created_at: iso(row.created_at),
    })),
    diagnostics,
    audit: audit.rows.map((row) => ({
      id: row.id,
      seq: Number(row.seq),
      category: row.category,
      action: row.action,
      actor_id: row.actor_id,
      actor_role: row.actor_role,
      resource_type: row.resource_type,
      resource_id: row.resource_id,
      result: row.result,
      payload: row.payload,
      hash: row.hash,
      created_at: iso(row.created_at),
    })),
  };
  // 详情视图包含实例 / 事件 / 审批 / 批量条目等多层 payload，统一递归脱敏
  const masked = await maskResponse({
    tenantId,
    data,
    endpoint: `GET /api/v1/kernel/instances/${id}`,
    actor: { id: actor.id, role: actor.role },
  });
  return apiSuccess(masked);
}
