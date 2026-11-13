import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { isPlatformAdmin, policyActorScope } from '@/kernel/policy/access';
import { evaluateAlerts } from '@/kernel/alerts';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/alerts/evaluate
 * body: { probe_failures?: number, notify?: boolean }
 *
 * 立即求值一次 6 类告警；同一告警在冷却窗口内只提醒一次。
 * scheduler 周期调用同一函数（本接口只是手动触发入口）。
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可触发告警求值', 403, 403);

  let body: { probe_failures?: unknown; notify?: unknown; tenant_id?: unknown } = {};
  try {
    body = (await request.json().catch(() => ({}))) as typeof body;
  } catch {
    body = {};
  }
  if (
    body.tenant_id !== undefined &&
    String(body.tenant_id) !== tenantOf(actor) &&
    !isPlatformAdmin(actor)
  ) {
    return apiError('禁止跨租户触发告警求值', 403, 403);
  }
  const tenantId =
    body.tenant_id !== undefined && isPlatformAdmin(actor)
      ? String(body.tenant_id)
      : tenantOf(actor);

  try {
    const evaluation = await evaluateAlerts({
      tenantId,
      probeFailures: body.probe_failures === undefined ? 0 : Number(body.probe_failures),
      actorId: actor.id,
      notify: body.notify === undefined ? true : Boolean(body.notify),
    });
    return apiSuccess({ evaluation });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
