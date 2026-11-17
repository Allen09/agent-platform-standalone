import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { updateVersionHybridPlan } from '@/lib/mechanism';

// PUT /api/v1/mechanism-models/:id/versions/:versionId/hybrid - 保存 hybrid 组合编排
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id, versionId } = await params;
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError('请求体非法');
    const plan = (body.plan ?? body) as Record<string, unknown>;
    const version = await updateVersionHybridPlan(id, versionId, plan, user);
    await recordAudit({
      action: AUDIT.MECHANISM_HYBRID_PLAN,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: { model_id: id, mode: plan.mode, child_model_id: (plan.mechanism as Record<string, unknown> | undefined)?.model_id },
    });
    return apiSuccess(version, '组合编排已保存');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/hybrid PUT');
  }
}
