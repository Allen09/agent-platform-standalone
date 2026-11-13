import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { capacitySnapshot } from '@/kernel/concurrency';
import { getProbeStats } from '@/lib/health';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/kernel/capacity
 *
 * 容量与告警聚合（严格本租户）：
 *   - 队列深度 / 死信数；
 *   - 并发占用（活跃槽位）与租户上限；
 *   - 内核吞吐（实例创建、工具调用、审计事件）；
 *   - 拒绝计数与拒绝率；
 *   - 告警阈值形态（死信积压、拒绝率、队列深度、探针失败）。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const requestedTenant = (url.searchParams.get('tenant_id') ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    await createAuditApi({ scenarioKey: 'kernel.capacity', tenantId }).append({
      category: 'denied',
      action: 'capacity.cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_capacity',
      resourceId: requestedTenant,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: requestedTenant },
    });
    return apiError('不能查看其它租户的容量指标', 403, 403);
  }

  const probes = getProbeStats();
  const snapshot = await capacitySnapshot(tenantId, {
    failures: probes.readiness_failures,
  });
  return apiSuccess({
    ...snapshot,
    probes: {
      readiness_calls: probes.readiness_calls,
      readiness_failures: probes.readiness_failures,
      liveness_calls: probes.liveness_calls,
      last_failure_at: probes.last_failure_at,
      last_failure_checks: probes.last_failure_checks,
    },
  });
}
