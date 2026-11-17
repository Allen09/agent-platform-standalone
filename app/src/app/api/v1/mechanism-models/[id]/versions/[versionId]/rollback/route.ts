import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { rollbackVersion } from '@/lib/mechanism';

// POST /api/v1/mechanism-models/:id/versions/:versionId/rollback - 回滚到指定已发布版本
// body: { line_id?: string, reason?: string }；不传 line_id 表示全量回滚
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
      line_id?: string | null;
      reason?: string | null;
    };
    const result = await rollbackVersion(
      id,
      versionId,
      { line_id: body?.line_id ?? null, reason: body?.reason ?? null },
      user,
    );
    await recordAudit({
      action: AUDIT.MECHANISM_ROLLBACK,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: {
        model_id: id,
        version: result.version.version,
        scope: result.scope,
        line_id: result.line_id,
        reason: body?.reason ?? null,
      },
    });
    return apiSuccess(result, '回滚成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/rollback POST');
  }
}
