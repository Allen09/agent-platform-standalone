import { apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import { runScheduleNow } from '@/lib/scheduler';
import { registerFileCapabilities } from '@/lib/file-runtime';

export const runtime = 'nodejs';

// POST /api/v1/workflows/:id/schedules/:sid/trigger - 立即执行一次（不影响排期）
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; sid: string }> },
) {
  try {
    registerFileCapabilities();
    const { id, sid } = await params;
    const user = await getCurrentUser(request);
    if (!user) return apiError('未登录', 401, 401);

    const result = await runScheduleNow(sid);

    await recordAudit({
      action: AUDIT.WORKFLOW_SCHEDULE_TRIGGER,
      actor: { id: user.id, email: user.email, role: user.role },
      request,
      resourceType: 'workflow_run',
      resourceId: result.runId,
      result: result.status === 'failed' ? 'failure' : 'success',
      detail: { workflow_id: id, schedule_id: sid },
      errorMsg: result.status === 'failed' ? result.errorMessage : null,
    });

    return apiSuccess(
      { run_id: result.runId, status: result.status, error_message: result.errorMessage },
      result.status === 'running' ? '已开始执行' : '执行失败',
    );
  } catch (err) {
    console.error('[schedules/:sid/trigger POST] error:', err);
    return apiError(err instanceof Error ? err.message : '触发失败', 1, 400);
  }
}
