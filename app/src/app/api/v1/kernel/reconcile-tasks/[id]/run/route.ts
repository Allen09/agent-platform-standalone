import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { runReconcileTaskNow } from '@/kernel/reconcile';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/reconcile-tasks/{id}/run
 *
 * 立即执行一轮，不改变 next_run_at。member+ 可触发；viewer 只读。
 * 数据源失败时返回 200 + run.status=failed（失败原因已落库并发通知）。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能触发对账', 403, 403);
  const { id } = await params;
  try {
    const summary = await runReconcileTaskNow({
      tenantId: tenantOf(actor),
      taskId: id,
      actorId: actor.id,
    });
    return apiSuccess(summary);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
