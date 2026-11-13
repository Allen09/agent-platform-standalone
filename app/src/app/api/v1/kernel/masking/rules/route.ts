import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { listMaskingRules, setMaskingRule, type MaskType } from '@/kernel/masking';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/masking/rules
 *
 * 本租户的有效脱敏规则（内置默认 + 租户覆盖）。查询与导出都按这份规则执行。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const tenantId = tenantOf(actor);
  const rules = await listMaskingRules(tenantId);
  return apiSuccess({ tenant_id: tenantId, rules });
}

/**
 * PUT /api/v1/kernel/masking/rules
 *
 * body: { field_key, mask_type: 'phone'|'id_card'|'email'|'account'|'name', enabled?: boolean }
 *
 * 仅 admin；显式传别的 tenant_id → 403 + 审计。
 * 规则改动写审计，之后所有查询 / 导出立即按新规则脱敏。
 */
export async function PUT(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以修改脱敏规则', 403, 403);

  const tenantId = tenantOf(actor);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  if (body.tenant_id !== undefined && String(body.tenant_id) !== tenantId) {
    await createAuditApi({ scenarioKey: 'kernel.masking', tenantId }).append({
      category: 'denied',
      action: 'masking.cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_masking_rule',
      resourceId: String(body.field_key ?? ''),
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: body.tenant_id },
    });
    return apiError('不能修改其它租户的脱敏规则', 403, 403);
  }

  const fieldKey = String(body.field_key ?? '').trim();
  const maskType = String(body.mask_type ?? '') as MaskType;
  const enabled = body.enabled === undefined ? true : Boolean(body.enabled);

  try {
    const rule = await setMaskingRule({
      tenantId,
      fieldKey,
      maskType,
      enabled,
      actorId: actor.id,
    });
    await createAuditApi({ scenarioKey: 'kernel.masking', tenantId }).append({
      category: 'state_changed',
      action: 'masking.rule_updated',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_masking_rule',
      resourceId: `${tenantId}:${rule.field_key}`,
      payload: {
        field_key: rule.field_key,
        mask_type: rule.mask_type,
        enabled: rule.enabled,
      },
    });
    return apiSuccess({ tenant_id: tenantId, rule });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '脱敏规则更新失败', 1, 400);
  }
}
