import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { loadTaskPlanRun, loadTaskPlanSteps, maskResponse } from '@/kernel';

export const runtime = 'nodejs';

interface InstanceAccessRow {
  initiator_user_id: string | null;
  org_unit_id: string | null;
}

/**
 * GET /api/v1/kernel/plans/{id}
 * 单次计划的完整事实：计划、生成历史、逐步执行结果、用量与终止原因。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const tenantId = tenantOf(actor);
  const { id } = await params;

  const plan = await loadTaskPlanRun(id, tenantId);
  if (!plan) return apiError('计划不存在', 404, 404);

  const access = await queryDb<InstanceAccessRow>(
    `SELECT initiator_user_id, org_unit_id FROM kernel_instances
      WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [plan.instanceId, tenantId],
  );
  const row = access.rows[0];
  if (!row) return apiError('计划所属实例不存在', 404, 404);
  const visible =
    actor.role === 'admin' ||
    row.initiator_user_id === actor.id ||
    (row.org_unit_id !== null && row.org_unit_id === actor.team_id);
  if (!visible) return apiError('无权查看该计划', 403, 403);

  const steps = await loadTaskPlanSteps(id);
  const data = {
    plan: {
      ...plan,
      steps: undefined,
    },
    steps,
  };
  const masked = await maskResponse({
    tenantId,
    data,
    endpoint: `GET /api/v1/kernel/plans/${id}`,
    actor: { id: actor.id, role: actor.role },
  });
  return apiSuccess(masked);
}
