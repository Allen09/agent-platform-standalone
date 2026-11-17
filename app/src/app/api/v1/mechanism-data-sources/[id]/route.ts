import { apiError, apiSuccess } from '@/lib/db';
import { requireResourceWrite } from '@/lib/access';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { deleteDataSource, getDataSource, updateDataSource } from '@/lib/data-sources';

// GET /api/v1/mechanism-data-sources/:id
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    return apiSuccess(await getDataSource(id));
  } catch (e) {
    return faultResponse(e, 'mechanism-data-sources/:id GET');
  }
}

// PUT /api/v1/mechanism-data-sources/:id
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const ownerDenied = await requireResourceWrite(user, 'mechanism_data_sources', id);
    if (ownerDenied) return ownerDenied;
    const body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== 'object') return apiError('请求体非法');
    if ('api_key' in body || 'secret' in body || 'password' in body || 'token' in body) {
      return apiError('禁止直接提交明文密钥，请使用 auth_ref 引用环境变量');
    }
    const updated = await updateDataSource(id, body);
    await recordAudit({
      action: AUDIT.MECHANISM_DATA_SOURCE_UPDATE,
      actor: user,
      request,
      resourceType: 'mechanism_data_source',
      resourceId: id,
      detail: { name: updated.name, provider: updated.provider },
    });
    return apiSuccess(updated, '数据源已更新');
  } catch (e) {
    return faultResponse(e, 'mechanism-data-sources/:id PUT');
  }
}

// DELETE /api/v1/mechanism-data-sources/:id
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const ownerDenied = await requireResourceWrite(user, 'mechanism_data_sources', id);
    if (ownerDenied) return ownerDenied;
    await deleteDataSource(id);
    await recordAudit({
      action: AUDIT.MECHANISM_DATA_SOURCE_DELETE,
      actor: user,
      request,
      resourceType: 'mechanism_data_source',
      resourceId: id,
      detail: {},
    });
    return apiSuccess({ id }, '数据源已删除');
  } catch (e) {
    return faultResponse(e, 'mechanism-data-sources/:id DELETE');
  }
}
