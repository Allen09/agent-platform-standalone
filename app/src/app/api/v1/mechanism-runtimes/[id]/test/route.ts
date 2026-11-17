import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { testRuntimeConnection } from '@/lib/mechanism-runtime';

// POST /api/v1/mechanism-runtimes/:id/test - 测试连接（真实发起一次调用，结果脱敏）
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json().catch(() => ({}))) as {
      inputs?: Record<string, unknown>;
      params?: Record<string, unknown>;
      output_codes?: string[];
    };
    if (body && typeof body !== 'object') return apiError('请求体非法');
    const result = await testRuntimeConnection(id, {
      inputs: body?.inputs,
      params: body?.params,
      output_codes: Array.isArray(body?.output_codes) ? body.output_codes.map(String) : undefined,
    });
    await recordAudit({
      action: AUDIT.MECHANISM_RUNTIME_TEST,
      actor: user,
      request,
      resourceType: 'mechanism_runtime',
      resourceId: id,
      detail: { ok: result.ok, error_code: result.error_code, http_status: result.http_status },
    });
    return apiSuccess(result);
  } catch (e) {
    return faultResponse(e, 'mechanism-runtimes/:id/test POST');
  }
}
