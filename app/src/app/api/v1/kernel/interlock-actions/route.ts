import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { listInterlockActions } from '@/kernel/interlock';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/interlock-actions?status=pending_approval&limit=50 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const url = new URL(request.url);
  try {
    const items = await listInterlockActions({
      tenantId: tenantOf(actor),
      status: textParam(url, 'status'),
      limit: Number(textParam(url, 'limit') ?? 50),
    });
    return apiSuccess({ items, total: items.length, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
