import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { toErrorResponse, verifyTenantFeedbackChain } from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/feedback/verify — 重算反馈锚定哈希链 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以校验反馈链', 403, 403);

  const url = new URL(request.url);
  try {
    const result = await verifyTenantFeedbackChain(tenantOf(actor), {
      limit: Number(url.searchParams.get('limit') ?? 1000),
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
