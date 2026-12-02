import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { listKillSwitches, setKillSwitch, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/kill-switches — 三作用域（scenario / shape / metric）kill switch 列表 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  try {
    const items = await listKillSwitches();
    return apiSuccess({ items, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * PATCH /api/v1/kernel/kill-switches
 * body: { scope_type: 'scenario'|'shape'|'metric', scope_key: string, enabled: boolean, reason?: string }
 *
 * 仅 admin。enabled=false 表示「停用」（命中后新实例被拒）；enabled=true 表示解除。
 */
export async function PATCH(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以操作 kill switch', 403, 403);

  let body: {
    scope_type?: unknown;
    scope_key?: unknown;
    enabled?: unknown;
    reason?: unknown;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (typeof body.enabled !== 'boolean') return apiError('enabled 必须是布尔值');

  try {
    const item = await setKillSwitch({
      scopeType: body.scope_type,
      scopeKey: body.scope_key,
      enabled: body.enabled,
      reason: typeof body.reason === 'string' ? body.reason : null,
      actor: { id: actor.id, role: actor.role },
      tenantId: tenantOf(actor),
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
