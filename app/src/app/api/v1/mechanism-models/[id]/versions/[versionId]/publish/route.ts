import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { publishVersion } from '@/lib/mechanism';

// POST /api/v1/mechanism-models/:id/versions/:versionId/publish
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
    const body = (await request.json().catch(() => ({}))) as {
      effective_at?: string;
      gray?: Record<string, unknown>;
    };
    const version = await publishVersion(id, versionId, { effectiveAt: body?.effective_at, gray: body?.gray }, user);
    await recordAudit({
      action: AUDIT.MECHANISM_PUBLISH,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: { model_id: id, version: version.version, gray: body?.gray ?? null },
    });
    return apiSuccess(version, '发布成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/publish POST');
  }
}
