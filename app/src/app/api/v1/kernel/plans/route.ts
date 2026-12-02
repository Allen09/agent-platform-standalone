import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { resolveDefaultModelName } from '@/lib/litellm';
import {
  buildToolPlannerSpec,
  createDbTaskPlanStore,
  createKernelContext,
  findAdmittedPack,
  maskResponse,
  normalizeTaskPlanBudget,
  runTaskPlan,
  toErrorResponse,
  type KernelActor,
  type PlannerRuntimeOptions,
} from '@/kernel';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

interface InstanceRow {
  id: string;
  scenario_key: string;
  scenario_version: string;
  initiator_user_id: string | null;
  org_unit_id: string | null;
}

interface PlanListRow {
  id: string;
  instance_id: string;
  scenario_key: string;
  goal: string;
  status: string;
  stop_reason: string | null;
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

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

async function loadVisibleInstance(
  tenantId: string,
  instanceId: string,
  actor: { id: string; role: string; team_id: string | null },
): Promise<InstanceRow | null> {
  const { rows } = await queryDb<InstanceRow>(
    `SELECT id, scenario_key, scenario_version, initiator_user_id, org_unit_id
       FROM kernel_instances WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [instanceId, tenantId],
  );
  const row = rows[0];
  if (!row) return null;
  const visible =
    actor.role === 'admin' ||
    row.initiator_user_id === actor.id ||
    (row.org_unit_id !== null && row.org_unit_id === actor.team_id);
  return visible ? row : null;
}

/**
 * GET /api/v1/kernel/plans?instance_id=&status=&limit=
 * 计划运行列表（治理控制台 / 审计排查用）。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const instanceId = (url.searchParams.get('instance_id') ?? '').trim();
  const status = (url.searchParams.get('status') ?? '').trim();
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);

  const conditions = ['tenant_id = $1'];
  const values: unknown[] = [tenantId];
  if (instanceId) {
    values.push(instanceId);
    conditions.push(`instance_id = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`status = $${values.length}`);
  }
  if (actor.role !== 'admin') {
    values.push(actor.id, actor.team_id);
    conditions.push(
      `instance_id IN (SELECT id FROM kernel_instances WHERE tenant_id = $1
         AND (initiator_user_id = $${values.length - 1}
              OR (org_unit_id IS NOT NULL AND org_unit_id = $${values.length})))`,
    );
  }

  const { rows } = await queryDb<PlanListRow>(
    `SELECT id, instance_id, scenario_key, goal, status, stop_reason, attempts, replans,
            turns, tool_calls, cost_units, duration_ms, approval_id, pending_step_id, error,
            created_at, updated_at, ended_at
       FROM kernel_task_plans
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC
      LIMIT ${limit}`,
    values,
  );

  return apiSuccess({
    plans: rows.map((row) => ({
      id: row.id,
      instance_id: row.instance_id,
      scenario_key: row.scenario_key,
      goal: row.goal,
      status: row.status,
      stop_reason: row.stop_reason,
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
  });
}

function normalizeOptionalObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * POST /api/v1/kernel/plans
 *
 * 在既有实例上运行一次 LLM 任务计划。计划生成后仍走统一校验 / 重规划 / 预算闸门；
 * 工具动作仍由形态 B 的统一工具出口执行。
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读角色不能运行任务计划', 403, 403);

  let body: Record<string, unknown> = {};
  try {
    const parsed = (await request.json()) as unknown;
    body = normalizeOptionalObject(parsed) ?? {};
  } catch {
    return apiError('请求体必须是 JSON');
  }

  const instanceId = String(body.instance_id ?? '').trim();
  const goal = String(body.goal ?? '').trim();
  if (!instanceId) return apiError('instance_id 必填');
  if (!goal) return apiError('goal 必填');

  const tenantId = tenantOf(actor);
  const instance = await loadVisibleInstance(tenantId, instanceId, actor);
  if (!instance) return apiError('实例不存在或无权访问', 404, 404);

  try {
    await ensureKernelBooted();
    const pack = findAdmittedPack(instance.scenario_key, instance.scenario_version);
    if (!pack) {
      return apiError(`场景版本未加载：${instance.scenario_key}@${instance.scenario_version}`, 1, 409);
    }

    const kernelActor: KernelActor = {
      id: actor.id,
      role: actor.role,
      teamId: actor.team_id,
      tenantId: actor.tenant_id,
      email: actor.email,
    };
    const { ctx } = await createKernelContext({
      pack,
      actor: kernelActor,
      refs: { instanceId },
      version: instance.scenario_version,
    });

    let modelAlias = String(body.model_alias ?? '').trim();
    if (!modelAlias) {
      const resolved = await resolveDefaultModelName();
      modelAlias = resolved.model ?? '';
    }
    if (!modelAlias) return apiError('没有可用的模型别名，请传入 model_alias 或配置默认模型', 1, 400);

    const budget = normalizeTaskPlanBudget(
      normalizeOptionalObject(body.budget) as Parameters<typeof normalizeTaskPlanBudget>[0],
    );
    const options: PlannerRuntimeOptions = {
      model_alias: modelAlias,
      available_tools: (pack.manifest.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.input_schema as unknown as Record<string, unknown> | undefined,
      })),
      compensation_steps: (pack.manifest.shapes ?? [])
        .filter((shape) => Boolean(shape.compensate))
        .map((shape) => ({ step_id: shape.id, description: shape.description })),
      temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
      max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
      timeout_ms: typeof body.timeout_ms === 'number' ? body.timeout_ms : undefined,
      max_steps: budget.maxPlanSteps,
      step_cost: typeof body.step_cost === 'number' ? body.step_cost : undefined,
      shape_step_id: typeof body.shape_step_id === 'string' ? body.shape_step_id : undefined,
      step_budget: normalizeOptionalObject(body.step_budget),
    };
    const spec = buildToolPlannerSpec(goal, options, budget.maxPlanSteps);
    spec.budget = budget;

    const input = normalizeOptionalObject(body.input) ?? {};
    const result = await runTaskPlan(ctx, spec, input, { store: createDbTaskPlanStore() });

    const masked = await maskResponse({
      tenantId,
      data: result,
      endpoint: 'POST /api/v1/kernel/plans',
      actor: { id: actor.id, role: actor.role },
    });
    return apiSuccess(masked);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
