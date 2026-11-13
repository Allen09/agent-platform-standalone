import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { isPlatformAdmin, policyActorScope } from '@/kernel/policy/access';
import { actOnRollout, mapPolicyRollout, type PolicyRolloutRow } from '@/kernel/policy/changes';

export const runtime = 'nodejs';

const ROLLOUT_COLUMNS = `id, tenant_id, change_id, policy_id, policy_key, version, scope_type, scope_key,
  from_revision, to_revision, mode, percent, target_tenant_id, status, paused_at, pause_reason,
  rolled_back_at, completed_at, created_by, created_at, updated_at`;

async function loadRollout(id: string): Promise<PolicyRolloutRow | null> {
  const { rows } = await queryDb<PolicyRolloutRow>(
    `SELECT ${ROLLOUT_COLUMNS} FROM kernel_policy_rollouts WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

/** GET /api/v1/kernel/policies/rollouts/{id} 单个灰度单详情 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可查看灰度单', 403, 403);
  const { id } = await params;
  const rollout = await loadRollout(id);
  if (!rollout) return apiError('灰度单不存在', 404, 404);
  if (rollout.scope_type === 'tenant' && rollout.scope_key !== scope.tenantId && scope.kind !== 'platform') {
    return apiError('禁止跨租户查看灰度单', 403, 403);
  }
  return apiSuccess({ rollout: mapPolicyRollout(rollout) });
}

/**
 * POST /api/v1/kernel/policies/rollouts/{id}
 * body: { action: pause | resume | advance | complete | rollback, percent?, revision?, comment? }
 *
 * - advance：percent 递增（默认 +10）；达到 100 自动全量生效；
 * - complete：直接全量生效（写入新修订）；
 * - rollback：回到指定 revision（缺省 from_revision），并记录新的 revision。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可操作灰度', 403, 403);

  const { id } = await params;
  let body: { action?: unknown; percent?: unknown; revision?: unknown; comment?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  const actions = ['pause', 'resume', 'advance', 'complete', 'rollback'] as const;
  if (!actions.includes(body.action as (typeof actions)[number])) {
    return apiError(`action 只能是 ${actions.join(' / ')}`, 400, 400);
  }

  try {
    const rollout = await actOnRollout({
      id,
      action: body.action as (typeof actions)[number],
      percent: body.percent === undefined ? undefined : Number(body.percent),
      revision: body.revision === undefined ? undefined : Number(body.revision),
      comment: typeof body.comment === 'string' ? body.comment : null,
      actorId: actor.id,
      actorTenantId: tenantOf(actor),
      actorRole: actor.role,
      actorIsPlatform: isPlatformAdmin(actor),
    });
    return apiSuccess({ rollout });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
