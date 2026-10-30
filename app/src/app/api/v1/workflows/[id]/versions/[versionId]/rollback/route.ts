import { apiSuccess, apiError } from '@/lib/db';
import { rollbackToVersion } from '../../../../version-service';

export const runtime = 'nodejs';

// POST /api/v1/workflows/:id/versions/:versionId/rollback - 回滚到此版本
// body: { change_summary?, created_by? }
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  try {
    const { id, versionId } = await params;
    const body = await request.json();
    const newVersion = await rollbackToVersion(id, versionId, {
      change_summary: body.change_summary,
      created_by: body.created_by,
    });
    return apiSuccess(newVersion, '回滚成功，已生成新版本');
  } catch (err) {
    console.error('[rollback] error:', err);
    return apiError(err instanceof Error ? err.message : '回滚失败', 1, 500);
  }
}
