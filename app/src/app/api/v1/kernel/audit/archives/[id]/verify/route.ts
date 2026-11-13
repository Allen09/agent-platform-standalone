import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { auditArchiveOwner, getTenantArchive, verifyArchive } from '@/kernel/audit/archives';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/audit/archives/{id}/verify
 *
 * 证明归档副本与链一致：逐行重算 hash、与主账本同 seq 比对、校验区间全局链。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const { id } = await params;
  const audit = createAuditApi({ scenarioKey: 'kernel.audit', tenantId });

  const archive = await getTenantArchive(tenantId, id);
  if (!archive) {
    const owner = await auditArchiveOwner(id);
    if (owner && owner !== tenantId) {
      await audit.append({
        category: 'denied',
        action: 'audit.archive_verify_cross_tenant_denied',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_audit_archive',
        resourceId: id,
        result: 'denied',
        payload: { tenant_id: tenantId, target_tenant_id: owner, archive_id: id },
      });
      return apiError('不能校验其它租户的审计归档', 403, 403);
    }
    return apiError('归档不存在', 404, 404);
  }

  const result = await verifyArchive(tenantId, archive);
  await audit.append({
    category: 'decision',
    action: 'audit.archive_verified',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_audit_archive',
    resourceId: id,
    result: result.consistent ? 'success' : 'failure',
    payload: {
      tenant_id: tenantId,
      archive_id: id,
      consistent: result.consistent,
      archived_rows: result.archived_rows,
      live_rows: result.live_rows,
      row_hash_mismatches: result.row_hash_mismatches.length,
      missing_live_rows: result.missing_live_rows.length,
      boundary: result.boundary,
      chain_ok: result.chain.ok,
      broken_at: result.chain.broken_at,
    },
  });
  return apiSuccess(result);
}
