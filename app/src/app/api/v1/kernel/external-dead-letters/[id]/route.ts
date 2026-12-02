import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { discardExternalDeadLetter, replayExternalDeadLetter } from '@/kernel/external';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/external-dead-letters/{id}
 * body: { action: 'replay' | 'discard' }
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能处理死信', 403, 403);

  const { id } = await params;
  let body: { action?: unknown } = {};
  try {
    body = (await request.json()) as { action?: unknown };
  } catch {
    return apiError('请求体必须是 JSON');
  }

  try {
    if (body.action === 'replay') {
      const result = await replayExternalDeadLetter({
        tenantId: actor.tenant_id ?? 't-default',
        id,
        actorId: actor.id,
      });
      return apiSuccess(result);
    }
    if (body.action === 'discard') {
      return apiSuccess(
        await discardExternalDeadLetter({
          tenantId: actor.tenant_id ?? 't-default',
          id,
          actorId: actor.id,
        }),
      );
    }
    return apiError('action 必须是 replay 或 discard');
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
