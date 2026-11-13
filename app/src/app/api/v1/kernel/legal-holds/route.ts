import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  listLegalHolds,
  placeLegalHold,
  releaseLegalHold,
  type LegalHoldScope,
} from '@/kernel/legal-hold';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

function toView(row: {
  id: string;
  scope_type: LegalHoldScope;
  resource_type: string | null;
  resource_id: string | null;
  reason: string;
  placed_by: string;
  placed_at: Date | string;
  released_by: string | null;
  released_at: Date | string | null;
}) {
  return {
    id: row.id,
    scope_type: row.scope_type,
    resource_type: row.resource_type,
    resource_id: row.resource_id,
    reason: row.reason,
    placed_by: row.placed_by,
    placed_at: iso(row.placed_at),
    released_by: row.released_by,
    released_at: iso(row.released_at),
  };
}

/** GET /api/v1/kernel/legal-holds?active=1 —— 本租户法律保留清单 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const activeOnly = (url.searchParams.get('active') ?? '') === '1';
  const rows = await listLegalHolds(tenantId, { activeOnly });
  return apiSuccess({ tenant_id: tenantId, items: rows.map(toView) });
}

/**
 * POST /api/v1/kernel/legal-holds
 *
 * body: { scope_type:'tenant'|'resource', resource_type?, resource_id?, reason }
 * 只有管理员可以放置；放置后保留策略不得删除或归档对应范围。
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以放置法律保留', 403, 403);

  const tenantId = tenantOf(actor);
  const audit = createAuditApi({ scenarioKey: 'kernel.legal_hold', tenantId });
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  const requestedTenant = String(body.tenant_id ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'legal_hold.cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_legal_hold',
      resourceId: requestedTenant,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: requestedTenant, operation: 'place' },
    });
    return apiError('不能为其它租户放置法律保留', 403, 403);
  }

  try {
    const row = await placeLegalHold({
      tenantId,
      scopeType: String(body.scope_type ?? 'tenant') as LegalHoldScope,
      resourceType: body.resource_type === undefined ? null : String(body.resource_type),
      resourceId: body.resource_id === undefined ? null : String(body.resource_id),
      reason: String(body.reason ?? ''),
      actorId: actor.id,
    });
    await audit.append({
      category: 'state_changed',
      action: 'legal_hold.placed',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_legal_hold',
      resourceId: row.id,
      payload: {
        tenant_id: tenantId,
        hold_id: row.id,
        scope_type: row.scope_type,
        resource_type: row.resource_type,
        resource_id: row.resource_id,
        reason: row.reason,
      },
    });
    return apiSuccess({ tenant_id: tenantId, hold: toView(row) });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '放置法律保留失败', 1, 400);
  }
}

/** DELETE /api/v1/kernel/legal-holds?id=... —— 仅管理员；解除本身写审计 */
export async function DELETE(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以解除法律保留', 403, 403);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const id = (url.searchParams.get('id') ?? '').trim();
  if (!id) return apiError('id 必填');

  const audit = createAuditApi({ scenarioKey: 'kernel.legal_hold', tenantId });
  try {
    const row = await releaseLegalHold({ tenantId, id, actorId: actor.id });
    await audit.append({
      category: 'state_changed',
      action: 'legal_hold.released',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_legal_hold',
      resourceId: row.id,
      payload: {
        tenant_id: tenantId,
        hold_id: row.id,
        scope_type: row.scope_type,
        resource_type: row.resource_type,
        resource_id: row.resource_id,
      },
    });
    return apiSuccess({ tenant_id: tenantId, hold: toView(row) });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '解除法律保留失败', 1, 404);
  }
}
