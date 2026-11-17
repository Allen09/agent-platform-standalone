import { apiError, paginatedResponse } from '@/lib/db';
import { invocationDetailAccess, maskInvocationRecord } from '@/lib/access';
import { authGuard, faultResponse, getPageParams } from '@/lib/mechanism-http';
import { getModel, listInvocations } from '@/lib/mechanism';

// GET /api/v1/mechanism-models/:id/invocations
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    const model = await getModel(id);
    if (!model) return apiError('模型不存在', 404, 404);
    const access = invocationDetailAccess(user, model.owner_id);
    if (access === 'denied') {
      return apiError('无权查看他人机理模型的调用明细', 403, 403);
    }
    const { searchParams } = new URL(request.url);
    const { page, pageSize } = getPageParams(searchParams);
    const result = await listInvocations(id, {
      source: searchParams.get('source') || undefined,
      status: searchParams.get('status') || undefined,
      from: searchParams.get('from') || undefined,
      to: searchParams.get('to') || undefined,
      page,
      pageSize,
    });
    const list = access === 'masked' ? result.list.map(maskInvocationRecord) : result.list;
    return paginatedResponse(list, result.total, result.page, result.page_size);
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/invocations GET');
  }
}
