import { queryDb } from '@/lib/db';
import { toIso } from '../util';
import { hashAuditRow, verifyTenantAuditChain } from './index';
import { renderArchivedRows, type AuditExportFormat } from './export';

/**
 * 审计归档区（kernel_audit_archives / kernel_audit_archive_events）。
 *
 * 归档包 = 区间清单（首尾 hash、首条 prev_hash）+ 明细副本。
 * 下载使用明细副本（证明副本可用），verify 接口把副本逐行与主账本比对，
 * 并校验区间内的全局哈希链，从而证明「归档后仍与链一致」。
 */

export interface AuditArchiveRow {
  id: string;
  tenant_id: string;
  from_seq: string | number;
  to_seq: string | number;
  row_count: number;
  first_prev_hash: string | null;
  first_hash: string | null;
  last_hash: string | null;
  created_at: Date | string;
}

const ARCHIVE_COLUMNS = `id, tenant_id, from_seq, to_seq, row_count, first_prev_hash,
  first_hash, last_hash, created_at`;

export async function listTenantArchives(
  tenantId: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<{ items: AuditArchiveRow[]; total: number }> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 20), 100));
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const [list, total] = await Promise.all([
    queryDb<AuditArchiveRow>(
      `SELECT ${ARCHIVE_COLUMNS} FROM kernel_audit_archives
       WHERE tenant_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [tenantId, limit, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total FROM kernel_audit_archives WHERE tenant_id = $1`,
      [tenantId],
    ),
  ]);
  return { items: list.rows, total: Number(total.rows[0]?.total ?? 0) };
}

export async function getTenantArchive(
  tenantId: string,
  id: string,
): Promise<AuditArchiveRow | null> {
  const { rows } = await queryDb<AuditArchiveRow>(
    `SELECT ${ARCHIVE_COLUMNS} FROM kernel_audit_archives
     WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [id, tenantId],
  );
  return rows[0] ?? null;
}

export async function auditArchiveOwner(id: string): Promise<string | null> {
  const { rows } = await queryDb<{ tenant_id: string }>(
    `SELECT tenant_id FROM kernel_audit_archives WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0]?.tenant_id ?? null;
}

export async function readArchivePayloads(
  archiveId: string,
): Promise<Array<Record<string, unknown> & { seq: string | number }>> {
  const { rows } = await queryDb<{ seq: string | number; payload: Record<string, unknown> }>(
    `SELECT seq, payload FROM kernel_audit_archive_events
     WHERE archive_id = $1 ORDER BY seq ASC`,
    [archiveId],
  );
  return rows.map((row) => ({ ...(row.payload ?? {}), seq: row.seq }));
}

export async function downloadArchive(input: {
  tenantId: string;
  archive: AuditArchiveRow;
  format: AuditExportFormat;
}): Promise<{ content: string; rowCount: number }> {
  const payloads = await readArchivePayloads(input.archive.id);
  const content = renderArchivedRows({
    tenantId: input.tenantId,
    archiveId: input.archive.id,
    fromSeq: Number(input.archive.from_seq),
    toSeq: Number(input.archive.to_seq),
    firstPrevHash: input.archive.first_prev_hash,
    lastHeadHash: input.archive.last_hash,
    format: input.format,
    payloads,
  });
  return { content, rowCount: payloads.length };
}

export interface ArchiveVerifyResult {
  archive_id: string;
  tenant_id: string;
  consistent: boolean;
  from_seq: number;
  to_seq: number;
  archived_rows: number;
  live_rows: number;
  boundary: {
    first_prev_hash_matches: boolean;
    first_hash_matches: boolean;
    last_hash_matches: boolean;
  };
  row_hash_mismatches: number[];
  missing_live_rows: number[];
  chain: { ok: boolean; broken_at: number | null; verified: number };
  verified_at: string;
}

/**
 * 校验归档副本与链一致：
 *   1) 逐行重算 hash（用同一 hashAuditRow），并与主账本同一 seq 的 hash 比对；
 *   2) 边界三条哈希与主账本完全一致；
 *   3) 区间内全局链连续（复用 verifyTenantAuditChain）。
 */
export async function verifyArchive(
  tenantId: string,
  archive: AuditArchiveRow,
): Promise<ArchiveVerifyResult> {
  const fromSeq = Number(archive.from_seq);
  const toSeq = Number(archive.to_seq);
  const payloads = await readArchivePayloads(archive.id);
  const live = await queryDb<{
    id: string;
    seq: string | number;
    tenant_id: string;
    scenario_key: string;
    category: string;
    action: string;
    actor_id: string | null;
    actor_role: string | null;
    resource_type: string | null;
    resource_id: string | null;
    instance_id: string | null;
    run_id: string | null;
    result: string;
    payload: Record<string, unknown> | null;
    prev_hash: string | null;
    hash: string;
    created_at: Date | string;
  }>(
    `SELECT id, seq, tenant_id, scenario_key, category, action, actor_id, actor_role,
            resource_type, resource_id, instance_id, run_id, result, payload,
            prev_hash, hash, created_at
     FROM kernel_audit_events
     WHERE tenant_id = $1 AND seq >= $2 AND seq <= $3
     ORDER BY seq ASC`,
    [tenantId, fromSeq, toSeq],
  );
  const liveBySeq = new Map(live.rows.map((row) => [Number(row.seq), row]));

  const mismatches: number[] = [];
  const missing: number[] = [];
  for (const item of payloads) {
    const seq = Number(item.seq);
    const liveRow = liveBySeq.get(seq);
    if (!liveRow) {
      missing.push(seq);
      continue;
    }
    const recomputed = hashAuditRow({
      id: String(item.id ?? ''),
      scenario_key: String(item.scenario_key ?? ''),
      category: String(item.category ?? ''),
      action: String(item.action ?? ''),
      actor_id: (item.actor_id as string | null) ?? null,
      actor_role: (item.actor_role as string | null) ?? null,
      resource_type: (item.resource_type as string | null) ?? null,
      resource_id: (item.resource_id as string | null) ?? null,
      instance_id: (item.instance_id as string | null) ?? null,
      run_id: (item.run_id as string | null) ?? null,
      result: String(item.result ?? 'success'),
      payload: (item.payload as Record<string, unknown> | null) ?? null,
      prev_hash: (item.prev_hash as string | null) ?? null,
      created_at: toIso(item.created_at),
    });
    if (
      recomputed !== String(item.hash ?? '') ||
      liveRow.hash !== String(item.hash ?? '') ||
      liveRow.prev_hash !== ((item.prev_hash as string | null) ?? null)
    ) {
      mismatches.push(seq);
    }
  }

  const firstLive = live.rows[0] ?? null;
  const lastLive = live.rows[live.rows.length - 1] ?? null;
  const boundary = {
    first_prev_hash_matches:
      firstLive !== null && firstLive.prev_hash === archive.first_prev_hash,
    first_hash_matches: firstLive !== null && firstLive.hash === archive.first_hash,
    last_hash_matches: lastLive !== null && lastLive.hash === archive.last_hash,
  };
  const chain = await verifyTenantAuditChain({ tenantId, fromSeq, toSeq, pageSize: null });

  const consistent =
    payloads.length === Number(archive.row_count) &&
    live.rows.length === Number(archive.row_count) &&
    mismatches.length === 0 &&
    missing.length === 0 &&
    boundary.first_prev_hash_matches &&
    boundary.first_hash_matches &&
    boundary.last_hash_matches &&
    chain.ok;

  return {
    archive_id: archive.id,
    tenant_id: tenantId,
    consistent,
    from_seq: fromSeq,
    to_seq: toSeq,
    archived_rows: payloads.length,
    live_rows: live.rows.length,
    boundary,
    row_hash_mismatches: mismatches,
    missing_live_rows: missing,
    chain: {
      ok: chain.ok,
      broken_at: chain.brokenAt,
      verified: chain.checkedAll,
    },
    verified_at: new Date().toISOString(),
  };
}
