import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { promoteVersion } from '@/lib/mechanism';

// POST /api/v1/mechanism-models/:id/versions/:versionId/promote - 灰度提升为全量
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
    const result = await promoteVersion(id, versionId, user);
    await recordAudit({
      action: AUDIT.MECHANISM_PROMOTE,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: { model_id: id, version: result.version.version, from_gray: true },
    });
    return apiSuccess(result, '已提升为全量');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/promote POST');
  }
}
