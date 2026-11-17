import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { createDataSource, listDataSources } from '@/lib/data-sources';

// GET /api/v1/mechanism-data-sources - 数据源 provider 列表
export async function GET(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    return apiSuccess(await listDataSources());
  } catch (e) {
    return faultResponse(e, 'mechanism-data-sources GET');
  }
}

// POST /api/v1/mechanism-data-sources - 登记数据源（http 支持字段映射/超时/auth_ref）
export async function POST(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== 'object') return apiError('请求体非法');
    if ('api_key' in body || 'secret' in body || 'password' in body || 'token' in body) {
      return apiError('禁止直接提交明文密钥，请使用 auth_ref 引用环境变量');
    }
    const created = await createDataSource(body, user);
    await recordAudit({
      action: AUDIT.MECHANISM_DATA_SOURCE_CREATE,
      actor: user,
      request,
      resourceType: 'mechanism_data_source',
      resourceId: String(created.id),
      detail: { name: created.name, provider: created.provider },
    });
    return apiSuccess(created, '数据源已登记');
  } catch (e) {
    return faultResponse(e, 'mechanism-data-sources POST');
  }
}
