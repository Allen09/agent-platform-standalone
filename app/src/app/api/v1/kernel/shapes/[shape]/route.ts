import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { setShapeFlag, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/**
 * PATCH /api/v1/kernel/shapes/{shape}
 * body: { enabled: boolean, whitelist_orgs?: string[], reason?: string }
 *
 * 平台级形态启停（仅 admin）。关闭后新实例创建被拒并写审计；
 * 在途实例不受影响（回滚只作用于新实例，符合发布控制面语义）。
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ shape: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以启停形态', 403, 403);

  const { shape } = await params;
  let body: { enabled?: unknown; whitelist_orgs?: unknown; reason?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (typeof body.enabled !== 'boolean') return apiError('enabled 必须是布尔值');
  const whitelist = Array.isArray(body.whitelist_orgs)
    ? body.whitelist_orgs.map((item) => String(item))
    : [];

  try {
    const flag = await setShapeFlag({
      shape,
      enabled: body.enabled,
      whitelistOrgs: whitelist,
      reason: typeof body.reason === 'string' ? body.reason : null,
      actor: { id: actor.id, role: actor.role },
      tenantId: tenantOf(actor),
    });
    return apiSuccess({ flag });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
