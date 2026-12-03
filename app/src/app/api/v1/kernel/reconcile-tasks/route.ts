import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import {
  createReconcileTask,
  listReconcileTasks,
  type ReconcileTaskInput,
} from '@/kernel/reconcile';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/reconcile-tasks?enabled=true&keyword=xxx */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const url = new URL(request.url);
  const rawEnabled = textParam(url, 'enabled');
  try {
    const items = await listReconcileTasks(tenantOf(actor), {
      enabled: rawEnabled === null ? null : rawEnabled === 'true',
      keyword: textParam(url, 'keyword'),
    });
    return apiSuccess({ items, total: items.length, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** POST /api/v1/kernel/reconcile-tasks  新增对账任务（admin） */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (policyActorScope(actor).kind === 'denied') {
    return apiError('仅管理员可维护对账任务', 403, 403);
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  try {
    const task = await createReconcileTask({
      tenantId: tenantOf(actor),
      actorId: actor.id,
      value: body as ReconcileTaskInput,
    });
    return apiSuccess({ task, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
