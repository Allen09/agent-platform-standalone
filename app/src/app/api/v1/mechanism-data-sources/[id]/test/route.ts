import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { testDataSource } from '@/lib/data-sources';

// POST /api/v1/mechanism-data-sources/:id/test - 拉取一次数据（成功/失败都可读）
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json().catch(() => ({}))) as {
      values?: Record<string, unknown>;
      query?: Record<string, unknown>;
    };
    if (body && typeof body !== 'object') return apiError('请求体非法');
    const result = await testDataSource(id, { values: body?.values, query: body?.query });
    await recordAudit({
      action: AUDIT.MECHANISM_DATA_SOURCE_TEST,
      actor: user,
      request,
      resourceType: 'mechanism_data_source',
      resourceId: id,
      detail: { ok: result.ok, error_code: result.error_code },
    });
    return apiSuccess(result);
  } catch (e) {
    return faultResponse(e, 'mechanism-data-sources/:id/test POST');
  }
}
