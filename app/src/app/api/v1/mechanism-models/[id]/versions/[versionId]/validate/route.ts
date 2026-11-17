import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { validateVersion } from '@/lib/mechanism';

// POST /api/v1/mechanism-models/:id/versions/:versionId/validate
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id, versionId } = await params;
    const result = await validateVersion(id, versionId, user);
    await recordAudit({
      action: AUDIT.MECHANISM_VALIDATE,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      result: result.ok ? 'success' : 'failure',
      detail: { model_id: id, errors: result.issues.filter((i) => i.level === 'error').length },
    });
    return apiSuccess(result, result.ok ? '校验通过' : '校验未通过');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/validate POST');
  }
}
