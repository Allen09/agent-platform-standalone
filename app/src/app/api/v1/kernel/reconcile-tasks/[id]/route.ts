import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import {
  deleteReconcileTask,
  getReconcileTask,
  updateReconcileTask,
  type ReconcileTaskInput,
} from '@/kernel/reconcile';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/reconcile-tasks/{id} */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const { id } = await params;
  try {
    const task = await getReconcileTask(tenantOf(actor), id);
    return apiSuccess({ task, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** PATCH /api/v1/kernel/reconcile-tasks/{id}  局部更新（admin） */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (policyActorScope(actor).kind === 'denied') {
    return apiError('仅管理员可维护对账任务', 403, 403);
  }
  const { id } = await params;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  try {
    const task = await updateReconcileTask({
      tenantId: tenantOf(actor),
      id,
      actorId: actor.id,
      value: body as ReconcileTaskInput,
    });
    return apiSuccess({ task, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** DELETE /api/v1/kernel/reconcile-tasks/{id}（admin） */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (policyActorScope(actor).kind === 'denied') {
    return apiError('仅管理员可删除对账任务', 403, 403);
  }
  const { id } = await params;
  try {
    const result = await deleteReconcileTask({
      tenantId: tenantOf(actor),
      id,
      actorId: actor.id,
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
