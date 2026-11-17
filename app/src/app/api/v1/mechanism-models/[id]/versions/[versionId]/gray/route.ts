import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { setGrayConfig } from '@/lib/mechanism';

// POST /api/v1/mechanism-models/:id/versions/:versionId/gray - 按产线/比例灰度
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
    const body = (await request.json()) as Record<string, unknown>;
    const version = await setGrayConfig(id, versionId, body ?? {}, user);
    await recordAudit({
      action: AUDIT.MECHANISM_GRAY,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: { model_id: id, gray: body },
    });
    return apiSuccess(version, '灰度配置已更新');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/gray POST');
  }
}
