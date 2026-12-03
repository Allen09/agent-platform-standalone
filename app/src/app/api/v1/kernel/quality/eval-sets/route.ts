import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { requireQualityAccess } from '@/lib/quality-access';
import { createEvalSet, listEvalSets, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/eval-sets — 评测集列表 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const url = new URL(request.url);
  try {
    const items = await listEvalSets(tenantOf(actor), {
      targetType: url.searchParams.get('target_type'),
      limit: Number(url.searchParams.get('limit') ?? 100),
    });
    return apiSuccess({ items, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** POST /api/v1/kernel/quality/eval-sets — 创建/更新评测集（不含用例） */
export async function POST(request: Request) {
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
  try {
    const item = await createEvalSet({
      tenantId: tenantOf(actor),
      setKey: String(body.set_key ?? ''),
      name: String(body.name ?? ''),
      description: typeof body.description === 'string' ? body.description : null,
      targetType: String(body.target_type ?? 'agent') as never,
      targetKey: typeof body.target_key === 'string' ? body.target_key : null,
      actorId: actor.id,
    });
    return apiSuccess({ item, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
