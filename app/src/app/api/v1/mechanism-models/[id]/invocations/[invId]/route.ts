import { apiError, apiSuccess } from '@/lib/db';
import { invocationDetailAccess, maskInvocationRecord } from '@/lib/access';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { getInvocation, getModel } from '@/lib/mechanism';

// GET /api/v1/mechanism-models/:id/invocations/:invId
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; invId: string }> },
) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id, invId } = await params;
    const model = await getModel(id);
    if (!model) return apiError('模型不存在', 404, 404);
    const access = invocationDetailAccess(user, model.owner_id);
    if (access === 'denied') {
      return apiError('无权查看他人机理模型的调用明细', 403, 403);
    }
    const invocation = await getInvocation(id, invId);
    if (!invocation) return apiError('调用记录不存在', 404, 404);
    return apiSuccess(access === 'masked' ? maskInvocationRecord(invocation) : invocation);
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/invocations/:invId GET');
  }
}
