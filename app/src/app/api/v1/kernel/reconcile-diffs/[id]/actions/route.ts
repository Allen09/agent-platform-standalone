import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import {
  applyReconcileDiffAction,
  isReconcileDiffAction,
  listReconcileDiffActions,
} from '@/kernel/reconcile';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/reconcile-diffs/{id}/actions  处置留痕 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const { id } = await params;
  try {
    const items = await listReconcileDiffActions({ tenantId: tenantOf(actor), diffId: id });
    return apiSuccess({ items, total: items.length, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * POST /api/v1/kernel/reconcile-diffs/{id}/actions
 * body: { action: acknowledge|accept_internal|accept_external|ignore|resolve|reopen, note? }
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能处置差异', 403, 403);
  const { id } = await params;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  const action = body.action;
  if (!isReconcileDiffAction(action)) {
    return apiError('action 只能是 acknowledge / accept_internal / accept_external / ignore / resolve / reopen', 400, 400);
  }
  try {
    const result = await applyReconcileDiffAction({
      tenantId: tenantOf(actor),
      diffId: id,
      action,
      note: body.note === undefined ? null : String(body.note),
      actorId: actor.id,
      actorRole: actor.role,
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
