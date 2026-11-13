import { getCurrentUser } from '@/lib/auth';
import { apiError } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { exportAuditRange, type AuditExportFormat } from '@/kernel/audit/export';
import { isKernelError } from '@/kernel/errors';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

function parseSeq(raw: string | null): number | null | 'invalid' {
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 'invalid';
  return Math.trunc(n);
}

/**
 * GET /api/v1/kernel/audit/export?from_seq=0&to_seq=100&format=ndjson|csv
 *
 * 合规级审计导出：
 *   - 文件头带区间、首条 prev_hash、末条 head_hash、逐行 hash 与重算规范；
 *   - 只导出登录租户的行；显式传其它 tenant_id → 403 + 审计；
 *   - 导出动作写 `audit.exported`（谁、区间、行数、内容 sha256、导出记录 id）。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const audit = createAuditApi({ scenarioKey: 'kernel.audit', tenantId });

  const requestedTenant = (url.searchParams.get('tenant_id') ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'audit.export_cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_audit_export',
      resourceId: requestedTenant,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: requestedTenant, scope: 'range_export' },
    });
    return apiError('不能导出其它租户的审计记录', 403, 403);
  }

  const rawFormat = (url.searchParams.get('format') ?? 'ndjson').trim().toLowerCase();
  if (rawFormat !== 'ndjson' && rawFormat !== 'csv') {
    return apiError('format 必须是 ndjson 或 csv');
  }
  const format = rawFormat as AuditExportFormat;

  const from = parseSeq(url.searchParams.get('from_seq'));
  const to = parseSeq(url.searchParams.get('to_seq'));
  if (from === 'invalid' || to === 'invalid') {
    return apiError('from_seq / to_seq 必须是非负整数');
  }

  try {
    const artifact = await exportAuditRange({
      tenantId,
      fromSeq: from ?? 0,
      toSeq: to,
      format,
      requestedBy: actor.id,
    });
    await audit.append({
      category: 'decision',
      action: 'audit.exported',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_audit_export',
      resourceId: artifact.exportId,
      result: 'success',
      payload: {
        tenant_id: tenantId,
        export_id: artifact.exportId,
        format: artifact.format,
        from_seq: artifact.fromSeq,
        to_seq: artifact.toSeq,
        row_count: artifact.rowCount,
        first_prev_hash: artifact.firstPrevHash,
        last_head_hash: artifact.lastHeadHash,
        content_sha256: artifact.contentSha256,
      },
    });
    const filename = `kernel-audit-${tenantId}-${artifact.fromSeq}-${artifact.toSeq}.${format}`;
    return new Response(artifact.content, {
      status: 200,
      headers: {
        'content-type':
          format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}"`,
        'x-audit-export-id': artifact.exportId,
        'x-audit-tenant': tenantId,
        'x-audit-from-seq': String(artifact.fromSeq),
        'x-audit-to-seq': String(artifact.toSeq),
        'x-audit-row-count': String(artifact.rowCount),
        'x-audit-head-hash': artifact.lastHeadHash ?? '',
        'x-audit-content-sha256': artifact.contentSha256,
      },
    });
  } catch (err) {
    if (isKernelError(err)) {
      await audit.append({
        category: 'error',
        action: 'audit.export_failed',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_audit_export',
        resourceId: tenantId,
        result: 'failure',
        payload: { tenant_id: tenantId, format, error: err.code, message: err.message },
      });
      return apiError(err.message, 1, err.status);
    }
    return apiError(err instanceof Error ? err.message : '导出失败', 1, 500);
  }
}
