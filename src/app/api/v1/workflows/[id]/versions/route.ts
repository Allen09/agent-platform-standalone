import { apiSuccess, apiError } from '@/lib/db';
import { listVersions, saveVersion } from '../../version-service';

export const runtime = 'nodejs';

// GET /api/v1/workflows/:id/versions - 版本历史列表
// Query: include_draft=true 时包含草稿
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const url = new URL(request.url);
    const includeDraft = url.searchParams.get('include_draft') === 'true';
    const versions = await listVersions(id, includeDraft);
    return apiSuccess(versions);
  } catch (err) {
    console.error('[versions list] error:', err);
    return apiError(err instanceof Error ? err.message : '获取版本列表失败', 1, 500);
  }
}

// POST /api/v1/workflows/:id/versions - 手动保存正式版本
// body: { change_summary?, label? }
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const version = await saveVersion(id, {
      change_summary: body.change_summary,
      label: body.label,
      created_by: body.created_by,
    });
    return apiSuccess(version, '版本保存成功');
  } catch (err) {
    console.error('[save version] error:', err);
    return apiError(err instanceof Error ? err.message : '保存版本失败', 1, 500);
  }
}
