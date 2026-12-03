import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import {
  INTERLOCK_LABELS,
  labelInterlockEvaluation,
  type InterlockLabel,
} from '@/kernel/interlock';

export const runtime = 'nodejs';

/** POST /api/v1/kernel/interlocks/evaluations/{id}/label  body: { label, note } */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (policyActorScope(actor).kind === 'denied') {
    return apiError('仅管理员可回标联锁结果', 403, 403);
  }
  const { id } = await params;
  let body: { label?: unknown; note?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  const label = String(body.label ?? '') as InterlockLabel;
  if (!INTERLOCK_LABELS.includes(label)) {
    return apiError(`label 只能是 ${INTERLOCK_LABELS.join(' / ')}`, 400, 400);
  }
  const tenantId = tenantOf(actor);
  try {
    const updated = await labelInterlockEvaluation({
      id,
      tenantId,
      label,
      note: body.note === undefined ? null : String(body.note),
      actorId: actor.id,
    });
    if (!updated) return apiError('联锁求值记录不存在', 404, 404);
    await createAuditApi({ scenarioKey: 'kernel.interlocks', tenantId })
      .append({
        category: 'decision',
        action: 'interlock.evaluation_labeled',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'safety_interlock_evaluation',
        resourceId: id,
        payload: { label },
      })
      .catch(() => undefined);
    return apiSuccess({ id, label });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
