import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  DEFAULT_MAX_CONCURRENT_INSTANCES,
  DEFAULT_MAX_TOOL_QPS,
  listConcurrencyLimits,
  setConcurrencyLimits,
} from '@/kernel/concurrency';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/limits —— 本租户并发闸门配置（含进程默认值） */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const rows = await listConcurrencyLimits(tenantId);
  return apiSuccess({
    tenant_id: tenantId,
    defaults: {
      max_instances: DEFAULT_MAX_CONCURRENT_INSTANCES,
      max_tool_qps: DEFAULT_MAX_TOOL_QPS,
    },
    items: rows.map((row) => ({
      scenario_key: row.scenario_key,
      max_instances: row.max_instances,
      max_tool_qps: row.max_tool_qps,
      updated_by: row.updated_by,
      updated_at: new Date(row.updated_at).toISOString(),
    })),
  });
}

/**
 * PUT /api/v1/kernel/limits
 *
 * body: { scenario_key?: '*', max_instances?, max_tool_qps? }
 * 仅管理员；scenario_key='*' 表示租户默认。与业务计量配额完全独立。
 */
export async function PUT(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以修改并发上限', 403, 403);

  const tenantId = tenantOf(actor);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const requestedTenant = String(body.tenant_id ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    await createAuditApi({ scenarioKey: 'kernel.concurrency', tenantId }).append({
      category: 'denied',
      action: 'concurrency.limits_cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_concurrency_limits',
      resourceId: requestedTenant,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: requestedTenant },
    });
    return apiError('不能修改其它租户的并发上限', 403, 403);
  }

  try {
    const row = await setConcurrencyLimits({
      tenantId,
      scenarioKey: body.scenario_key === undefined ? '*' : String(body.scenario_key),
      maxInstances:
        body.max_instances === undefined || body.max_instances === null
          ? null
          : Number(body.max_instances),
      maxToolQps:
        body.max_tool_qps === undefined || body.max_tool_qps === null
          ? null
          : Number(body.max_tool_qps),
      actorId: actor.id,
    });
    await createAuditApi({ scenarioKey: 'kernel.concurrency', tenantId }).append({
      category: 'state_changed',
      action: 'concurrency.limits_updated',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_concurrency_limits',
      resourceId: `${tenantId}:${row.scenario_key}`,
      payload: {
        tenant_id: tenantId,
        scenario_key: row.scenario_key,
        max_instances: row.max_instances,
        max_tool_qps: row.max_tool_qps,
      },
    });
    return apiSuccess({ tenant_id: tenantId, limits: row });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '修改并发上限失败', 1, 400);
  }
}
