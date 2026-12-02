import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { filterOutput } from '../security';
import { newId, sha256 } from '../util';
import { pseudonymize } from './pure';
import {
  QUALITY_EXPORT_PURPOSES,
  QUALITY_EXPORT_SCHEMA,
  QUALITY_EXPORT_SCHEMA_VERSION,
  REDACTION_POLICY_VERSION,
  type QualityExportArtifact,
  type QualityExportPurpose,
  type QualityExportRecord,
} from './types';

const MAX_EXPORT_ROWS = 2000;
const MAX_TEXT_CHARS = 8000;

type Row = Record<string, unknown>;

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

export interface QualityExportSelector {
  from?: string | null;
  to?: string | null;
  sources?: Array<'badcase' | 'feedback' | 'eval'> | null;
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
}

export interface BuildQualityExportResult {
  artifact: QualityExportArtifact;
  /** 实际写入记录行数（含 header 之外的所有行） */
  rowCount: number;
}

async function selectBadcases(tenantId: string, selector: QualityExportSelector): Promise<Row[]> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_badcases
      WHERE tenant_id = $1
        AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
        AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
        AND ($4::text[] IS NULL OR status = ANY($4))
        AND ($5::text IS NULL OR target_type = $5)
        AND ($6::text IS NULL OR target_key = $6)
      ORDER BY created_at ASC
      LIMIT $7`,
    [
      tenantId,
      selector.from ?? null,
      selector.to ?? null,
      selector.status && selector.status.length > 0 ? selector.status : null,
      selector.target?.type ?? null,
      selector.target?.key ?? null,
      MAX_EXPORT_ROWS + 1,
    ],
  );
  return rows;
}

async function selectFeedback(tenantId: string, selector: QualityExportSelector): Promise<Row[]> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_feedback
      WHERE tenant_id = $1
        AND withdrawn_at IS NULL
        AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
        AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
        AND ($4::text[] IS NULL OR status = ANY($4))
        AND ($5::text IS NULL OR target_type = $5)
        AND ($6::text IS NULL OR target_id = $6)
      ORDER BY created_at ASC
      LIMIT $7`,
    [
      tenantId,
      selector.from ?? null,
      selector.to ?? null,
      selector.status && selector.status.length > 0 ? selector.status : null,
      selector.target?.type ?? null,
      selector.target?.key ?? null,
      MAX_EXPORT_ROWS + 1,
    ],
  );
  return rows;
}

async function selectEvalCases(tenantId: string, selector: QualityExportSelector): Promise<Row[]> {
  if (!selector.setKey) return [];
  const { rows } = await queryDb<Row>(
    `SELECT c.* FROM kernel_eval_cases c
       JOIN kernel_eval_sets s ON s.id = c.set_id
      WHERE c.tenant_id = $1 AND s.set_key = $2
        AND ($3::int IS NULL OR c.version = $3)
      ORDER BY c.version ASC, c.case_key ASC
      LIMIT $4`,
    [tenantId, selector.setKey, selector.setVersion ?? null, MAX_EXPORT_ROWS + 1],
  );
  return rows;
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

function buildContent(input: {
  tenantId: string;
  exportId: string;
  generatedAt: string;
  selector: QualityExportSelector;
  purpose: string;
  salt: string;
  rows: Array<{ record: Record<string, unknown>; redaction: RedactedText }>;
}): { content: string; contentSha256: string; unresolved: number; applied: string[] } {
  const unresolved = input.rows.reduce((sum, item) => sum + item.redaction.unresolved, 0);
  const applied = Array.from(new Set(input.rows.flatMap((item) => item.redaction.applied))).sort();
  const recordLines = input.rows.map((item) => JSON.stringify(item.record));
  const body = recordLines.length > 0 ? `${recordLines.join('\n')}\n` : '';
  const header = {
    type: 'header',
    schema: QUALITY_EXPORT_SCHEMA,
    version: QUALITY_EXPORT_SCHEMA_VERSION,
    export_id: input.exportId,
    tenant_id: input.tenantId,
    generated_at: input.generatedAt,
    selector: input.selector,
    purpose: input.purpose,
    row_count: input.rows.length,
    hash_alg: 'sha256',
    content_sha256: sha256(body),
    redaction: {
      policy_version: REDACTION_POLICY_VERSION,
      rules: applied,
      mode: 'strict',
      unresolved,
    },
    pii_policy: 'minimize',
    boundary_note: '仅含脱敏文本与哈希；原文与引用正文不导出。',
  };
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
  const sources = input.selector.sources && input.selector.sources.length > 0 ? input.selector.sources : ['badcase'];
  const salt = input.salt ?? process.env.QUALITY_EXPORT_SALT ?? 'kernel-quality-export';
  const rows: Array<{ record: Record<string, unknown>; redaction: RedactedText }> = [];

  if (sources.includes('badcase')) {
    const found = await selectBadcases(input.tenantId, input.selector);
    if (found.length > MAX_EXPORT_ROWS) {
      throw new KernelError('QUALITY_EXPORT_TOO_LARGE', `单次导出超过上限（${MAX_EXPORT_ROWS} 行）`);
    }
    found.forEach((row) => rows.push(badcaseRecord(input.tenantId, row, salt)));
  }
  if (sources.includes('feedback')) {
    const found = await selectFeedback(input.tenantId, input.selector);
    if (rows.length + found.length > MAX_EXPORT_ROWS) {
      throw new KernelError('QUALITY_EXPORT_TOO_LARGE', `单次导出超过上限（${MAX_EXPORT_ROWS} 行）`);
    }
    found.forEach((row) => rows.push(feedbackRecord(input.tenantId, row, salt)));
  }
  if (sources.includes('eval')) {
    const found = await selectEvalCases(input.tenantId, input.selector);
    if (rows.length + found.length > MAX_EXPORT_ROWS) {
      throw new KernelError('QUALITY_EXPORT_TOO_LARGE', `单次导出超过上限（${MAX_EXPORT_ROWS} 行）`);
    }
    found.forEach((row) => rows.push(evalCaseRecord(input.tenantId, row, salt)));
  }

  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const exportId = newId('kqx');
  const built = buildContent({
    tenantId: input.tenantId,
    exportId,
    generatedAt,
    selector: input.selector as unknown as QualityExportSelector,
    purpose: input.purpose,
    salt,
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

/** 导出 + 留痕 */
export async function exportQualityData(
  input: BuildQualityExportInput,
): Promise<{ artifact: QualityExportArtifact; record: QualityExportRecord }> {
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
        row_count: record.row_count,
        content_sha256: record.content_sha256,
        purpose: record.purpose,
        selector: input.selector,
      },
    });
  } catch (err) {
    console.warn('[kernel/quality] export audit failed:', err instanceof Error ? err.message : err);
  }
  return { artifact: built.artifact, record };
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

/** 用同一 selector / generated_at 重算，校验 sha256 是否一致 */
export async function verifyQualityExport(
  tenantId: string,
  exportId: string,
): Promise<{ consistent: boolean; storedSha256: string; recomputedSha256: string; rowCount: number }> {
  const record = await getQualityExport(tenantId, exportId);
  if (!record) {
    throw new KernelError('QUALITY_EXPORT_NOT_FOUND', `导出记录不存在：${exportId}`);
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
    consistent:
      rebuilt.artifact.contentSha256 === record.content_sha256 && rebuilt.rowCount === record.row_count,
    storedSha256: record.content_sha256,
    recomputedSha256: rebuilt.artifact.contentSha256,
    rowCount: rebuilt.rowCount,
  };
}
