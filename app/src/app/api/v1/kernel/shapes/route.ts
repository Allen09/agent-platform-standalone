import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { listShapeFlags, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/shapes
 * 形态开关目录：内置形态能力 + 当前启停 + 组织白名单。
 * 登录即可查看（只读），启停见 PATCH /api/v1/kernel/shapes/{shape}。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  try {
    const items = await listShapeFlags();
    return apiSuccess({ items, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
