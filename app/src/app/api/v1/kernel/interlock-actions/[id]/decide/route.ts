import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import { decideInterlockAction } from '@/kernel/interlock';

export const runtime = 'nodejs';

/** POST /api/v1/kernel/interlock-actions/{id}/decide  body: { decision: 'approve'|'reject', comment? } */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (policyActorScope(actor).kind === 'denied') {
    return apiError('仅管理员可审批联锁动作', 403, 403);
  }
  const { id } = await params;
  let body: { decision?: unknown; comment?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  const decision = String(body.decision ?? '');
  if (decision !== 'approve' && decision !== 'reject') {
    return apiError('decision 只能是 approve / reject', 400, 400);
  }
  const tenantId = tenantOf(actor);
  try {
    const action = await decideInterlockAction({
      id,
      tenantId,
      decision,
      actorId: actor.id,
      comment: body.comment === undefined ? null : String(body.comment),
    });
    if (!action) return apiError('待审批动作不存在或已处理', 404, 404);
    await createAuditApi({ scenarioKey: 'kernel.interlocks', tenantId })
      .append({
        category: decision === 'approve' ? 'decision' : 'denied',
        action: decision === 'approve' ? 'interlock.action_executed' : 'interlock.action_rejected',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'safety_interlock_action',
        resourceId: action.id,
        payload: {
          interlock_key: action.interlock_key,
          action: action.action,
          status: action.status,
        },
      })
      .catch(() => undefined);
    return apiSuccess({ action, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
