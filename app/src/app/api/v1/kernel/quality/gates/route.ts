import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { requireQualityAccess } from '@/lib/quality-access';
import { listQualityGates, setQualityGate, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/gates — 闸门配置列表 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;
  try {
    const items = await listQualityGates(tenantOf(actor));
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** PUT /api/v1/kernel/quality/gates — 新建/更新闸门配置 */
export async function PUT(request: Request) {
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
    const item = await setQualityGate({
      tenantId: tenantOf(actor),
      targetType: body.target_type,
      targetKey: body.target_key,
      requiredSets: body.required_sets,
      minPassRate: body.min_pass_rate,
      maxRegressions: body.max_regressions,
      maxErrorRate: body.max_error_rate,
      mode: body.mode,
      ttlMinutes: body.ttl_minutes,
      enabled: body.enabled,
      actorId: actor.id,
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
