import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { listDriftConfigs, upsertDriftConfig } from '@/lib/mechanism-drift';

// GET /api/v1/mechanism-models/:id/drift/config
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    return apiSuccess(await listDriftConfigs(id));
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/config GET');
  }
}

// PUT /api/v1/mechanism-models/:id/drift/config
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError('请求体非法');
    const config = await upsertDriftConfig(id, body, user.id);
    await recordAudit({
      action: AUDIT.MECHANISM_DRIFT_CONFIG,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: id,
      detail: { output_code: config.output_code, thresholds: body },
    });
    return apiSuccess(config, '阈值配置已保存');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/config PUT');
  }
}
