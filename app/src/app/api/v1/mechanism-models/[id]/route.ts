import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { deleteModel, getModelDetail, updateModel } from '@/lib/mechanism';

// GET /api/v1/mechanism-models/:id - 模型详情（含版本、绑定、调用量）
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    const detail = await getModelDetail(id);
    if (!detail) return apiError('模型不存在', 404, 404);
    return apiSuccess(detail);
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id GET');
  }
}

// PUT /api/v1/mechanism-models/:id - 更新模型元信息
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== 'object') return apiError('请求体非法');
    const updated = await updateModel(id, body, user);
    await recordAudit({
      action: AUDIT.MECHANISM_UPDATE,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: id,
      detail: { fields: Object.keys(body) },
    });
    return apiSuccess(updated, '更新成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id PUT');
  }
}

// DELETE /api/v1/mechanism-models/:id - 软删除（被引用时 409）
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    await deleteModel(id, user);
    await recordAudit({
      action: AUDIT.MECHANISM_DELETE,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: id,
    });
    return apiSuccess({ id }, '删除成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id DELETE');
  }
}
