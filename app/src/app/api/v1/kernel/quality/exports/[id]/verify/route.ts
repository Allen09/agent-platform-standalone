import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { toErrorResponse, verifyQualityExport } from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/exports/{id}/verify — 用同一 selector 重算 sha256 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以复核导出', 403, 403);

  const { id } = await params;
  try {
    const result = await verifyQualityExport(tenantOf(actor), id);
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
