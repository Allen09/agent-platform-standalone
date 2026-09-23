import { apiSuccess, apiError } from '@/lib/db';
import { getVersion } from '../../../version-service';

export const runtime = 'nodejs';

// GET /api/v1/workflows/:id/versions/:versionId - 版本详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  try {
    const { versionId } = await params;
    const version = await getVersion(versionId);
    if (!version) {
      return apiError('版本不存在', 404, 404);
    }
    return apiSuccess(version);
  } catch (err) {
    console.error('[version detail] error:', err);
    return apiError(err instanceof Error ? err.message : '获取版本详情失败', 1, 500);
  }
}
