import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { requireQualityAccess } from '@/lib/quality-access';
import {
  claimAnnotationTask,
  labelAnnotationTask,
  listAnnotationTasks,
  skipAnnotationTask,
  toErrorResponse,
} from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/annotations — 标注队列 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const url = new URL(request.url);
  try {
    const items = await listAnnotationTasks({
      tenantId: tenantOf(actor),
      status: url.searchParams.get('status'),
      limit: Number(url.searchParams.get('limit') ?? 100),
    });
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** PATCH /api/v1/kernel/quality/annotations — claim / label / skip */
export async function PATCH(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const id = typeof body.id === 'string' ? body.id : '';
  const action = typeof body.action === 'string' ? body.action : '';
  if (!id) return apiError('id 必填');
  const tenantId = tenantOf(actor);

  try {
    if (action === 'claim') {
      const item = await claimAnnotationTask({
        tenantId,
        id,
        assignee: typeof body.assignee === 'string' ? body.assignee : actor.id,
      });
      return apiSuccess({ item });
    }
    if (action === 'label') {
      const item = await labelAnnotationTask({
        tenantId,
        id,
        actorId: actor.id,
        labels: body.labels,
        rootCause: body.root_cause,
        note: typeof body.note === 'string' ? body.note : null,
        reviewerId: typeof body.reviewer_id === 'string' ? body.reviewer_id : null,
      });
      return apiSuccess({ item });
    }
    if (action === 'skip') {
      const item = await skipAnnotationTask({ tenantId, id });
      return apiSuccess({ item });
    }
    return apiError('action 只能是 claim / label / skip');
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
