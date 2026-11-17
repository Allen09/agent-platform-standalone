import { apiError, apiSuccess } from '@/lib/db';
import { requireResourceWrite } from '@/lib/access';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { deleteRuntime, updateRuntime } from '@/lib/mechanism';

// PUT /api/v1/mechanism-runtimes/:id
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const ownerDenied = await requireResourceWrite(user, 'mechanism_runtimes', id);
    if (ownerDenied) return ownerDenied;
    const body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== 'object') return apiError('请求体非法');
    if ('api_key' in body || 'secret' in body || 'password' in body) {
      return apiError('禁止直接提交明文密钥，请使用 auth_ref 引用环境变量/密钥服务');
    }
    return apiSuccess(await updateRuntime(id, body), '更新成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-runtimes/:id PUT');
  }
}

// DELETE /api/v1/mechanism-runtimes/:id
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const ownerDenied = await requireResourceWrite(user, 'mechanism_runtimes', id);
    if (ownerDenied) return ownerDenied;
    await deleteRuntime(id);
    return apiSuccess({ id }, '删除成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-runtimes/:id DELETE');
  }
}
