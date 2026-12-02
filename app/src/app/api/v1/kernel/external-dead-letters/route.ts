import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { listExternalDeadLetters } from '@/kernel/external';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/external-dead-letters?status=open&connection_id=&limit= */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  try {
    const items = await listExternalDeadLetters({
      tenantId: actor.tenant_id ?? 't-default',
      status: url.searchParams.get('status') ?? undefined,
      connectionId: url.searchParams.get('connection_id') ?? undefined,
      limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
    });
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
