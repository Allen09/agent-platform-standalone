import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import { isPlatformAdmin, policyActorScope } from '@/kernel/policy/access';
import {
  ALERT_KEYS,
  getAlertThresholds,
  isAlertKey,
  setAlertThreshold,
} from '@/kernel/alerts';

export const runtime = 'nodejs';

/**
 * GET  /api/v1/kernel/alerts/thresholds   当前阈值（含默认值来源）
 * POST /api/v1/kernel/alerts/thresholds   按租户覆盖阈值
 * body: { key, threshold, enabled?, cooldown_seconds? }
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可查看告警阈值', 403, 403);

  const url = new URL(request.url);
  const requestedTenant = textParam(url, 'tenant_id');
  if (scope.kind === 'tenant' && requestedTenant && requestedTenant !== scope.tenantId) {
    return apiError('禁止跨租户查看告警阈值', 403, 403);
  }
  const tenantId = scope.kind === 'platform' ? (requestedTenant ?? scope.tenantId) : scope.tenantId;

  try {
    const configs = await getAlertThresholds(tenantId);
    const items = ALERT_KEYS.map((key) => configs[key]);
    return apiSuccess({ items, total: items.length, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可修改告警阈值', 403, 403);

  let body: {
    key?: unknown;
    threshold?: unknown;
    enabled?: unknown;
    cooldown_seconds?: unknown;
    tenant_id?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  if (typeof body.key !== 'string' || !isAlertKey(body.key)) {
    return apiError(`key 只能是 ${ALERT_KEYS.join(' / ')}`, 400, 400);
  }
  if (!Number.isFinite(Number(body.threshold))) {
    return apiError('threshold 必须是数字', 400, 400);
  }
  if (body.tenant_id !== undefined && String(body.tenant_id) !== tenantOf(actor) && scope.kind !== 'platform') {
    return apiError('禁止跨租户修改告警阈值', 403, 403);
  }
  const tenantId =
    body.tenant_id !== undefined && scope.kind === 'platform' ? String(body.tenant_id) : tenantOf(actor);

  try {
    const config = await setAlertThreshold({
      tenantId,
      key: body.key,
      threshold: Number(body.threshold),
      enabled: body.enabled === undefined ? true : Boolean(body.enabled),
      cooldownSeconds:
        body.cooldown_seconds === undefined ? undefined : Number(body.cooldown_seconds),
      actorId: actor.id,
    });
    await createAuditApi({ scenarioKey: 'kernel.alerts', tenantId })
      .append({
        category: 'decision',
        action: 'alert.threshold_updated',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_alert_threshold',
        resourceId: `${tenantId}:${body.key}`,
        payload: {
          key: body.key,
          threshold: config.threshold,
          previous_source: config.source,
          enabled: config.enabled,
          cooldown_seconds: config.cooldownSeconds,
        },
      })
      .catch(() => undefined);
    return apiSuccess({ threshold: config, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
