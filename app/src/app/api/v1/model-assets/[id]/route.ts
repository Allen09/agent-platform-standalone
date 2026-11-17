import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { getModelAsset } from '@/lib/mechanism';

// GET /api/v1/model-assets/:id - 统一资产详情
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    const asset = await getModelAsset(id);
    if (!asset) return apiError('模型资产不存在', 404, 404);
    return apiSuccess(asset);
  } catch (e) {
    return faultResponse(e, 'model-assets/:id GET');
  }
}
