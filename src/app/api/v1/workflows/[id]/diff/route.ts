import { apiSuccess, apiError } from '@/lib/db';
import { diffVersions } from '../../version-service';

export const runtime = 'nodejs';

// GET /api/v1/workflows/:id/diff?from=<versionId>&to=<versionId> - 版本对比
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const url = new URL(request.url);
    const fromId = url.searchParams.get('from');
    const toId = url.searchParams.get('to');
    if (!fromId || !toId) {
      return apiError('必须提供 from 和 to 版本 ID', 1, 400);
    }
    const diff = await diffVersions(fromId, toId);
    return apiSuccess({
      from: fromId,
      to: toId,
      workflow_id: id,
      ...diff,
    });
  } catch (err) {
    console.error('[diff versions] error:', err);
    return apiError(err instanceof Error ? err.message : '对比失败', 1, 500);
  }
}
