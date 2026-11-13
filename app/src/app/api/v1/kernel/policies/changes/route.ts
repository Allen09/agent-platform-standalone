import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { textParam } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import { listPolicyChangeRequests } from '@/kernel/policy/changes';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/policies/changes?status=pending&key=&tenant_id=
 * 变更单总览（默认只看本租户；平台管理员可指定 tenant_id）。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可查看变更单', 403, 403);

  const url = new URL(request.url);
  const requestedTenant = textParam(url, 'tenant_id');
  if (scope.kind === 'tenant' && requestedTenant && requestedTenant !== scope.tenantId) {
    return apiError('禁止跨租户查询变更单', 403, 403);
  }
  const tenantId = scope.kind === 'platform' ? (requestedTenant ?? scope.tenantId) : scope.tenantId;

  try {
    const items = await listPolicyChangeRequests({
      tenantId,
      key: textParam(url, 'key'),
      status: textParam(url, 'status'),
      limit: Number(url.searchParams.get('limit') ?? 50),
    });
    return apiSuccess({ items, total: items.length, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
