import { queryDb } from '@/lib/db';
import { KernelError } from '../errors';
import { newId, sha256, toIso } from '../util';

/**
 * 合规级审计导出。
 *
 * 导出物只包含「登录租户」在区间内的行；审计链本身是全局单链，
 * 因此文件头如实标注 chain_scope=global，并给出：
 *   - 区间（from_seq / to_seq）
 *   - 首条 prev_hash（链上锚点）
 *   - 末条 hash（本租户链尾，外部留档）
 *   - 逐行 hash + 规范输入说明（外部审计方可自行重算）
 *
 * 导出动作本身写 kernel_audit_exports（谁、区间、行数、内容 sha256），
 * 之后可通过 /api/v1/kernel/audit/exports/{id}/verify 复核。
 */

export type AuditExportFormat = 'ndjson' | 'csv';

export const AUDIT_EXPORT_MAX_ROWS = 50_000;

export const AUDIT_HASH_INPUT =
  'sha256(stable_stringify({id,scenario_key,category,action,actor_id,actor_role,resource_type,resource_id,instance_id,run_id,result,payload,prev_hash,created_at}))';

export interface AuditLedgerRow {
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
}

export interface AuditExportArtifact {
  format: AuditExportFormat;
  tenantId: string;
  fromSeq: number;
  toSeq: number;
  rowCount: number;
  firstPrevHash: string | null;
  lastHeadHash: string | null;
  contentSha256: string;
  generatedAt: string;
  content: string;
}

const SELECT_COLUMNS = `id, seq, tenant_id, scenario_key, category, action, actor_id, actor_role,
  resource_type, resource_id, instance_id, run_id, result, payload, prev_hash, hash, created_at`;

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function headerObject(input: {
  tenantId: string;
  fromSeq: number;
  toSeq: number;
  rowCount: number;
  firstPrevHash: string | null;
  lastHeadHash: string | null;
  generatedAt: string;
}): Record<string, unknown> {
  return {
    type: 'header',
    format: 'kernel-audit-export',
    version: 1,
    tenant_id: input.tenantId,
    from_seq: input.fromSeq,
    to_seq: input.toSeq,
    row_count: input.rowCount,
    first_prev_hash: input.firstPrevHash,
    last_head_hash: input.lastHeadHash,
    hash_alg: 'sha256',
    hash_input: AUDIT_HASH_INPUT,
    chain_scope: 'global',
    boundary_note:
      'prev_hash 指向全局链上一条（可能属于其它租户）；本文件只含登录租户的行，逐行 hash 可独立重算，首条 prev_hash 与末条 hash 为区间锚点。',
    generated_at: input.generatedAt,
  };
}

function render(
  format: AuditExportFormat,
  header: Record<string, unknown>,
  rows: AuditLedgerRow[],
): string {
  if (format === 'ndjson') {
    const lines = [JSON.stringify(header)];
    for (const row of rows) {
      lines.push(
        JSON.stringify({
          type: 'event',
          seq: Number(row.seq),
          id: row.id,
          tenant_id: row.tenant_id,
          scenario_key: row.scenario_key,
          category: row.category,
          action: row.action,
          actor_id: row.actor_id,
          actor_role: row.actor_role,
          resource_type: row.resource_type,
          resource_id: row.resource_id,
          instance_id: row.instance_id,
          run_id: row.run_id,
          result: row.result,
          payload: row.payload ?? null,
          prev_hash: row.prev_hash,
          hash: row.hash,
          created_at: toIso(row.created_at),
        }),
      );
    }
    return `${lines.join('\n')}\n`;
  }

  const comment = [
    '# kernel-audit-export v1',
    `# tenant_id=${header.tenant_id}`,
    `# from_seq=${header.from_seq}`,
    `# to_seq=${header.to_seq}`,
    `# row_count=${header.row_count}`,
    `# first_prev_hash=${header.first_prev_hash ?? ''}`,
    `# last_head_hash=${header.last_head_hash ?? ''}`,
    `# hash_alg=sha256`,
    `# hash_input=${AUDIT_HASH_INPUT}`,
    '# chain_scope=global',
    '# boundary_note=prev_hash 指向全局链上一条；逐行 hash 可独立重算。',
  ];
  const columns = [
    'seq',
    'id',
    'tenant_id',
    'scenario_key',
    'category',
    'action',
    'actor_id',
    'actor_role',
    'resource_type',
    'resource_id',
    'instance_id',
    'run_id',
    'result',
    'payload_json',
    'prev_hash',
    'hash',
    'created_at',
  ];
  const lines = [...comment, columns.join(',')];
  for (const row of rows) {
    lines.push(
      [
        Number(row.seq),
        row.id,
        row.tenant_id,
        row.scenario_key,
        row.category,
        row.action,
        row.actor_id,
        row.actor_role,
        row.resource_type,
        row.resource_id,
        row.instance_id,
        row.run_id,
        row.result,
        JSON.stringify(row.payload ?? null),
        row.prev_hash,
        row.hash,
        toIso(row.created_at),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

export async function buildAuditExport(input: {
  tenantId: string;
  fromSeq: number;
  toSeq?: number | null;
  format: AuditExportFormat;
  maxRows?: number;
  /** 复核时传入导出记录里的生成时间，保证内容可逐字节重算 */
  generatedAt?: string;
}): Promise<AuditExportArtifact> {
  const fromSeq = Math.trunc(input.fromSeq);
  if (!Number.isFinite(fromSeq) || fromSeq < 0) {
    throw new KernelError('AUDIT_EXPORT_RANGE_INVALID', 'from_seq 必须是非负整数');
  }
  const requestedTo =
    input.toSeq === undefined || input.toSeq === null ? null : Math.trunc(input.toSeq);
  if (requestedTo !== null && requestedTo < fromSeq) {
    throw new KernelError('AUDIT_EXPORT_RANGE_INVALID', 'to_seq 不能小于 from_seq');
  }
  const maxRows = Math.max(1, Math.trunc(input.maxRows ?? AUDIT_EXPORT_MAX_ROWS));

  const { rows } = await queryDb<AuditLedgerRow>(
    `SELECT ${SELECT_COLUMNS}
     FROM kernel_audit_events
     WHERE tenant_id = $1 AND seq >= $2 AND ($3::bigint IS NULL OR seq <= $3::bigint)
     ORDER BY seq ASC
     LIMIT $4`,
    [input.tenantId, fromSeq, requestedTo, maxRows + 1],
  );
  if (rows.length > maxRows) {
    throw new KernelError(
      'AUDIT_EXPORT_TOO_LARGE',
      `单次导出行数超过上限（${maxRows}），请缩小 from_seq/to_seq 区间`,
      { details: { maxRows, fromSeq, toSeq: requestedTo } },
    );
  }

  const first = rows[0] ?? null;
  const last = rows[rows.length - 1] ?? null;
  const toSeq = requestedTo ?? (last ? Number(last.seq) : fromSeq);
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const header = headerObject({
    tenantId: input.tenantId,
    fromSeq,
    toSeq,
    rowCount: rows.length,
    firstPrevHash: first?.prev_hash ?? null,
    lastHeadHash: last?.hash ?? null,
    generatedAt,
  });
  const content = render(input.format, header, rows);

  return {
    format: input.format,
    tenantId: input.tenantId,
    fromSeq,
    toSeq,
    rowCount: rows.length,
    firstPrevHash: first?.prev_hash ?? null,
    lastHeadHash: last?.hash ?? null,
    contentSha256: sha256(content),
    generatedAt,
    content,
  };
}

/** 导出 + 留痕：返回导出记录 id，供复核接口使用 */
export async function exportAuditRange(input: {
  tenantId: string;
  fromSeq: number;
  toSeq?: number | null;
  format: AuditExportFormat;
  requestedBy: string;
  maxRows?: number;
}): Promise<AuditExportArtifact & { exportId: string; createdAt: string }> {
  const artifact = await buildAuditExport(input);
  const exportId = newId('kax');
  const { rows } = await queryDb<{ created_at: Date | string }>(
    `INSERT INTO kernel_audit_exports
       (id, tenant_id, format, from_seq, to_seq, row_count, first_prev_hash, last_head_hash,
        content_sha256, generated_at, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING created_at`,
    [
      exportId,
      input.tenantId,
      artifact.format,
      artifact.fromSeq,
      artifact.toSeq,
      artifact.rowCount,
      artifact.firstPrevHash,
      artifact.lastHeadHash,
      artifact.contentSha256,
      artifact.generatedAt,
      input.requestedBy,
    ],
  );
  return {
    ...artifact,
    exportId,
    createdAt: toIso(rows[0]?.created_at ?? new Date()),
  };
}

export interface AuditExportRow {
  id: string;
  tenant_id: string;
  format: AuditExportFormat;
  from_seq: string | number;
  to_seq: string | number;
  row_count: number;
  first_prev_hash: string | null;
  last_head_hash: string | null;
  content_sha256: string;
  generated_at: Date | string;
  requested_by: string;
  created_at: Date | string;
}

export async function listAuditExports(
  tenantId: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<{ items: AuditExportRow[]; total: number }> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 20), 100));
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const [list, total] = await Promise.all([
    queryDb<AuditExportRow>(
      `SELECT id, tenant_id, format, from_seq, to_seq, row_count, first_prev_hash,
              last_head_hash, content_sha256, generated_at, requested_by, created_at
       FROM kernel_audit_exports
       WHERE tenant_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [tenantId, limit, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total FROM kernel_audit_exports WHERE tenant_id = $1`,
      [tenantId],
    ),
  ]);
  return { items: list.rows, total: Number(total.rows[0]?.total ?? 0) };
}

export async function getAuditExport(tenantId: string, id: string): Promise<AuditExportRow | null> {
  const { rows } = await queryDb<AuditExportRow>(
    `SELECT id, tenant_id, format, from_seq, to_seq, row_count, first_prev_hash,
            last_head_hash, content_sha256, generated_at, requested_by, created_at
     FROM kernel_audit_exports
     WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [id, tenantId],
  );
  return rows[0] ?? null;
}

/** 记录是否存在但属于其它租户（用于 403 而不是 404，满足「越租户一律 403」） */
export async function auditExportOwner(id: string): Promise<string | null> {
  const { rows } = await queryDb<{ tenant_id: string }>(
    `SELECT tenant_id FROM kernel_audit_exports WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0]?.tenant_id ?? null;
}

/** 用同一套生成逻辑重算导出物，比对内容 sha256 */
export async function verifyAuditExport(
  tenantId: string,
  record: AuditExportRow,
): Promise<{ consistent: boolean; recomputedSha256: string; storedSha256: string; rowCount: number }> {
  const regenerated = await buildAuditExport({
    tenantId,
    fromSeq: Number(record.from_seq),
    toSeq: Number(record.to_seq),
    format: record.format,
    generatedAt: toIso(record.generated_at),
  });
  const storedSha256 = record.content_sha256;
  const recomputedSha256 = sha256(regenerated.content);
  return {
    consistent:
      recomputedSha256 === storedSha256 && regenerated.rowCount === Number(record.row_count),
    recomputedSha256,
    storedSha256,
    rowCount: regenerated.rowCount,
  };
}

/** 归档明细副本的下载渲染（来源是 kernel_audit_archive_events，而不是主账本） */
export function renderArchivedRows(input: {
  tenantId: string;
  archiveId: string;
  fromSeq: number;
  toSeq: number;
  firstPrevHash: string | null;
  lastHeadHash: string | null;
  format: AuditExportFormat;
  payloads: Array<Record<string, unknown> & { seq: string | number }>;
}): string {
  const rows: AuditLedgerRow[] = input.payloads
    .map((item) => ({
      id: String(item.id ?? ''),
      seq: item.seq,
      tenant_id: String(item.tenant_id ?? input.tenantId),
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
      hash: String(item.hash ?? ''),
      created_at: String(item.created_at ?? ''),
    }))
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  const header = {
    ...headerObject({
      tenantId: input.tenantId,
      fromSeq: input.fromSeq,
      toSeq: input.toSeq,
      rowCount: rows.length,
      firstPrevHash: input.firstPrevHash,
      lastHeadHash: input.lastHeadHash,
      generatedAt: new Date().toISOString(),
    }),
    archive_id: input.archiveId,
    source: 'kernel_audit_archive_events',
  };
  return render(input.format, header, rows);
}
