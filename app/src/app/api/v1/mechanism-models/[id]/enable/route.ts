import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { setModelEnabled } from '@/lib/mechanism';

// POST /api/v1/mechanism-models/:id/enable - 启停（真实落库）
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json()) as { enabled?: boolean };
    if (typeof body?.enabled !== 'boolean') return apiError('enabled 必须为布尔值');
    const updated = await setModelEnabled(id, body.enabled, user);
    await recordAudit({
      action: AUDIT.MECHANISM_UPDATE,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: id,
      detail: { enabled: body.enabled },
    });
    return apiSuccess(updated, body.enabled ? '已启用' : '已停用');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/enable POST');
  }
}
