import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  auditArchiveOwner,
  downloadArchive,
  getTenantArchive,
  readArchivePayloads,
} from '@/kernel/audit/archives';
import type { AuditExportFormat } from '@/kernel/audit/export';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/audit/archives/{id}?format=ndjson|csv
 *
 * 归档包下载：内容来自 `kernel_audit_archive_events` 明细副本（不是主账本），
 * 文件头带区间与首尾 hash；不带 format 时返回归档元数据 + 前 20 条预览。
 *
 * 归档存在但不属于本租户 → 403 + 审计（不返回 404，避免掩盖跨租户尝试）。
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
        action: 'audit.archive_download_cross_tenant_denied',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_audit_archive',
        resourceId: id,
        result: 'denied',
        payload: { tenant_id: tenantId, target_tenant_id: owner, archive_id: id },
      });
      return apiError('不能下载其它租户的审计归档', 403, 403);
    }
    return apiError('归档不存在', 404, 404);
  }

  const url = new URL(request.url);
  const rawFormat = (url.searchParams.get('format') ?? '').trim().toLowerCase();
  if (!rawFormat) {
    const payloads = await readArchivePayloads(id);
    return apiSuccess({
      tenant_id: tenantId,
      archive: {
        id: archive.id,
        from_seq: Number(archive.from_seq),
        to_seq: Number(archive.to_seq),
        row_count: Number(archive.row_count),
        first_prev_hash: archive.first_prev_hash,
        first_hash: archive.first_hash,
        last_hash: archive.last_hash,
        created_at: new Date(archive.created_at).toISOString(),
      },
      preview: payloads.slice(0, 20).map((item) => ({
        seq: Number(item.seq),
        id: item.id,
        action: item.action,
        hash: item.hash,
      })),
      preview_total: Math.min(payloads.length, 20),
      total: payloads.length,
    });
  }
  if (rawFormat !== 'ndjson' && rawFormat !== 'csv') {
    return apiError('format 必须是 ndjson 或 csv');
  }

  const { content, rowCount } = await downloadArchive({
    tenantId,
    archive,
    format: rawFormat as AuditExportFormat,
  });
  await audit.append({
    category: 'decision',
    action: 'audit.archive_downloaded',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_audit_archive',
    resourceId: id,
    result: 'success',
    payload: {
      tenant_id: tenantId,
      archive_id: id,
      format: rawFormat,
      from_seq: Number(archive.from_seq),
      to_seq: Number(archive.to_seq),
      row_count: rowCount,
      last_hash: archive.last_hash,
    },
  });

  const filename = `kernel-audit-archive-${id}.${rawFormat}`;
  return new Response(content, {
    status: 200,
    headers: {
      'content-type':
        rawFormat === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'x-audit-archive-id': id,
      'x-audit-tenant': tenantId,
      'x-audit-from-seq': String(archive.from_seq),
      'x-audit-to-seq': String(archive.to_seq),
      'x-audit-row-count': String(rowCount),
      'x-audit-head-hash': archive.last_hash ?? '',
    },
  });
}
