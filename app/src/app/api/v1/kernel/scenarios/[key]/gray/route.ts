import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { collectVersionMetrics, getCurrentVersion, observeGray } from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/scenarios/{key}/gray
 *
 * 灰度观测视图（严格租户作用域）：
 *   - 状态：running / paused / rolled_back、当前比例、暂停原因；
 *   - 阈值：min_samples / max_error_rate / max_p95_latency_ms / auto_pause；
 *   - 指标：灰度版本 + 当前稳定版本的成功率、错误率、P95 耗时、错误码分布；
 *   - 历史：本租户与平台自动动作（不返回其它租户的操作者）。
 *
 * 指标只统计登录租户的数据，admin 也不能跨租户。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  await ensureKernelBooted();
  const { key } = await params;
  const tenantId = tenantOf(actor);

  const url = new URL(request.url);
  const requestedTenant = (url.searchParams.get('tenant_id') ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    return apiError('不能查看其它租户的灰度指标', 403, 403);
  }

  const observation = await observeGray({ scenarioKey: key, tenantId });
  const current = await getCurrentVersion(key);

  const versionFilter = [observation.version, current?.version].filter(
    (value): value is string => Boolean(value),
  );
  const metrics = await collectVersionMetrics({
    scenarioKey: key,
    tenantId,
    since: observation.started_at ?? null,
    versions: versionFilter.length > 0 ? versionFilter : undefined,
  });

  const { rows: events } = await queryDb<{
    action: string;
    version: string;
    percent: number | null;
    reason: string | null;
    actor_id: string | null;
    created_at: Date | string;
  }>(
    `SELECT action, version, percent, reason, actor_id, created_at
     FROM kernel_scenario_gray_events
     WHERE scenario_key = $1 AND (tenant_id = $2 OR tenant_id = 'platform')
     ORDER BY created_at DESC
     LIMIT 20`,
    [key, tenantId],
  );

  return apiSuccess({
    tenant_id: tenantId,
    scenario_key: key,
    current_version: current?.version ?? null,
    gray: {
      version: observation.version,
      status: observation.status,
      percent: observation.percent,
      started_at: observation.started_at,
      paused_at: observation.paused_at,
      pause_reason: observation.pause_reason,
    },
    policy: observation.policy,
    metrics,
    events: events.map((row) => ({
      action: row.action,
      version: row.version,
      percent: row.percent,
      reason: row.reason,
      actor_id: row.actor_id,
      created_at: iso(row.created_at),
    })),
  });
}
