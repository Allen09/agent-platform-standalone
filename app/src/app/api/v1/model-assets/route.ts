import { paginatedResponse } from '@/lib/db';
import { authGuard, faultResponse, getPageParams } from '@/lib/mechanism-http';
import { listModelAssets } from '@/lib/mechanism';

// GET /api/v1/model-assets - 统一模型资产目录（llm / mechanism / hybrid）
export async function GET(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { searchParams } = new URL(request.url);
    const { page, pageSize } = getPageParams(searchParams);
    const result = await listModelAssets({
      kind: searchParams.get('kind') || undefined,
      q: searchParams.get('q') || undefined,
      status: searchParams.get('status') || undefined,
      page,
      pageSize,
    });
    return paginatedResponse(result.list, result.total, result.page, result.page_size);
  } catch (e) {
    return faultResponse(e, 'model-assets GET');
  }
}
