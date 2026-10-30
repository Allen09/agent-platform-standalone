import { apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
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
      const actorFail = await getCurrentUser(request).catch(() => null);
      if (actorFail) {
        await recordAudit({
          action:
            decision === 'rejected' ? AUDIT.WORKFLOW_REJECT : AUDIT.WORKFLOW_APPROVE,
          actor: {
            id: actorFail.id,
            email: actorFail.email,
            role: actorFail.role,
          },
          request,
          resourceType: 'workflow_run',
          resourceId: runId,
          result: 'failure',
          detail: { node_id, decision, comment },
          errorMsg: result.error || '审批失败',
        });
      }
      return apiError(result.error || '审批失败');
    }

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
      await recordAudit({
        action:
          decision === 'rejected' ? AUDIT.WORKFLOW_REJECT : AUDIT.WORKFLOW_APPROVE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'workflow_run',
        resourceId: runId,
        result: 'success',
        detail: { node_id, decision, comment, has_modifications: !!modifications },
      });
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
