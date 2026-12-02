import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { testExternalConnection } from '@/kernel/external';

export const runtime = 'nodejs';

/** POST /api/v1/kernel/external-connections/{id}/test — 单连接连通性测试 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能测试外部连接', 403, 403);

  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { timeout_ms?: unknown };
  try {
    const result = await testExternalConnection({
      tenantId: actor.tenant_id ?? 't-default',
      id,
      actorId: actor.id,
      timeoutMs: body?.timeout_ms === undefined ? undefined : Number(body.timeout_ms),
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
