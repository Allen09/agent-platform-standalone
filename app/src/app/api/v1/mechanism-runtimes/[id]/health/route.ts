import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { checkRuntime } from '@/lib/mechanism-runtime';

// POST /api/v1/mechanism-runtimes/:id/health - 健康检查并落库状态
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const { runtime, health } = await checkRuntime(id);
    await recordAudit({
      action: AUDIT.MECHANISM_RUNTIME_HEALTH,
      actor: user,
      request,
      resourceType: 'mechanism_runtime',
      resourceId: id,
      detail: { ok: health.ok, status: health.status, error_code: health.error_code },
    });
    return apiSuccess({
      runtime_id: runtime.id,
      runtime_name: runtime.name,
      runtime_type: runtime.type,
      ...health,
    });
  } catch (e) {
    return faultResponse(e, 'mechanism-runtimes/:id/health POST');
  }
}
