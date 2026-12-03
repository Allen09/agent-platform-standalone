import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import { loadInterlockStats } from '@/kernel/interlock';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/interlocks/stats?interlock_key=&window_hours=168 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (policyActorScope(actor).kind === 'denied') {
    return apiError('仅管理员可查看联锁统计', 403, 403);
  }
  const url = new URL(request.url);
  const windowHours = Number(textParam(url, 'window_hours') ?? 168);
  try {
    const stats = await loadInterlockStats({
      tenantId: tenantOf(actor),
      interlockKey: textParam(url, 'interlock_key'),
      windowHours,
    });
    return apiSuccess({ ...stats, window_hours: windowHours, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
