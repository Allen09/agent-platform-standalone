import crypto from 'node:crypto';
import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { filterOutput } from '../security';
import { newId, sha256 } from '../util';
import { pseudonymize } from './pure';
import {
  QUALITY_EXPORT_JOB_STATUSES,
  QUALITY_EXPORT_PURPOSES,
  QUALITY_EXPORT_SCHEMA,
  QUALITY_EXPORT_SCHEMA_VERSION,
  REDACTION_POLICY_VERSION,
  type QualityExportArtifact,
  type QualityExportJobRecord,
  type QualityExportJobStatus,
  type QualityExportPurpose,
  type QualityExportRecord,
  type QualityExportShardRecord,
} from './types';

/** 小数据量仍走同步路径；超过该行数改走分片 job（不再有单次硬上限） */
const SYNC_EXPORT_MAX_ROWS = 2000;
const DEFAULT_CHUNK_SIZE = 500;
const JOB_LEASE_SECONDS = 30;
const MAX_TEXT_CHARS = 8000;

type Row = Record<string, unknown>;
type ExportSource = 'badcase' | 'feedback' | 'eval';

interface ExportCursor {
  source: ExportSource;
  created_at?: string;
  id?: string;
  version?: number;
  case_key?: string;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function chunkSize(): number {
  const raw = Number(process.env.QUALITY_EXPORT_CHUNK_SIZE ?? '');
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_CHUNK_SIZE;
  return Math.max(50, Math.min(2000, Math.trunc(raw)));
}

export interface QualityExportSelector {
  from?: string | null;
  to?: string | null;
  sources?: ExportSource[] | null;
  status?: string[] | null;
  target?: { type?: string | null; key?: string | null } | null;
  setKey?: string | null;
  setVersion?: number | null;
}

interface RedactedText {
  text: string;
  applied: string[];
  unresolved: number;
}

function redact(tenantId: string, value: unknown): RedactedText {
  if (value === null || value === undefined) {
    return { text: '', applied: [], unresolved: 0 };
  }
  const raw = String(value);
  const result = filterOutput(raw, {
    tenantId,
    blockOnHigh: true,
    maxChars: MAX_TEXT_CHARS,
  });
  const applied = Array.from(new Set(result.findings.map((item) => item.rule))).sort();
  return {
    text: result.blocked ? '[REDACTED]' : result.text,
    applied,
    unresolved: result.blocked ? result.findings.filter((item) => item.severity === 'high').length : 0,
  };
}

export interface BuildQualityExportInput {
  tenantId: string;
  selector: QualityExportSelector;
  purpose: QualityExportPurpose;
  requestedBy: string;
  generatedAt?: string;
  salt?: string;
  /** strict: 存在未脱敏高危内容时整次导出失败（默认 strict） */
  strict?: boolean;
  /** 创建分片 job 后是否自动在后台推进（测试可关） */
  autoRun?: boolean;
}

export interface BuildQualityExportResult {
  artifact: QualityExportArtifact;
  /** 实际写入记录行数（含 header 之外的所有行） */
  rowCount: number;
}

export type ExportQualityResult =
  | { mode: 'sync'; artifact: QualityExportArtifact; record: QualityExportRecord }
  | { mode: 'async'; job: QualityExportJobRecord };

function sourcesOf(selector: QualityExportSelector): ExportSource[] {
  return selector.sources && selector.sources.length > 0 ? selector.sources : ['badcase'];
}

function nextSource(sources: ExportSource[], current: ExportSource): ExportSource | null {
  const index = sources.indexOf(current);
  return index >= 0 && index + 1 < sources.length ? sources[index + 1] : null;
}

async function selectBadcases(
  tenantId: string,
  selector: QualityExportSelector,
  opts: { after?: ExportCursor | null; limit?: number } = {},
): Promise<Row[]> {
  const { rows } = await queryDb<Row>(
    `SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
       FROM kernel_badcases
      WHERE tenant_id = $1
        AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
        AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
        AND ($4::text[] IS NULL OR status = ANY($4))
        AND ($5::text IS NULL OR target_type = $5)
        AND ($6::text IS NULL OR target_key = $6)
        AND ($7::timestamptz IS NULL OR (created_at, id) > ($7::timestamptz, $8::text))
      ORDER BY created_at ASC, id ASC
      LIMIT $9`,
    [
      tenantId,
      selector.from ?? null,
      selector.to ?? null,
      selector.status && selector.status.length > 0 ? selector.status : null,
      selector.target?.type ?? null,
      selector.target?.key ?? null,
      opts.after?.created_at ?? null,
      opts.after?.id ?? null,
      opts.limit ?? SYNC_EXPORT_MAX_ROWS + 1,
    ],
  );
  return rows;
}

async function selectFeedback(
  tenantId: string,
  selector: QualityExportSelector,
  opts: { after?: ExportCursor | null; limit?: number } = {},
): Promise<Row[]> {
  const { rows } = await queryDb<Row>(
    `SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
       FROM kernel_feedback
      WHERE tenant_id = $1
        AND withdrawn_at IS NULL
        AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
        AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
        AND ($4::text[] IS NULL OR status = ANY($4))
        AND ($5::text IS NULL OR target_type = $5)
        AND ($6::text IS NULL OR target_id = $6)
        AND ($7::timestamptz IS NULL OR (created_at, id) > ($7::timestamptz, $8::text))
      ORDER BY created_at ASC, id ASC
      LIMIT $9`,
    [
      tenantId,
      selector.from ?? null,
      selector.to ?? null,
      selector.status && selector.status.length > 0 ? selector.status : null,
      selector.target?.type ?? null,
      selector.target?.key ?? null,
      opts.after?.created_at ?? null,
      opts.after?.id ?? null,
      opts.limit ?? SYNC_EXPORT_MAX_ROWS + 1,
    ],
  );
  return rows;
}

async function selectEvalCases(
  tenantId: string,
  selector: QualityExportSelector,
  opts: { after?: ExportCursor | null; limit?: number } = {},
): Promise<Row[]> {
  if (!selector.setKey) return [];
  const { rows } = await queryDb<Row>(
    `SELECT c.* FROM kernel_eval_cases c
       JOIN kernel_eval_sets s ON s.id = c.set_id
      WHERE c.tenant_id = $1 AND s.set_key = $2
        AND ($3::int IS NULL OR c.version = $3)
        AND ($4::int IS NULL OR (c.version, c.case_key, c.id) > ($4::int, $5::text, $6::text))
      ORDER BY c.version ASC, c.case_key ASC, c.id ASC
      LIMIT $7`,
    [
      tenantId,
      selector.setKey,
      selector.setVersion ?? null,
      opts.after?.version ?? null,
      opts.after?.case_key ?? null,
      opts.after?.id ?? null,
      opts.limit ?? SYNC_EXPORT_MAX_ROWS + 1,
    ],
  );
  return rows;
}

async function countSource(tenantId: string, selector: QualityExportSelector, source: ExportSource): Promise<number> {
  if (source === 'eval' && !selector.setKey) return 0;
  const queries: Record<ExportSource, { text: string; params: unknown[] }> = {
    badcase: {
      text: `SELECT COUNT(*)::int AS n FROM kernel_badcases
        WHERE tenant_id = $1
          AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
          AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
          AND ($4::text[] IS NULL OR status = ANY($4))
          AND ($5::text IS NULL OR target_type = $5)
          AND ($6::text IS NULL OR target_key = $6)`,
      params: [
        tenantId,
        selector.from ?? null,
        selector.to ?? null,
        selector.status && selector.status.length > 0 ? selector.status : null,
        selector.target?.type ?? null,
        selector.target?.key ?? null,
      ],
    },
    feedback: {
      text: `SELECT COUNT(*)::int AS n FROM kernel_feedback
        WHERE tenant_id = $1
          AND withdrawn_at IS NULL
          AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
          AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
          AND ($4::text[] IS NULL OR status = ANY($4))
          AND ($5::text IS NULL OR target_type = $5)
          AND ($6::text IS NULL OR target_id = $6)`,
      params: [
        tenantId,
        selector.from ?? null,
        selector.to ?? null,
        selector.status && selector.status.length > 0 ? selector.status : null,
        selector.target?.type ?? null,
        selector.target?.key ?? null,
      ],
    },
    eval: {
      text: `SELECT COUNT(*)::int AS n FROM kernel_eval_cases c
        JOIN kernel_eval_sets s ON s.id = c.set_id
        WHERE c.tenant_id = $1 AND s.set_key = $2
          AND ($3::int IS NULL OR c.version = $3)`,
      params: [tenantId, selector.setKey, selector.setVersion ?? null],
    },
  };
  const { rows } = await queryDb<{ n: number }>(queries[source].text, queries[source].params);
  return Number(rows[0]?.n ?? 0);
}

function targetOf(row: Row, keyField: 'target_key' | 'target_id') {
  return {
    type: String(row.target_type),
    key: String(row[keyField]),
    version: nullableString(row.target_version),
    scenario_key: nullableString(row.scenario_key),
    dataset_key: null,
  };
}

function badcaseRecord(tenantId: string, row: Row, salt: string): { record: Record<string, unknown>; redaction: RedactedText } {
  const summary = redact(tenantId, row.summary);
  return {
    redaction: summary,
    record: {
      type: 'badcase',
      id: String(row.id),
      source: String(row.source),
      source_ref: nullableString(row.source_ref),
      target: targetOf(row, 'target_key'),
      severity: String(row.severity),
      root_cause: nullableString(row.root_cause),
      status: String(row.status),
      labels: Array.isArray(row.tags) ? row.tags : [],
      summary: summary.text,
      input: { redacted_text: '', hash: null },
      expected: { redacted_text: '', hash: null },
      actual: { redacted_text: '', hash: null },
      refs: {
        citations: [],
        memory_ids: [],
        instance_id: null,
        run_id: null,
        trace_id: null,
        eval_run_id: null,
        eval_case_key: nullableString(row.linked_eval_case_id),
      },
      identifiers: {
        user_pseudonym: pseudonymize(tenantId, nullableString(row.created_by), salt),
        session_pseudonym: null,
      },
      sensitivity: 'internal',
      redaction: { applied: summary.applied.map((rule) => ({ field: 'summary', rule })) },
      created_at: iso(row.created_at),
    },
  };
}

function feedbackRecord(tenantId: string, row: Row, salt: string): { record: Record<string, unknown>; redaction: RedactedText } {
  const comment = redact(tenantId, row.comment);
  const citationRef = nullableString(row.citation_ref);
  return {
    redaction: comment,
    record: {
      type: 'feedback',
      id: String(row.id),
      source: 'feedback',
      source_ref: nullableString(row.id),
      target: targetOf(row, 'target_id'),
      severity: String(row.kind === 'rating' && row.rating === 'down' ? 'high' : 'normal'),
      root_cause: null,
      status: String(row.status),
      labels: [String(row.kind)],
      summary: comment.text,
      input: { redacted_text: '', hash: nullableString(row.input_hash) },
      expected: { redacted_text: '', hash: null },
      actual: { redacted_text: '', hash: nullableString(row.output_hash) },
      refs: {
        citations: citationRef ? [{ ref: citationRef, kind: 'knowledge' }] : [],
        memory_ids: [],
        instance_id: nullableString(row.instance_id),
        run_id: nullableString(row.run_id),
        trace_id: null,
        eval_run_id: null,
        eval_case_key: null,
      },
      identifiers: {
        user_pseudonym: pseudonymize(tenantId, nullableString(row.user_id), salt),
        session_pseudonym: pseudonymize(tenantId, nullableString(row.session_id), salt),
      },
      sensitivity: String(row.sensitivity ?? 'internal'),
      redaction: { applied: comment.applied.map((rule) => ({ field: 'summary', rule })) },
      created_at: iso(row.created_at),
    },
  };
}

function evalCaseRecord(tenantId: string, row: Row, salt: string): { record: Record<string, unknown>; redaction: RedactedText } {
  const rawInput = (row.input ?? {}) as Record<string, unknown>;
  const inputText = redact(tenantId, JSON.stringify(rawInput));
  return {
    redaction: inputText,
    record: {
      type: 'eval_case',
      id: String(row.id),
      source: String(row.source ?? 'manual'),
      source_ref: nullableString(row.source_ref),
      target: {
        type: 'eval_set',
        key: String(row.case_key),
        version: String(row.version),
        scenario_key: null,
        dataset_key: null,
      },
      severity: String(row.severity),
      root_cause: null,
      status: 'frozen',
      labels: Array.isArray(row.tags) ? row.tags : [],
      summary: '',
      input: { redacted_text: inputText.text, hash: nullableString(row.content_hash) },
      expected: { redacted_text: '', hash: null },
      actual: { redacted_text: '', hash: null },
      refs: {
        citations: [],
        memory_ids: [],
        instance_id: null,
        run_id: null,
        trace_id: null,
        eval_run_id: null,
        eval_case_key: String(row.case_key),
      },
      identifiers: {
        user_pseudonym: pseudonymize(tenantId, nullableString(row.created_by), salt),
        session_pseudonym: null,
      },
      sensitivity: String(row.sensitivity ?? 'internal'),
      redaction: { applied: inputText.applied.map((rule) => ({ field: 'input.redacted_text', rule })) },
      created_at: iso(row.created_at),
    },
  };
}

function recordFor(source: ExportSource, tenantId: string, row: Row, salt: string) {
  if (source === 'feedback') return feedbackRecord(tenantId, row, salt);
  if (source === 'eval') return evalCaseRecord(tenantId, row, salt);
  return badcaseRecord(tenantId, row, salt);
}

export interface QualityExportHeaderInput {
  tenantId: string;
  exportId: string;
  generatedAt: string;
  selector: QualityExportSelector;
  purpose: string;
  rowCount: number;
  contentSha256: string;
  redactionUnresolved: number;
  redactionRules: string[];
}

/** 版本化 JSONL header：同步导出与分片 job 共用同一契约 */
export function buildQualityExportHeader(input: QualityExportHeaderInput): Record<string, unknown> {
  return {
    type: 'header',
    schema: QUALITY_EXPORT_SCHEMA,
    version: QUALITY_EXPORT_SCHEMA_VERSION,
    export_id: input.exportId,
    tenant_id: input.tenantId,
    generated_at: input.generatedAt,
    selector: input.selector,
    purpose: input.purpose,
    row_count: input.rowCount,
    hash_alg: 'sha256',
    content_sha256: input.contentSha256,
    redaction: {
      policy_version: REDACTION_POLICY_VERSION,
      rules: input.redactionRules,
      mode: 'strict',
      unresolved: input.redactionUnresolved,
    },
    pii_policy: 'minimize',
    boundary_note: '仅含脱敏文本与哈希；原文与引用正文不导出。',
  };
}

/** 单个分片正文：每行一个 JSON 记录，最后一行也带换行 */
export function buildShardContent(records: Array<Record<string, unknown>>): string {
  if (records.length === 0) return '';
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

/** 分片按顺序拼接后的 body sha256；用于完工复核与测试 */
export function hashShardContents(contents: Iterable<string>): string {
  const hash = crypto.createHash('sha256');
  for (const content of contents) hash.update(content);
  return hash.digest('hex');
}

export function verifyShardContents(
  contents: Iterable<string>,
  expectedSha256: string,
): { consistent: boolean; actualSha256: string } {
  const actualSha256 = hashShardContents(contents);
  return { consistent: actualSha256 === expectedSha256, actualSha256 };
}

function buildContent(input: {
  tenantId: string;
  exportId: string;
  generatedAt: string;
  selector: QualityExportSelector;
  purpose: string;
  rows: Array<{ record: Record<string, unknown>; redaction: RedactedText }>;
}): { content: string; contentSha256: string; unresolved: number; applied: string[] } {
  const unresolved = input.rows.reduce((sum, item) => sum + item.redaction.unresolved, 0);
  const applied = Array.from(new Set(input.rows.flatMap((item) => item.redaction.applied))).sort();
  const recordLines = input.rows.map((item) => JSON.stringify(item.record));
  const body = recordLines.length > 0 ? `${recordLines.join('\n')}\n` : '';
  const header = buildQualityExportHeader({
    tenantId: input.tenantId,
    exportId: input.exportId,
    generatedAt: input.generatedAt,
    selector: input.selector,
    purpose: input.purpose,
    rowCount: input.rows.length,
    contentSha256: sha256(body),
    redactionUnresolved: unresolved,
    redactionRules: applied,
  });
  return {
    content: `${JSON.stringify(header)}\n${body}`,
    contentSha256: sha256(body),
    unresolved,
    applied,
  };
}

/** 构造导出内容（纯读 + 脱敏，不写留痕） */
export async function buildQualityExport(input: BuildQualityExportInput): Promise<BuildQualityExportResult> {
  if (!(QUALITY_EXPORT_PURPOSES as readonly string[]).includes(input.purpose)) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', `purpose 不合法：${String(input.purpose)}`);
  }
  const sources = sourcesOf(input.selector);
  const salt = input.salt ?? process.env.QUALITY_EXPORT_SALT ?? 'kernel-quality-export';
  const rows: Array<{ record: Record<string, unknown>; redaction: RedactedText }> = [];

  for (const source of sources) {
    const found =
      source === 'badcase'
        ? await selectBadcases(input.tenantId, input.selector)
        : source === 'feedback'
          ? await selectFeedback(input.tenantId, input.selector)
          : await selectEvalCases(input.tenantId, input.selector);
    if (rows.length + found.length > SYNC_EXPORT_MAX_ROWS) {
      throw new KernelError(
        'QUALITY_EXPORT_TOO_LARGE',
        `单次同步导出超过上限（${SYNC_EXPORT_MAX_ROWS} 行），请使用分片 job`,
      );
    }
    found.forEach((row) => rows.push(recordFor(source, input.tenantId, row, salt)));
  }

  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const exportId = newId('kqx');
  const built = buildContent({
    tenantId: input.tenantId,
    exportId,
    generatedAt,
    selector: input.selector,
    purpose: input.purpose,
    rows,
  });

  if (built.unresolved > 0 && (input.strict ?? true)) {
    throw new KernelError(
      'QUALITY_EXPORT_REDACTION_BLOCKED',
      '存在未脱敏的高危内容，严格模式下拒绝导出',
      { details: { unresolved: built.unresolved, rules: built.applied } },
    );
  }

  return {
    rowCount: rows.length,
    artifact: {
      format: 'jsonl',
      schemaVersion: QUALITY_EXPORT_SCHEMA_VERSION,
      tenantId: input.tenantId,
      exportId,
      generatedAt,
      rowCount: rows.length,
      contentSha256: built.contentSha256,
      redactionPolicyVersion: REDACTION_POLICY_VERSION,
      redactionUnresolved: built.unresolved,
      content: built.content,
    },
  };
}

function mapExport(row: Row): QualityExportRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    schema_version: Number(row.schema_version),
    selector: (row.selector ?? {}) as Record<string, unknown>,
    row_count: Number(row.row_count),
    content_sha256: String(row.content_sha256),
    redaction_policy_version: String(row.redaction_policy_version),
    purpose: String(row.purpose),
    requested_by: String(row.requested_by),
    generated_at: iso(row.generated_at),
    created_at: iso(row.created_at),
  };
}

function mapJob(row: Row): QualityExportJobRecord {
  const status = String(row.status) as QualityExportJobStatus;
  const total = Number(row.total_rows ?? 0);
  const processed = Number(row.processed_rows ?? 0);
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    schema_version: Number(row.schema_version),
    selector: (row.selector ?? {}) as Record<string, unknown>,
    purpose: String(row.purpose),
    requested_by: String(row.requested_by),
    generated_at: iso(row.generated_at),
    status: (QUALITY_EXPORT_JOB_STATUSES as readonly string[]).includes(status) ? status : 'failed',
    total_rows: total,
    processed_rows: processed,
    shard_count: Number(row.shard_count ?? 0),
    chunk_size: Number(row.chunk_size ?? DEFAULT_CHUNK_SIZE),
    content_sha256: nullableString(row.content_sha256),
    redaction_unresolved: Number(row.redaction_unresolved ?? 0),
    redaction_rules: Array.isArray(row.redaction_rules) ? row.redaction_rules.map(String) : [],
    strict: row.strict !== false,
    error: nullableString(row.error),
    attempts: Number(row.attempts ?? 0),
    progress: total > 0 ? Math.min(1, Math.round((processed / total) * 10000) / 10000) : status === 'completed' ? 1 : 0,
    started_at: row.started_at ? iso(row.started_at) : null,
    finished_at: row.finished_at ? iso(row.finished_at) : null,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

function mapShard(row: Row): QualityExportShardRecord {
  return {
    id: String(row.id),
    job_id: String(row.job_id),
    shard_index: Number(row.shard_index),
    row_start: Number(row.row_start),
    row_count: Number(row.row_count),
    content_sha256: String(row.content_sha256),
    created_at: iso(row.created_at),
  };
}

async function getJobRow(id: string): Promise<Row | null> {
  const { rows } = await queryDb<Row>(`SELECT * FROM kernel_quality_export_jobs WHERE id = $1 LIMIT 1`, [id]);
  return rows[0] ?? null;
}

/** 按索引分页扫描分片正文，避免把大导出一次性读进内存 */
async function scanShards(
  jobId: string,
  onShard: (row: { shard_index: number; content: string; row_count: number }) => void,
): Promise<number> {
  let after = -1;
  let count = 0;
  for (;;) {
    const { rows } = await queryDb<{ shard_index: number; content: string; row_count: number }>(
      `SELECT shard_index, content, row_count FROM kernel_quality_export_shards
        WHERE job_id = $1 AND shard_index > $2 ORDER BY shard_index ASC LIMIT 20`,
      [jobId, after],
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      onShard({ ...row, shard_index: Number(row.shard_index), row_count: Number(row.row_count) });
      after = Number(row.shard_index);
      count += 1;
    }
  }
  return count;
}

export async function getQualityExportJob(tenantId: string, jobId: string): Promise<QualityExportJobRecord | null> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_quality_export_jobs WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [jobId, tenantId],
  );
  return rows[0] ? mapJob(rows[0]) : null;
}

export async function listQualityExportShards(
  tenantId: string,
  jobId: string,
): Promise<QualityExportShardRecord[]> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_quality_export_shards
      WHERE tenant_id = $1 AND job_id = $2 ORDER BY shard_index ASC`,
    [tenantId, jobId],
  );
  return rows.map(mapShard);
}

async function createExportJob(input: BuildQualityExportInput, generatedAt: string): Promise<QualityExportJobRecord> {
  const id = newId('kqx');
  const selector = { ...input.selector, to: input.selector.to ?? generatedAt };
  const { rows } = await queryDb<Row>(
    `INSERT INTO kernel_quality_export_jobs
       (id, tenant_id, schema_version, selector, purpose, requested_by, generated_at,
        status, chunk_size, strict)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,'queued',$8,$9)
     RETURNING *`,
    [
      id,
      input.tenantId,
      QUALITY_EXPORT_SCHEMA_VERSION,
      JSON.stringify(selector),
      input.purpose,
      input.requestedBy,
      generatedAt,
      chunkSize(),
      input.strict ?? true,
    ],
  );
  return mapJob(rows[0]);
}

async function markJobFailed(jobId: string, message: string): Promise<void> {
  await queryDb(
    `UPDATE kernel_quality_export_jobs
        SET status = 'failed', error = $2, finished_at = NOW(),
            lease_until = NULL, locked_by = NULL, updated_at = NOW()
      WHERE id = $1 AND status <> 'completed'`,
    [jobId, message.slice(0, 1000)],
  );
}

/** 取分片 job 的一页（keyset 游标，避免 offset 抖动/重复） */
async function selectPage(
  source: ExportSource,
  tenantId: string,
  selector: QualityExportSelector,
  after: ExportCursor | null,
  limit: number,
): Promise<Row[]> {
  if (source === 'badcase') return selectBadcases(tenantId, selector, { after, limit });
  if (source === 'feedback') return selectFeedback(tenantId, selector, { after, limit });
  return selectEvalCases(tenantId, selector, { after, limit });
}

function cursorOf(source: ExportSource, row: Row): ExportCursor {
  if (source === 'eval') {
    return {
      source,
      version: Number(row.version),
      case_key: String(row.case_key),
      id: String(row.id),
    };
  }
  return {
    source,
    // 用库内 6 位微秒文本做游标，避免 JS Date 毫秒截断导致同一时间戳下重复翻页
    created_at: typeof row.cursor_created_at === 'string' ? row.cursor_created_at : iso(row.created_at),
    id: String(row.id),
  };
}

/**
 * 推进分片 job；每轮至少提交一个分片并持久化游标。
 * maxChunks 控制单次推进量（调度器回收时只推进少量，避免阻塞 tick）。
 */
export async function processQualityExportJob(
  jobId: string,
  opts: { maxChunks?: number } = {},
): Promise<QualityExportJobRecord | null> {
  const worker = `quality-export:${process.pid}:${Date.now()}`;
  const { rows: claimedRows } = await queryDb<Row>(
    `UPDATE kernel_quality_export_jobs
        SET status = 'running',
            started_at = COALESCE(started_at, NOW()),
            lease_until = NOW() + ($3 || ' seconds')::interval,
            locked_by = $2,
            attempts = attempts + 1,
            updated_at = NOW()
      WHERE id = $1
        AND status IN ('queued','running')
        AND (lease_until IS NULL OR lease_until < NOW() OR locked_by = $2)
      RETURNING *`,
    [jobId, worker, String(JOB_LEASE_SECONDS)],
  );
  if (!claimedRows[0]) {
    const row = await getJobRow(jobId);
    return row ? mapJob(row) : null;
  }
  let job = mapJob(claimedRows[0]);

  try {
    if (job.total_rows === 0) {
      const sources = sourcesOf(job.selector as QualityExportSelector);
      const counts = await Promise.all(sources.map((source) => countSource(job.tenant_id, job.selector as QualityExportSelector, source)));
      const total = counts.reduce((sum, value) => sum + value, 0);
      const { rows } = await queryDb<Row>(
        `UPDATE kernel_quality_export_jobs SET total_rows = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [jobId, total],
      );
      if (rows[0]) job = mapJob(rows[0]);
    }

    const maxChunks = Math.max(1, Math.trunc(opts.maxChunks ?? Number.MAX_SAFE_INTEGER));
    const selector = job.selector as QualityExportSelector;
    const sources = sourcesOf(selector);
    const salt = process.env.QUALITY_EXPORT_SALT ?? 'kernel-quality-export';
    let processed = job.processed_rows;
    let shardCount = job.shard_count;
    let unresolved = job.redaction_unresolved;
    const applied = new Set(job.redaction_rules);
    let cursor = (claimedRows[0].cursor as ExportCursor | null) ?? null;
    let chunks = 0;

    while (chunks < maxChunks) {
      const { rows: statusRows } = await queryDb<{ status: string }>(
        `SELECT status FROM kernel_quality_export_jobs WHERE id = $1`,
        [jobId],
      );
      if (statusRows[0]?.status !== 'running') return getQualityExportJob(job.tenant_id, jobId);

      const source: ExportSource | null =
        cursor?.source && sources.includes(cursor.source) ? cursor.source : sources[0] ?? null;
      if (!source) break;

      const page = await selectPage(source, job.tenant_id, selector, cursor?.source === source ? cursor : null, job.chunk_size);
      if (page.length === 0) {
        const next = nextSource(sources, source);
        cursor = next ? { source: next } : cursor;
        if (!next) break;
        chunks += 1;
        const { rows } = await queryDb<Row>(
          `UPDATE kernel_quality_export_jobs
              SET cursor = $2::jsonb, lease_until = NOW() + ($3 || ' seconds')::interval, updated_at = NOW()
            WHERE id = $1 AND status = 'running'
            RETURNING *`,
          [jobId, JSON.stringify(cursor), String(JOB_LEASE_SECONDS)],
        );
        if (!rows[0]) return getQualityExportJob(job.tenant_id, jobId);
        continue;
      }

      const built = page.map((row) => recordFor(source as ExportSource, job.tenant_id, row, salt));
      const content = buildShardContent(built.map((item) => item.record));
      for (const item of built) {
        item.redaction.applied.forEach((rule) => applied.add(rule));
        unresolved += item.redaction.unresolved;
      }
      cursor = cursorOf(source, page[page.length - 1]);

      await queryDb(
        `INSERT INTO kernel_quality_export_shards
           (id, tenant_id, job_id, shard_index, row_start, row_count, content, content_sha256)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (job_id, shard_index) DO NOTHING`,
        [
          newId('kqxs'),
          job.tenant_id,
          jobId,
          shardCount,
          processed,
          page.length,
          content,
          sha256(content),
        ],
      );
      processed += page.length;
      shardCount += 1;
      const { rows } = await queryDb<Row>(
        `UPDATE kernel_quality_export_jobs
            SET processed_rows = $2,
                shard_count = $3,
                cursor = $4::jsonb,
                redaction_unresolved = $5,
                redaction_rules = $6::jsonb,
                lease_until = NOW() + ($7 || ' seconds')::interval,
                updated_at = NOW()
          WHERE id = $1 AND status = 'running'
          RETURNING *`,
        [
          jobId,
          processed,
          shardCount,
          JSON.stringify(cursor),
          unresolved,
          JSON.stringify(Array.from(applied).sort()),
          String(JOB_LEASE_SECONDS),
        ],
      );
      if (!rows[0]) return getQualityExportJob(job.tenant_id, jobId);
      chunks += 1;
    }

    if (chunks >= maxChunks) {
      // 有界推进（调度器/测试）交还租约，下一轮可立即续跑
      await queryDb(
        `UPDATE kernel_quality_export_jobs
            SET lease_until = NULL, locked_by = NULL, updated_at = NOW()
          WHERE id = $1 AND status = 'running'`,
        [jobId],
      );
      return getQualityExportJob(job.tenant_id, jobId);
    }

    // ---------- 完工：按分片顺序复算 body sha256，再落导出留痕 ----------
    const hash = crypto.createHash('sha256');
    let shardSum = 0;
    const storedShardCount = await scanShards(jobId, (shard) => {
      hash.update(shard.content);
      shardSum += shard.row_count;
    });
    const contentSha256 = hash.digest('hex');
    if (shardSum !== processed) {
      throw new KernelError('QUALITY_EXPORT_SHARD_MISMATCH', '分片行数与进度不一致，拒绝完工', {
        details: { shardSum, processed },
      });
    }
    if (storedShardCount !== shardCount) {
      throw new KernelError('QUALITY_EXPORT_SHARD_MISMATCH', '分片数量与进度不一致，拒绝完工', {
        details: { storedShardCount, shardCount },
      });
    }
    if (unresolved > 0 && job.strict) {
      throw new KernelError(
        'QUALITY_EXPORT_REDACTION_BLOCKED',
        '存在未脱敏的高危内容，严格模式下拒绝导出',
        { details: { unresolved, rules: Array.from(applied).sort() } },
      );
    }

    await queryDb(
      `INSERT INTO kernel_quality_exports
         (id, tenant_id, schema_version, selector, row_count, content_sha256,
          redaction_policy_version, purpose, requested_by, generated_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (id) DO NOTHING`,
      [
        jobId,
        job.tenant_id,
        QUALITY_EXPORT_SCHEMA_VERSION,
        JSON.stringify(selector),
        processed,
        contentSha256,
        REDACTION_POLICY_VERSION,
        job.purpose,
        job.requested_by,
        job.generated_at,
      ],
    );
    const { rows } = await queryDb<Row>(
      `UPDATE kernel_quality_export_jobs
          SET status = 'completed', total_rows = $2, processed_rows = $2, shard_count = $3,
              content_sha256 = $4, redaction_unresolved = $5,
              redaction_rules = $6::jsonb, error = NULL,
              finished_at = NOW(), lease_until = NULL, locked_by = NULL, updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [jobId, processed, shardCount, contentSha256, unresolved, JSON.stringify(Array.from(applied).sort())],
    );

    try {
      await createAuditApi({ scenarioKey: 'kernel.quality', tenantId: job.tenant_id }).append({
        category: 'state_changed',
        action: 'quality.exported',
        actor: { id: job.requested_by, role: 'admin' },
        resourceType: 'kernel_quality_export',
        resourceId: jobId,
        payload: {
          mode: 'async',
          row_count: processed,
          shard_count: shardCount,
          content_sha256: contentSha256,
          purpose: job.purpose,
          selector,
        },
      });
    } catch (err) {
      console.warn('[kernel/quality] export audit failed:', err instanceof Error ? err.message : err);
    }

    return rows[0] ? mapJob(rows[0]) : getQualityExportJob(job.tenant_id, jobId);
  } catch (err) {
    await markJobFailed(jobId, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** 后台推进；失败只记录日志，job 状态由 processQualityExportJob 落 failed */
function autoRunExportJob(jobId: string): void {
  void processQualityExportJob(jobId).catch((err) => {
    console.warn('[kernel/quality] export job failed:', err instanceof Error ? err.message : err);
  });
}

/** 导出 + 留痕；小数据同步返回，大数据创建分片 job */
export async function exportQualityData(input: BuildQualityExportInput): Promise<ExportQualityResult> {
  try {
    const built = await buildQualityExport(input);
    const { rows } = await queryDb<Row>(
      `INSERT INTO kernel_quality_exports
         (id, tenant_id, schema_version, selector, row_count, content_sha256,
          redaction_policy_version, purpose, requested_by, generated_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        built.artifact.exportId,
        input.tenantId,
        built.artifact.schemaVersion,
        JSON.stringify(input.selector),
        built.rowCount,
        built.artifact.contentSha256,
        built.artifact.redactionPolicyVersion,
        input.purpose,
        input.requestedBy,
        built.artifact.generatedAt,
      ],
    );
    const record = mapExport(rows[0]);
    try {
      await createAuditApi({ scenarioKey: 'kernel.quality', tenantId: input.tenantId }).append({
        category: 'state_changed',
        action: 'quality.exported',
        actor: { id: input.requestedBy, role: 'admin' },
        resourceType: 'kernel_quality_export',
        resourceId: record.id,
        payload: {
          mode: 'sync',
          row_count: record.row_count,
          content_sha256: record.content_sha256,
          purpose: record.purpose,
          selector: input.selector,
        },
      });
    } catch (err) {
      console.warn('[kernel/quality] export audit failed:', err instanceof Error ? err.message : err);
    }
    return { mode: 'sync', artifact: built.artifact, record };
  } catch (err) {
    if (!(err instanceof KernelError) || err.code !== 'QUALITY_EXPORT_TOO_LARGE') throw err;
    const generatedAt = input.generatedAt ?? new Date().toISOString();
    const job = await createExportJob(input, generatedAt);
    if (input.autoRun !== false) autoRunExportJob(job.id);
    return { mode: 'async', job };
  }
}

export async function listQualityExports(
  tenantId: string,
  opts: { limit?: number } = {},
): Promise<QualityExportRecord[]> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 50), 200));
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_quality_exports WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [tenantId, limit],
  );
  return rows.map(mapExport);
}

export async function getQualityExport(
  tenantId: string,
  exportId: string,
): Promise<QualityExportRecord | null> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_quality_exports WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [exportId, tenantId],
  );
  return rows[0] ? mapExport(rows[0]) : null;
}

/** 中断/取消：后续分片不再推进；已生成分片保留，可显式续传 */
export async function cancelQualityExportJob(
  tenantId: string,
  jobId: string,
): Promise<QualityExportJobRecord | null> {
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_quality_export_jobs
        SET status = 'cancelled', finished_at = NOW(), lease_until = NULL, locked_by = NULL, updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND status IN ('queued','running')
      RETURNING *`,
    [jobId, tenantId],
  );
  if (rows[0]) return mapJob(rows[0]);
  return getQualityExportJob(tenantId, jobId);
}

/** 续传：把失败/中断/取消的 job 重新入队，从已提交游标继续 */
export async function resumeQualityExportJob(
  tenantId: string,
  jobId: string,
  opts: { maxChunks?: number; autoRun?: boolean } = {},
): Promise<QualityExportJobRecord | null> {
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_quality_export_jobs
        SET status = 'queued', error = NULL, finished_at = NULL,
            lease_until = NULL, locked_by = NULL, updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2
        AND status IN ('queued','running','failed','cancelled')
      RETURNING *`,
    [jobId, tenantId],
  );
  if (!rows[0]) return getQualityExportJob(tenantId, jobId);
  const queued = mapJob(rows[0]);
  if (opts.autoRun === false) return queued;
  if (opts.maxChunks !== undefined) {
    void processQualityExportJob(jobId, { maxChunks: opts.maxChunks }).catch((err) => {
      console.warn('[kernel/quality] export resume failed:', err instanceof Error ? err.message : err);
    });
    return queued;
  }
  autoRunExportJob(jobId);
  return queued;
}

/** 调度器回收：只推进少量分片，避免占用 tick */
export async function processQualityExportJobs(limit = 3): Promise<{ picked: number; advanced: number }> {
  const { rows } = await queryDb<{ id: string }>(
    `SELECT id FROM kernel_quality_export_jobs
      WHERE status IN ('queued','running')
        AND (lease_until IS NULL OR lease_until < NOW())
      ORDER BY created_at ASC LIMIT $1`,
    [Math.max(1, Math.min(Math.trunc(limit), 20))],
  );
  let advanced = 0;
  for (const row of rows) {
    try {
      await processQualityExportJob(row.id, { maxChunks: 2 });
      advanced += 1;
    } catch (err) {
      console.warn(
        `[kernel/quality] export job recovery failed (job=${row.id}):`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return { picked: rows.length, advanced };
}

/**
 * 按行流式输出最终 JSONL（header + 分片顺序拼接）。
 * 不把整份大导出读进内存；同步导出仍按原逻辑重算。
 */
export async function* qualityExportContentStream(
  tenantId: string,
  exportId: string,
): AsyncGenerator<string> {
  const jobRow = await getJobRow(exportId);
  if (jobRow && String(jobRow.tenant_id) === tenantId) {
    const job = mapJob(jobRow);
    if (job.status !== 'completed') {
      throw new KernelError('QUALITY_EXPORT_NOT_READY', `导出 job 尚未完成：${exportId}`, {
        details: { status: job.status, progress: job.progress },
      });
    }
    const header = buildQualityExportHeader({
      tenantId,
      exportId,
      generatedAt: job.generated_at,
      selector: job.selector as QualityExportSelector,
      purpose: job.purpose,
      rowCount: job.processed_rows,
      contentSha256: job.content_sha256 ?? '',
      redactionUnresolved: job.redaction_unresolved,
      redactionRules: job.redaction_rules,
    });
    yield `${JSON.stringify(header)}\n`;
    let after = -1;
    for (;;) {
      const { rows } = await queryDb<{ shard_index: number; content: string }>(
        `SELECT shard_index, content FROM kernel_quality_export_shards
          WHERE job_id = $1 AND shard_index > $2 ORDER BY shard_index ASC LIMIT 5`,
        [exportId, after],
      );
      if (rows.length === 0) break;
      for (const row of rows) {
        yield String(row.content);
        after = Number(row.shard_index);
      }
    }
    return;
  }

  const record = await getQualityExport(tenantId, exportId);
  if (!record) throw new KernelError('QUALITY_EXPORT_NOT_FOUND', `导出记录不存在：${exportId}`);
  const rebuilt = await buildQualityExport({
    tenantId,
    selector: record.selector as QualityExportSelector,
    purpose: record.purpose as QualityExportPurpose,
    requestedBy: record.requested_by,
    generatedAt: record.generated_at,
    strict: false,
  });
  yield rebuilt.artifact.content;
}

/** 用同一 selector / generated_at 重算，校验 sha256 是否一致；分片 job 直接复核分片拼接 */
export async function verifyQualityExport(
  tenantId: string,
  exportId: string,
): Promise<{
  consistent: boolean;
  storedSha256: string;
  recomputedSha256: string;
  rowCount: number;
  mode: 'rebuilt' | 'sharded';
  shardCount: number;
}> {
  const record = await getQualityExport(tenantId, exportId);
  if (!record) {
    throw new KernelError('QUALITY_EXPORT_NOT_FOUND', `导出记录不存在：${exportId}`);
  }
  const jobRow = await getJobRow(exportId);
  if (jobRow && String(jobRow.tenant_id) === tenantId) {
    const job = mapJob(jobRow);
    const hash = crypto.createHash('sha256');
    let shardRows = 0;
    const shardCount = await scanShards(exportId, (shard) => {
      hash.update(shard.content);
      shardRows += shard.row_count;
    });
    const recomputedSha256 = hash.digest('hex');
    return {
      consistent:
        job.status === 'completed' &&
        recomputedSha256 === record.content_sha256 &&
        shardRows === record.row_count &&
        shardRows === job.processed_rows &&
        shardCount === job.shard_count,
      storedSha256: record.content_sha256,
      recomputedSha256,
      rowCount: shardRows,
      mode: 'sharded',
      shardCount,
    };
  }

  const rebuilt = await buildQualityExport({
    tenantId,
    selector: record.selector as QualityExportSelector,
    purpose: record.purpose as QualityExportPurpose,
    requestedBy: record.requested_by,
    generatedAt: record.generated_at,
    strict: false,
  });
  return {
    consistent: rebuilt.artifact.contentSha256 === record.content_sha256 && rebuilt.rowCount === record.row_count,
    storedSha256: record.content_sha256,
    recomputedSha256: rebuilt.artifact.contentSha256,
    rowCount: rebuilt.rowCount,
    mode: 'rebuilt',
    shardCount: 0,
  };
}
