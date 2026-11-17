import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { offlineVersion } from '@/lib/mechanism';

// POST /api/v1/mechanism-models/:id/versions/:versionId/offline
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
    const version = await offlineVersion(id, versionId, user);
    await recordAudit({
      action: AUDIT.MECHANISM_OFFLINE,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: { model_id: id, version: version.version },
    });
    return apiSuccess(version, '已下架');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/offline POST');
  }
}
