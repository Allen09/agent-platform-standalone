import { apiSuccess, apiError } from '@/lib/db';
import { resumeFromHuman } from '../../../engine';

export const runtime = 'nodejs';

/**
 * POST /api/v1/workflows/runs/{runId}/approve
 * 人工审批：批准/拒绝 human 节点
 * body: { node_id, decision: 'approved'|'rejected', comment?, modifications?: {变量名: 新值} }
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId } = await params;
    const body = await request.json();
    const { node_id, decision, comment, modifications } = body;

    if (!node_id || typeof node_id !== 'string') {
      return apiError('缺少 node_id 参数');
    }
    if (!['approved', 'rejected'].includes(decision)) {
      return apiError('decision 必须是 approved 或 rejected');
    }

    const result = await resumeFromHuman(runId, node_id, {
      decision,
      comment,
      modifications,
    });

    if (!result.success) {
      return apiError(result.error || '审批失败');
    }

    return apiSuccess({
      run_id: runId,
      status: result.status,
    });
  } catch (err) {
    console.error('[approve] error:', err);
    return apiError('审批操作失败', 1, 500);
  }
}
