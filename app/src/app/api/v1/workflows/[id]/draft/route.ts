import { apiSuccess, apiError } from '@/lib/db';
import { saveDraft, getDraft } from '../../version-service';

export const runtime = 'nodejs';

// GET /api/v1/workflows/:id/draft - 获取草稿
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const draft = await getDraft(id);
    return apiSuccess(draft);
  } catch (err) {
    console.error('[get draft] error:', err);
    return apiError(err instanceof Error ? err.message : '获取草稿失败', 1, 500);
  }
}

// PUT /api/v1/workflows/:id/draft - 保存/更新草稿
// body: { graph_json, created_by? }
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json();
    if (!body.graph_json) {
      return apiError('缺少 graph_json 参数', 1, 400);
    }
    const draft = await saveDraft(id, body.graph_json, {
      created_by: body.created_by,
    });
    return apiSuccess(draft, '草稿已保存');
  } catch (err) {
    console.error('[save draft] error:', err);
    return apiError(err instanceof Error ? err.message : '保存草稿失败', 1, 500);
  }
}

// PATCH 别名
export async function PATCH(
  request: Request,
  params: { params: Promise<{ id: string }> },
) {
  return PUT(request, params);
}
