import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { getTenantScenarioSetting, listVersions, resolveScenarioVersion, setScenarioPlatformEnabled } from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/scenarios/{key}
 *
 * 场景目录详情：平台注册表 + 版本清单 + 当前租户开关 / 解析版本。
 * 平台目录全租户共享；租户视角只返回本租户的开关与解析结果。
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

  const [registry, versions, setting, resolved] = await Promise.all([
    queryDb<{ scenario_key: string; version: string; status: string; enabled: boolean; last_error: string | null; admitted_at: Date | string | null }>(
      `SELECT scenario_key, version, status, enabled, last_error, admitted_at
       FROM kernel_scenario_registry WHERE scenario_key = $1 LIMIT 1`,
      [key],
    ),
    listVersions(key),
    getTenantScenarioSetting(key, tenantId),
    resolveScenarioVersion(key, tenantId),
  ]);
  if (!registry.rows[0]) return apiError(`场景不存在：${key}`, 404, 404);

  return apiSuccess({
    scenario: { ...registry.rows[0], admitted_at: registry.rows[0].admitted_at ? new Date(registry.rows[0].admitted_at).toISOString() : null },
    versions: versions.map((row) => ({
      scenario_key: row.scenario_key,
      version: row.version,
      checksum: row.checksum,
      status: row.status,
      enabled: row.enabled,
      gray_percent: row.gray_percent,
      is_current: row.is_current,
      approved_by: row.approved_by,
      approved_at: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    })),
    tenant: {
      tenant_id: tenantId,
      enabled: setting?.enabled ?? true,
      updated_by: setting?.updated_by ?? null,
      resolved_version: resolved?.version ?? null,
      resolved_source: resolved?.source ?? null,
    },
  });
}

/**
 * PATCH /api/v1/kernel/scenarios/{key}
 *
 * 平台级启用 / 停用（作用于场景目录本身，所有租户共享）。
 * 仅 admin；租户级开关请走 /tenants（按租户独立、不能跨租户）。
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以启停场景目录', 403, 403);

  const { key } = await params;
  let body: { enabled?: unknown } = {};
  try {
    body = (await request.json()) as { enabled?: unknown };
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (typeof body.enabled !== 'boolean') return apiError('enabled 必须是布尔值');

  const tenantId = tenantOf(actor);
  const existing = await queryDb<{ scenario_key: string }>(
    `SELECT scenario_key FROM kernel_scenario_registry WHERE scenario_key = $1 LIMIT 1`,
    [key],
  );
  if (!existing.rows[0]) return apiError(`场景不存在：${key}`, 404, 404);

  await setScenarioPlatformEnabled(key, body.enabled);
  const audit = createAuditApi({ scenarioKey: key, tenantId });
  await audit.append({
    category: 'state_changed',
    action: body.enabled ? 'scenario.platform_enabled' : 'scenario.platform_disabled',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_scenario',
    resourceId: key,
    payload: { enabled: body.enabled, tenant_id: tenantId, scope: 'platform' },
  });

  return apiSuccess({ scenario_key: key, enabled: body.enabled, scope: 'platform' });
}
