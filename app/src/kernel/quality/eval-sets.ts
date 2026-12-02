import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { newId } from '../util';
import { caseContentHash, evalCasesContentHash, validateEvalCases } from './pure';
import {
  QUALITY_TARGET_TYPES,
  type EvalCaseInput,
  type EvalCaseRecord,
  type EvalSetRecord,
  type EvalSetVersionRecord,
  type QualityTargetType,
} from './types';

const MAX_CASES_PER_VERSION = 500;
const SET_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

type Row = Record<string, unknown>;

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function isoOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function mapSet(row: Row): EvalSetRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    set_key: String(row.set_key),
    name: String(row.name),
    description: row.description === null || row.description === undefined ? null : String(row.description),
    target_type: row.target_type as QualityTargetType,
    target_key: row.target_key === null || row.target_key === undefined ? null : String(row.target_key),
    status: String(row.status),
    current_version: row.current_version === null || row.current_version === undefined ? null : Number(row.current_version),
    created_by: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

function mapVersion(row: Row): EvalSetVersionRecord {
  return {
    id: String(row.id),
    set_id: String(row.set_id),
    tenant_id: String(row.tenant_id),
    version: Number(row.version),
    case_count: Number(row.case_count),
    content_hash: String(row.content_hash),
    note: row.note === null || row.note === undefined ? null : String(row.note),
    frozen_at: iso(row.frozen_at),
    created_by: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
  };
}

function mapCase(row: Row): EvalCaseRecord {
  return {
    id: String(row.id),
    set_id: String(row.set_id),
    tenant_id: String(row.tenant_id),
    version: Number(row.version),
    case_key: String(row.case_key),
    input: (row.input ?? {}) as Record<string, unknown>,
    expected: (row.expected ?? {}) as Record<string, unknown>,
    assertions: Array.isArray(row.assertions) ? (row.assertions as EvalCaseRecord['assertions']) : [],
    weight: Number(row.weight ?? 1),
    severity: String(row.severity ?? 'normal') as EvalCaseRecord['severity'],
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    source: String(row.source ?? 'manual'),
    source_ref: row.source_ref === null || row.source_ref === undefined ? null : String(row.source_ref),
    sensitivity: String(row.sensitivity ?? 'internal'),
    content_hash: String(row.content_hash ?? ''),
    created_at: iso(row.created_at),
  };
}

async function auditSafe(
  tenantId: string,
  action: string,
  payload: Record<string, unknown>,
  actorId?: string | null,
): Promise<void> {
  try {
    await createAuditApi({ scenarioKey: 'kernel.quality', tenantId }).append({
      category: 'state_changed',
      action,
      actor: actorId ? { id: actorId, role: 'admin' } : null,
      resourceType: 'kernel_eval_set',
      resourceId: typeof payload.set_key === 'string' ? payload.set_key : null,
      payload,
    });
  } catch (err) {
    console.warn('[kernel/quality] eval set audit failed:', err instanceof Error ? err.message : err);
  }
}

export async function createEvalSet(input: {
  tenantId: string;
  setKey: string;
  name: string;
  description?: string | null;
  targetType: QualityTargetType;
  targetKey?: string | null;
  actorId?: string | null;
}): Promise<EvalSetRecord> {
  if (!SET_KEY_RE.test(input.setKey)) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', `set_key 不合法：${input.setKey}`);
  }
  if (!(QUALITY_TARGET_TYPES as readonly string[]).includes(input.targetType)) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', `target_type 不合法：${input.targetType}`);
  }
  if (!input.name.trim()) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', 'name 必填');
  }
  const id = newId('kes');
  const { rows } = await queryDb<Row>(
    `INSERT INTO kernel_eval_sets
       (id, tenant_id, set_key, name, description, target_type, target_key, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (tenant_id, set_key) DO UPDATE
       SET name = EXCLUDED.name,
           description = EXCLUDED.description,
           target_type = EXCLUDED.target_type,
           target_key = EXCLUDED.target_key,
           updated_at = NOW()
     RETURNING *`,
    [
      id,
      input.tenantId,
      input.setKey,
      input.name.trim(),
      input.description ?? null,
      input.targetType,
      input.targetKey ?? null,
      input.actorId ?? null,
    ],
  );
  const set = mapSet(rows[0]);
  await auditSafe(input.tenantId, 'quality.eval_set.upserted', {
    set_key: set.set_key,
    target_type: set.target_type,
    target_key: set.target_key,
  }, input.actorId);
  return set;
}

export async function listEvalSets(
  tenantId: string,
  opts: { targetType?: string | null; limit?: number } = {},
): Promise<EvalSetRecord[]> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 100), 500));
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_eval_sets
      WHERE tenant_id = $1 AND ($2::text IS NULL OR target_type = $2)
      ORDER BY updated_at DESC
      LIMIT $3`,
    [tenantId, opts.targetType ?? null, limit],
  );
  return rows.map(mapSet);
}

export async function getEvalSet(tenantId: string, setKey: string): Promise<EvalSetRecord | null> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_eval_sets WHERE tenant_id = $1 AND set_key = $2 LIMIT 1`,
    [tenantId, setKey],
  );
  return rows[0] ? mapSet(rows[0]) : null;
}

export async function requireEvalSet(tenantId: string, setKey: string): Promise<EvalSetRecord> {
  const set = await getEvalSet(tenantId, setKey);
  if (!set) {
    throw new KernelError('QUALITY_EVAL_SET_NOT_FOUND', `评测集不存在：${setKey}`);
  }
  return set;
}

export async function listEvalSetVersions(
  tenantId: string,
  setKey: string,
): Promise<EvalSetVersionRecord[]> {
  const set = await requireEvalSet(tenantId, setKey);
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_eval_set_versions WHERE set_id = $1 ORDER BY version DESC`,
    [set.id],
  );
  return rows.map(mapVersion);
}

export async function loadEvalCases(input: {
  setId: string;
  version: number;
}): Promise<EvalCaseRecord[]> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_eval_cases
      WHERE set_id = $1 AND version = $2
      ORDER BY case_key ASC`,
    [input.setId, input.version],
  );
  return rows.map(mapCase);
}

export async function loadEvalCasesByKey(
  tenantId: string,
  setKey: string,
  version?: number | null,
): Promise<{ set: EvalSetRecord; version: number; cases: EvalCaseRecord[] }> {
  const set = await requireEvalSet(tenantId, setKey);
  const targetVersion = version ?? set.current_version;
  if (targetVersion === null || targetVersion === undefined) {
    throw new KernelError('QUALITY_VERSION_NOT_FOUND', `评测集尚未发布版本：${setKey}`);
  }
  const cases = await loadEvalCases({ setId: set.id, version: targetVersion });
  if (cases.length === 0) {
    throw new KernelError('QUALITY_VERSION_NOT_FOUND', `评测集版本不存在：${setKey}@${targetVersion}`);
  }
  return { set, version: targetVersion, cases };
}

/**
 * 发布新版本：写入不可变版本行 + 冻结用例，最后移动集合指针。
 * 已发布版本不允许原地修改（数据库 RULE 兜底）。
 */
export async function publishEvalSetVersion(input: {
  tenantId: string;
  setKey: string;
  cases: unknown;
  note?: string | null;
  actorId?: string | null;
}): Promise<{ set: EvalSetRecord; version: EvalSetVersionRecord }> {
  const set = await requireEvalSet(input.tenantId, input.setKey);
  const validation = validateEvalCases(input.cases);
  if (!validation.ok) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', '评测用例校验失败', {
      details: { issues: validation.issues },
    });
  }
  const cases = input.cases as EvalCaseInput[];
  if (cases.length > MAX_CASES_PER_VERSION) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', `单个版本用例数超过上限（${MAX_CASES_PER_VERSION}）`);
  }
  const contentHash = evalCasesContentHash(cases);
  const versionId = newId('kev');

  let versionRow: Row;
  try {
    const inserted = await queryDb<Row>(
      `INSERT INTO kernel_eval_set_versions
         (id, set_id, tenant_id, version, case_count, content_hash, note, created_by)
       SELECT $1, $2, $3, COALESCE(MAX(version), 0) + 1, $4, $5, $6, $7
         FROM kernel_eval_set_versions
        WHERE set_id = $2
       RETURNING *`,
      [versionId, set.id, input.tenantId, cases.length, contentHash, input.note ?? null, input.actorId ?? null],
    );
    versionRow = inserted.rows[0];
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      throw new KernelError('VERSION_ALREADY_EXISTS', '并发发布冲突，请重试');
    }
    throw err;
  }
  const version = Number(versionRow.version);

  // tags 是 text[]，逐行插入；版本冻结后不会再改，性能可接受
  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    await queryDb(
      `INSERT INTO kernel_eval_cases
         (id, set_id, tenant_id, version, case_key, input, expected, assertions,
          weight, severity, tags, source, source_ref, sensitivity, content_hash)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14,$15)`,
      [
        newId('kec'),
        set.id,
        input.tenantId,
        version,
        item.case_key,
        JSON.stringify(item.input ?? {}),
        JSON.stringify(item.expected ?? {}),
        JSON.stringify(item.assertions ?? []),
        item.weight ?? 1,
        item.severity ?? 'normal',
        item.tags ?? [],
        item.source ?? 'manual',
        item.source_ref ?? null,
        item.sensitivity ?? 'internal',
        caseContentHash(item),
      ],
    );
  }

  const updated = await queryDb<Row>(
    `UPDATE kernel_eval_sets
        SET current_version = $2, updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [set.id, version],
  );
  await auditSafe(input.tenantId, 'quality.eval_set.published', {
    set_key: set.set_key,
    version,
    case_count: cases.length,
    content_hash: contentHash,
  }, input.actorId);

  return { set: mapSet(updated.rows[0]), version: mapVersion(versionRow) };
}

/** 回滚 = 移动指针，不删除旧版本 */
export async function rollbackEvalSetVersion(input: {
  tenantId: string;
  setKey: string;
  version: number;
  actorId?: string | null;
}): Promise<EvalSetRecord> {
  const set = await requireEvalSet(input.tenantId, input.setKey);
  const { rows: versions } = await queryDb<Row>(
    `SELECT version FROM kernel_eval_set_versions WHERE set_id = $1 AND version = $2 LIMIT 1`,
    [set.id, input.version],
  );
  if (!versions[0]) {
    throw new KernelError('QUALITY_VERSION_NOT_FOUND', `评测集版本不存在：${input.setKey}@${input.version}`);
  }
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_eval_sets SET current_version = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [set.id, input.version],
  );
  await auditSafe(input.tenantId, 'quality.eval_set.rolled_back', {
    set_key: set.set_key,
    version: input.version,
  }, input.actorId);
  return mapSet(rows[0]);
}

/**
 * KB 快照漂移检测：用例绑定的 doc version/checksum 或 chunk hash 与当前不一致即 stale。
 * 没有绑定 kb_snapshot 的用例永远不算 stale。
 */
export async function isEvalCaseStale(
  tenantId: string,
  input: Record<string, unknown>,
): Promise<boolean> {
  const bindings = (input.bindings ?? {}) as Record<string, unknown>;
  const snapshot = bindings.kb_snapshot;
  if (!Array.isArray(snapshot) || snapshot.length === 0) return false;
  for (const raw of snapshot) {
    const item = (raw ?? {}) as Record<string, unknown>;
    const docId = typeof item.doc_id === 'string' ? item.doc_id : null;
    if (!docId) return true;
    const { rows } = await queryDb<{
      version: number;
      checksum: string;
      deleted_at: unknown;
    }>(
      `SELECT version, checksum, deleted_at
         FROM kernel_knowledge_documents
        WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [docId, tenantId],
    );
    const doc = rows[0];
    if (!doc || doc.deleted_at) return true;
    if (item.version !== undefined && Number(item.version) !== Number(doc.version)) return true;
    if (typeof item.checksum === 'string' && item.checksum !== doc.checksum) return true;

    const hashes = Array.isArray(item.chunk_hashes) ? (item.chunk_hashes as unknown[]).map(String) : null;
    if (hashes) {
      const chunks = await queryDb<{ content_hash: string }>(
        `SELECT content_hash FROM kernel_knowledge_chunks
          WHERE document_id = $1 AND deleted_at IS NULL`,
        [docId],
      );
      const current = chunks.rows.map((row) => row.content_hash).sort();
      const expected = [...hashes].sort();
      if (current.length !== expected.length || current.some((hash, i) => hash !== expected[i])) {
        return true;
      }
    }
  }
  return false;
}
