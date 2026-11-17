import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { deleteBinding } from '@/lib/mechanism';

// DELETE /api/v1/mechanism-models/:id/bindings/:bindingId
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; bindingId: string }> },
) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id, bindingId } = await params;
    await deleteBinding(id, bindingId, user);
    return apiSuccess({ id: bindingId }, '解绑成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/bindings/:bindingId DELETE');
  }
}
