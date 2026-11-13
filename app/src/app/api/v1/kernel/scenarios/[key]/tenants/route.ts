import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  getTenantScenarioSetting,
  resolveScenarioVersion,
  setTenantScenarioEnabled,
  setTenantVersion,
} from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/scenarios/{key}/tenants
 *
 * 当前租户在该场景上的设置：开关 + 版本钉选 + 解析结果。
 * 租户条件来自登录身份，不接受 query 覆盖（admin 也不能看别的租户）。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { key } = await params;
  const tenantId = tenantOf(actor);
  const [setting, resolved, pin] = await Promise.all([
    getTenantScenarioSetting(key, tenantId),
    resolveScenarioVersion(key, tenantId),
    queryDb<{ version: string }>(
      `SELECT version FROM kernel_scenario_rollouts WHERE tenant_id = $1 AND scenario_key = $2 LIMIT 1`,
      [tenantId, key],
    ),
  ]);

  return apiSuccess({
    tenant_id: tenantId,
    scenario_key: key,
    enabled: setting?.enabled ?? true,
    updated_by: setting?.updated_by ?? null,
    updated_at: setting?.updated_at ? new Date(setting.updated_at).toISOString() : null,
    pinned_version: pin.rows[0]?.version ?? null,
    resolved_version: resolved?.version ?? null,
    resolved_source: resolved?.source ?? null,
  });
}

/**
 * PUT /api/v1/kernel/scenarios/{key}/tenants
 *
 * body: { enabled?: boolean, version?: string|null, tenant_id?: string }
 *
 * 只允许管理员操作，且只能操作自己所属租户：
 * tenant_id 显式传入时必须等于登录租户，否则 403 + 审计（admin 也不能跨租户）。
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const tenantId = tenantOf(actor);

  let body: { enabled?: unknown; version?: unknown; tenant_id?: unknown } = {};
  try {
    body = (await request.json()) as { enabled?: unknown; version?: unknown; tenant_id?: unknown };
  } catch {
    return apiError('请求体必须是 JSON');
  }

  const { key } = await params;
  const audit = createAuditApi({ scenarioKey: key, tenantId });
  if (body.tenant_id !== undefined && String(body.tenant_id) !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'scenario.tenant_cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_scenario',
      resourceId: key,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: body.tenant_id },
    });
    return apiError('不能操作其它租户的场景开关', 403, 403);
  }

  if (actor.role !== 'admin') return apiError('只有管理员可以变更租户场景开关', 403, 403);

  if (typeof body.enabled !== 'boolean' && body.version === undefined) {
    return apiError('enabled 或 version 至少提供一个');
  }

  if (typeof body.enabled === 'boolean') {
    await setTenantScenarioEnabled({
      scenarioKey: key,
      tenantId,
      enabled: body.enabled,
      actorId: actor.id,
    });
    await audit.append({
      category: 'state_changed',
      action: body.enabled ? 'scenario.tenant_enabled' : 'scenario.tenant_disabled',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_scenario',
      resourceId: key,
      payload: { tenant_id: tenantId, enabled: body.enabled },
    });
  }

  if (body.version !== undefined) {
    const version = body.version === null ? null : String(body.version);
    await setTenantVersion({ scenarioKey: key, tenantId, version, actorId: actor.id });
    await audit.append({
      category: 'state_changed',
      action: version === null ? 'scenario.tenant_version_cleared' : 'scenario.tenant_version_pinned',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_scenario',
      resourceId: key,
      payload: { tenant_id: tenantId, version },
    });
  }

  const setting = await getTenantScenarioSetting(key, tenantId);
  const resolved = await resolveScenarioVersion(key, tenantId);
  return apiSuccess({
    tenant_id: tenantId,
    scenario_key: key,
    enabled: setting?.enabled ?? true,
    resolved_version: resolved?.version ?? null,
    resolved_source: resolved?.source ?? null,
  });
}
