import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import { listAlertEvents } from '@/kernel/alerts';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/alerts/events?alert_key=&state=&limit= 最近触发 / 恢复记录 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可查看告警记录', 403, 403);

  const url = new URL(request.url);
  const requestedTenant = textParam(url, 'tenant_id');
  if (scope.kind === 'tenant' && requestedTenant && requestedTenant !== scope.tenantId) {
    return apiError('禁止跨租户查看告警记录', 403, 403);
  }
  const tenantId = scope.kind === 'platform' ? (requestedTenant ?? scope.tenantId) : scope.tenantId;

  try {
    const items = await listAlertEvents({
      tenantId,
      alertKey: textParam(url, 'alert_key'),
      state: textParam(url, 'state'),
      limit: Number(url.searchParams.get('limit') ?? 50),
    });
    return apiSuccess({ items, total: items.length, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
