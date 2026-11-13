import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi, verifyTenantAuditChain } from '@/kernel/audit';
import {
  auditExportOwner,
  getAuditExport,
  verifyAuditExport,
} from '@/kernel/audit/export';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/audit/exports/{id}/verify
 *
 * 复核一次导出：
 *   1) 用同一生成逻辑重算内容，比对 content_sha256；
 *   2) 重算区间内全局哈希链；
 *   3) 返回首条 prev_hash / 末条 head_hash 以便与下载文件头对照。
 * 导出记录存在但不属于本租户 → 403 + 审计。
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

  const record = await getAuditExport(tenantId, id);
  if (!record) {
    const owner = await auditExportOwner(id);
    if (owner && owner !== tenantId) {
      await audit.append({
        category: 'denied',
        action: 'audit.export_verify_cross_tenant_denied',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_audit_export',
        resourceId: id,
        result: 'denied',
        payload: { tenant_id: tenantId, target_tenant_id: owner, export_id: id },
      });
      return apiError('不能复核其它租户的导出记录', 403, 403);
    }
    return apiError('导出记录不存在', 404, 404);
  }

  const content = await verifyAuditExport(tenantId, record);
  const chain = await verifyTenantAuditChain({
    tenantId,
    fromSeq: Number(record.from_seq),
    toSeq: Number(record.to_seq),
    pageSize: null,
  });

  const ok = content.consistent && chain.ok;
  await audit.append({
    category: 'decision',
    action: 'audit.export_verified',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_audit_export',
    resourceId: id,
    result: ok ? 'success' : 'failure',
    payload: {
      tenant_id: tenantId,
      export_id: id,
      content_sha256_matches: content.consistent,
      chain_ok: chain.ok,
      checked: chain.checkedAll,
      broken_at: chain.brokenAt,
    },
  });

  return apiSuccess({
    tenant_id: tenantId,
    export_id: id,
    ok,
    format: record.format,
    from_seq: Number(record.from_seq),
    to_seq: Number(record.to_seq),
    row_count: Number(record.row_count),
    first_prev_hash: record.first_prev_hash,
    last_head_hash: record.last_head_hash,
    content_sha256: content.storedSha256,
    recomputed_sha256: content.recomputedSha256,
    content_sha256_matches: content.consistent,
    chain: {
      ok: chain.ok,
      checked: chain.checked,
      checked_all: chain.checkedAll,
      broken_at: chain.brokenAt,
    },
    verified_at: new Date().toISOString(),
  });
}
