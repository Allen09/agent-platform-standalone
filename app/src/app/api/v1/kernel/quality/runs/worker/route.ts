import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { processQualityRegressionJobs, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/** POST /api/v1/kernel/quality/runs/worker — 处理 queued 的 quality.regression 任务 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以触发回归 worker', 403, 403);

  let limit = 5;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    if (body.limit !== undefined) limit = Number(body.limit);
  } catch {
    /* 允许空 body */
  }
  try {
    const result = await processQualityRegressionJobs({ tenantId: tenantOf(actor), limit });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
