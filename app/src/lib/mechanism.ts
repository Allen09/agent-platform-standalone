/**
 * 钢铁机理模型服务层：模型/版本/变量/公式/发布/试算/调用/记录。
 * 约束：DDL 只由 migrations 管理；本文件不做任何建表操作。
 */
import { randomBytes } from 'crypto';
import type { PoolClient, QueryResult } from 'pg';
import { getDbPool, queryDb, assertTablesExist, toNumber } from '@/lib/db';
import { MechanismError } from './mechanism-errors';
import type { ValidationIssue } from './mechanism-errors';
import { computeVersionDiff } from './mechanism-diff';
import { computeGrayMetricsFromDaily, type DailyMetricRow } from './mechanism-metrics';
import { executeRuntimeVersion, runtimeErrorMeta, toReadableRuntimeError } from './mechanism-runtime';
import { executeHybridVersion, listHybridSteps, validateHybridPlan, type HybridPlan } from './mechanism-hybrid';
import { bumpInvocationDaily, computeInvocationOverThreshold } from './mechanism-drift';
import { syncMechanismTools } from './mechanism-tools';
import {
  matchGrayConfig,
  normalizeGrayConfig,
  serializeGrayConfig,
  type GrayRequestContext,
} from './mechanism-gray';
import {
  FormulaError,
  parseExpression,
  collectVariables,
  evaluateAst,
  inferDimension,
  dimensionFromName,
  dimensionOf,
  convertValue,
  CONSTANTS,
} from '@/lib/formula';

export { MechanismError } from './mechanism-errors';
export type { ValidationIssue } from './mechanism-errors';

export type MechanismStatus = 'draft' | 'validated' | 'published' | 'offline';
export type VariableDirection = 'input' | 'output' | 'parameter' | 'constant';
export type MechanismType = 'physical' | 'empirical' | 'data_assimilation' | 'hybrid';
export type ModelKind = 'mechanism' | 'hybrid';

export interface Actor {
  id: string;
  email?: string | null;
  role?: string | null;
}

export interface MechanismModel {
  id: string;
  asset_id: string;
  code: string;
  name: string;
  name_en?: string | null;
  description?: string | null;
  process_code: string;
  process_name?: string | null;
  line_id?: string | null;
  line_name?: string | null;
  kind: ModelKind;
  mechanism_type: MechanismType;
  applicable_conditions: Record<string, unknown>;
  accuracy_metrics: Record<string, unknown>;
  owner_id?: string | null;
  owner_name?: string | null;
  contact?: string | null;
  tags: string[];
  status: MechanismStatus;
  enabled: boolean;
  latest_version: number;
  published_version?: number | null;
  gray_version?: number | null;
  created_by?: string | null;
  updated_by?: string | null;
  created_at: string;
  updated_at: string;
  published_at?: string | null;
  offline_at?: string | null;
}

export interface MechanismVariable {
  id: string;
  version_id: string;
  direction: VariableDirection;
  code: string;
  name: string;
  unit?: string | null;
  dimension?: string | null;
  data_type: string;
  required: boolean;
  default_value?: unknown;
  min_value?: number | null;
  max_value?: number | null;
  enum_values: unknown[];
  source_type?: string | null;
  source_tag?: string | null;
  tunable: boolean;
  calibrated_at?: string | null;
  calibrated_by?: string | null;
  description?: string | null;
  sort_order: number;
}

export interface MechanismFormula {
  id: string;
  version_id: string;
  output_code: string;
  expression: string;
  expression_lang: string;
  unit?: string | null;
  depends_on: string[];
  description?: string | null;
  sort_order: number;
}

export interface MechanismVersion {
  id: string;
  model_id: string;
  version: number;
  status: MechanismStatus;
  execution_mode: string;
  runtime_id?: string | null;
  runtime_config: Record<string, unknown>;
  precision_spec: Record<string, unknown>;
  gray_config: Record<string, unknown>;
  hybrid_plan: Record<string, unknown>;
  change_summary?: string | null;
  validation_result: Record<string, unknown>;
  published_at?: string | null;
  published_by?: string | null;
  offline_at?: string | null;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

const REQUIRED_TABLES = [
  'steel_processes',
  'steel_lines',
  'model_registry',
  'mechanism_models',
  'mechanism_model_versions',
  'mechanism_model_variables',
  'mechanism_model_formulas',
  'mechanism_model_bindings',
  'mechanism_model_invocations',
  'mechanism_runtimes',
  'mechanism_data_sources',
];

let schemaReady: Promise<void> | null = null;

/** 进程内只读表存在性校验（失败后重置，便于修复后重试） */
export function ensureMechanismSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = assertTablesExist(REQUIRED_TABLES).catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

type QueryFn = (text: string, params?: unknown[]) => Promise<QueryResult>;
type TxFn = <T>(fn: (q: QueryFn) => Promise<T>) => Promise<T>;

const withTx: TxFn = async (fn) => {
  const client: PoolClient = await getDbPool().connect();
  try {
    await client.query('BEGIN');
    const q: QueryFn = (text, params) => client.query(text, params);
    const result = await fn(q);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
};

function iso(value: unknown): string | null {
  if (!value) return null;
  const d = new Date(value as string | number | Date);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function asObject(value: unknown, fallback: Record<string, unknown> = {}): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return fallback;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asStringArray(value: unknown): string[] {
  return asArray(value).map((v) => String(v)).filter(Boolean);
}

function rowToModel(row: Record<string, unknown>): MechanismModel {
  return {
    id: String(row.id),
    asset_id: String(row.asset_id),
    code: String(row.code),
    name: String(row.name),
    name_en: (row.name_en as string | null) ?? null,
    description: (row.description as string | null) ?? null,
    process_code: String(row.process_code),
    process_name: (row.process_name as string | null) ?? null,
    line_id: (row.line_id as string | null) ?? null,
    line_name: (row.line_name as string | null) ?? null,
    kind: ((row.kind as ModelKind) ?? 'mechanism'),
    mechanism_type: (row.mechanism_type as MechanismType) ?? 'physical',
    applicable_conditions: asObject(row.applicable_conditions),
    accuracy_metrics: asObject(row.accuracy_metrics),
    owner_id: (row.owner_id as string | null) ?? null,
    owner_name: (row.owner_name as string | null) ?? null,
    contact: (row.contact as string | null) ?? null,
    tags: asStringArray(row.tags),
    status: row.status as MechanismStatus,
    enabled: Boolean(row.enabled),
    latest_version: Number(row.latest_version ?? 0),
    published_version: row.published_version === null || row.published_version === undefined ? null : Number(row.published_version),
    gray_version: row.gray_version === null || row.gray_version === undefined ? null : Number(row.gray_version),
    created_by: (row.created_by as string | null) ?? null,
    updated_by: (row.updated_by as string | null) ?? null,
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
    published_at: iso(row.published_at),
    offline_at: iso(row.offline_at),
  };
}

function rowToVersion(row: Record<string, unknown>): MechanismVersion {
  return {
    id: String(row.id),
    model_id: String(row.model_id),
    version: Number(row.version),
    status: row.status as MechanismStatus,
    execution_mode: String(row.execution_mode ?? 'formula'),
    runtime_id: (row.runtime_id as string | null) ?? null,
    runtime_config: asObject(row.runtime_config),
    precision_spec: asObject(row.precision_spec),
    gray_config: asObject(row.gray_config),
    hybrid_plan: asObject(row.hybrid_plan),
    change_summary: (row.change_summary as string | null) ?? null,
    validation_result: asObject(row.validation_result),
    published_at: iso(row.published_at),
    published_by: (row.published_by as string | null) ?? null,
    offline_at: iso(row.offline_at),
    created_by: (row.created_by as string | null) ?? null,
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
  };
}

function rowToVariable(row: Record<string, unknown>): MechanismVariable {
  return {
    id: String(row.id),
    version_id: String(row.version_id),
    direction: row.direction as VariableDirection,
    code: String(row.code),
    name: String(row.name),
    unit: (row.unit as string | null) ?? null,
    dimension: (row.dimension as string | null) ?? null,
    data_type: String(row.data_type ?? 'number'),
    required: Boolean(row.required),
    default_value: row.default_value ?? null,
    min_value: toNumber(row.min_value),
    max_value: toNumber(row.max_value),
    enum_values: asArray(row.enum_values),
    source_type: (row.source_type as string | null) ?? null,
    source_tag: (row.source_tag as string | null) ?? null,
    tunable: Boolean(row.tunable),
    calibrated_at: iso(row.calibrated_at),
    calibrated_by: (row.calibrated_by as string | null) ?? null,
    description: (row.description as string | null) ?? null,
    sort_order: Number(row.sort_order ?? 0),
  };
}

function rowToFormula(row: Record<string, unknown>): MechanismFormula {
  return {
    id: String(row.id),
    version_id: String(row.version_id),
    output_code: String(row.output_code),
    expression: String(row.expression),
    expression_lang: String(row.expression_lang ?? 'safe-arith'),
    unit: (row.unit as string | null) ?? null,
    depends_on: asStringArray(row.depends_on),
    description: (row.description as string | null) ?? null,
    sort_order: Number(row.sort_order ?? 0),
  };
}

// ========== 工序 / 产线 ==========

export async function listProcesses(): Promise<Array<Record<string, unknown>>> {
  await ensureMechanismSchema();
  const { rows } = await queryDb(
    `SELECT id, code, name, parent_code, sort_order, enabled FROM steel_processes
     WHERE enabled = true ORDER BY sort_order, code`,
  );
  return rows as Array<Record<string, unknown>>;
}

export async function listLines(processCode?: string): Promise<Array<Record<string, unknown>>> {
  await ensureMechanismSchema();
  const params: unknown[] = [];
  let where = 'WHERE enabled = true';
  if (processCode) {
    params.push(processCode);
    where += ` AND process_code = $${params.length}`;
  }
  const { rows } = await queryDb(
    `SELECT id, code, name, process_code, workshop, site FROM steel_lines ${where} ORDER BY code`,
    params,
  );
  return rows as Array<Record<string, unknown>>;
}

// ========== 统一模型资产 ==========

export async function listModelAssets(params: {
  kind?: string;
  q?: string;
  status?: string;
  page?: number;
  pageSize?: number;
}): Promise<{ list: Array<Record<string, unknown>>; total: number; page: number; page_size: number }> {
  await ensureMechanismSchema();
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
  const where: string[] = [];
  const args: unknown[] = [];
  if (params.kind) {
    args.push(params.kind);
    where.push(`kind = $${args.length}`);
  }
  if (params.status) {
    args.push(params.status);
    where.push(`status = $${args.length}`);
  }
  if (params.q) {
    args.push(`%${params.q}%`);
    where.push(`(name ILIKE $${args.length} OR code ILIKE $${args.length})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows: countRows } = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM model_registry ${whereSql}`,
    args,
  );
  const total = Number(countRows[0]?.count ?? 0);
  args.push(pageSize, (page - 1) * pageSize);
  const { rows } = await queryDb(
    `SELECT id, kind, code, name, description, domain, source_ref, owner_name, status, tags, updated_at
     FROM model_registry ${whereSql}
     ORDER BY updated_at DESC
     LIMIT $${args.length - 1} OFFSET $${args.length}`,
    args,
  );
  return { list: rows as Array<Record<string, unknown>>, total, page, page_size: pageSize };
}

export async function getModelAsset(id: string): Promise<Record<string, unknown> | null> {
  await ensureMechanismSchema();
  const { rows } = await queryDb('SELECT * FROM model_registry WHERE id = $1', [id]);
  return (rows[0] as Record<string, unknown>) ?? null;
}

// ========== 机理模型 CRUD ==========

const MODEL_SELECT = `
  SELECT m.*, p.name AS process_name, l.name AS line_name
  FROM mechanism_models m
  LEFT JOIN steel_processes p ON p.code = m.process_code
  LEFT JOIN steel_lines l ON l.id = m.line_id
`;

export async function listModels(params: {
  processCode?: string;
  lineId?: string;
  mechanismType?: string;
  kind?: string;
  status?: string;
  keyword?: string;
  page?: number;
  pageSize?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}): Promise<{ list: MechanismModel[]; total: number; page: number; page_size: number }> {
  await ensureMechanismSchema();
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
  const where: string[] = ['m.deleted_at IS NULL'];
  const args: unknown[] = [];
  if (params.processCode) {
    args.push(params.processCode);
    where.push(`m.process_code = $${args.length}`);
  }
  if (params.lineId) {
    args.push(params.lineId);
    where.push(`(m.line_id = $${args.length} OR EXISTS (
      SELECT 1 FROM mechanism_model_bindings b WHERE b.model_id = m.id AND b.line_id = $${args.length} AND b.enabled
    ))`);
  }
  if (params.mechanismType) {
    args.push(params.mechanismType);
    where.push(`m.mechanism_type = $${args.length}`);
  }
  if (params.kind) {
    args.push(params.kind);
    where.push(`m.kind = $${args.length}`);
  }
  if (params.status) {
    args.push(params.status);
    where.push(`m.status = $${args.length}`);
  }
  if (params.keyword) {
    args.push(`%${params.keyword}%`);
    where.push(`(m.code ILIKE $${args.length} OR m.name ILIKE $${args.length})`);
  }
  const sortable = new Set(['updated_at', 'created_at', 'code', 'name', 'status']);
  const sortBy = sortable.has(params.sortBy ?? '') ? params.sortBy as string : 'updated_at';
  const sortOrder = params.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const { rows: countRows } = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM mechanism_models m ${whereSql}`,
    args,
  );
  const total = Number(countRows[0]?.count ?? 0);
  args.push(pageSize, (page - 1) * pageSize);
  const { rows } = await queryDb(
    `${MODEL_SELECT} ${whereSql} ORDER BY m.${sortBy} ${sortOrder}
     LIMIT $${args.length - 1} OFFSET $${args.length}`,
    args,
  );
  return { list: (rows as Record<string, unknown>[]).map(rowToModel), total, page, page_size: pageSize };
}

export async function getModel(id: string): Promise<MechanismModel | null> {
  await ensureMechanismSchema();
  const { rows } = await queryDb(`${MODEL_SELECT} WHERE m.id = $1 AND m.deleted_at IS NULL`, [id]);
  const row = rows[0] as Record<string, unknown> | undefined;
  return row ? rowToModel(row) : null;
}

export async function getModelDetail(id: string): Promise<{
  model: MechanismModel;
  versions: MechanismVersion[];
  bindings: Array<Record<string, unknown>>;
  invocation_count: number;
} | null> {
  const model = await getModel(id);
  if (!model) return null;
  const [{ rows: versionRows }, { rows: bindingRows }, { rows: countRows }] = await Promise.all([
    queryDb('SELECT * FROM mechanism_model_versions WHERE model_id = $1 ORDER BY version DESC', [id]),
    queryDb(
      `SELECT b.*, l.name AS line_name, l.code AS line_code FROM mechanism_model_bindings b
       LEFT JOIN steel_lines l ON l.id = b.line_id WHERE b.model_id = $1 ORDER BY b.created_at`,
      [id],
    ),
    queryDb<{ count: string }>('SELECT COUNT(*)::text AS count FROM mechanism_model_invocations WHERE model_id = $1', [id]),
  ]);
  return {
    model,
    versions: (versionRows as Record<string, unknown>[]).map(rowToVersion),
    bindings: bindingRows as Array<Record<string, unknown>>,
    invocation_count: Number(countRows[0]?.count ?? 0),
  };
}

export interface CreateModelInput {
  code: string;
  name: string;
  name_en?: string;
  description?: string;
  process_code: string;
  line_id?: string | null;
  kind?: ModelKind;
  mechanism_type?: MechanismType;
  applicable_conditions?: Record<string, unknown>;
  accuracy_metrics?: Record<string, unknown>;
  owner_id?: string;
  owner_name?: string;
  contact?: string;
  tags?: string[];
}

/** 模型种类白名单；缺省为 mechanism，非法值返回 400 */
export function normalizeModelKind(value: unknown): ModelKind {
  if (value === undefined || value === null || value === '') return 'mechanism';
  if (value === 'mechanism' || value === 'hybrid') return value;
  throw new MechanismError(`模型种类非法：${String(value)}，仅支持 mechanism / hybrid`, 400);
}

export async function createModel(input: CreateModelInput, actor?: Actor | null): Promise<MechanismModel> {
  await ensureMechanismSchema();
  const code = String(input.code || '').trim().toUpperCase();
  if (!/^MM-[A-Z0-9_]+-\d{3,}$/.test(code)) {
    throw new MechanismError('模型编号格式非法，应形如 MM-BOF-001');
  }
  const name = String(input.name || '').trim();
  if (!name) throw new MechanismError('模型名称不能为空');
  const kind: ModelKind = normalizeModelKind(input.kind);
  const processCode = String(input.process_code || '').trim();
  const { rows: procRows } = await queryDb('SELECT code, name FROM steel_processes WHERE code = $1', [processCode]);
  if (!procRows[0]) throw new MechanismError(`工序不存在：${processCode}`);
  if (input.line_id) {
    const { rows: lineRows } = await queryDb('SELECT id FROM steel_lines WHERE id = $1', [input.line_id]);
    if (!lineRows[0]) throw new MechanismError(`产线不存在：${input.line_id}`);
  }
  const { rows: dupRows } = await queryDb('SELECT id FROM mechanism_models WHERE code = $1', [code]);
  if (dupRows[0]) throw new MechanismError(`模型编号已存在：${code}`, 409);

  const id = genId('mm');
  const assetId = genId('mreg');
  const versionId = genId('mmv');
  const ownerId = input.owner_id ?? actor?.id ?? null;

  await withTx(async (q) => {
    await q(
      `INSERT INTO model_registry
         (id, kind, code, name, description, domain, source_ref, owner_id, owner_name, status, tags, created_by)
       VALUES ($1,$10,$2,$3,$4,'steel',$5,$6,$7,'draft',$8::jsonb,$9)`,
      [
        assetId,
        `mechanism:${code}`,
        name,
        input.description ?? null,
        id,
        ownerId,
        input.owner_name ?? null,
        JSON.stringify(input.tags ?? []),
        actor?.id ?? null,
        kind,
      ],
    );
    await q(
      `INSERT INTO mechanism_models
         (id, asset_id, code, name, name_en, description, process_code, line_id, mechanism_type,
          applicable_conditions, accuracy_metrics, owner_id, owner_name, contact, tags, status,
          latest_version, created_by, updated_by, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15::jsonb,'draft',1,$16,$16,$17)`,
      [
        id,
        assetId,
        code,
        name,
        input.name_en ?? null,
        input.description ?? null,
        processCode,
        input.line_id ?? null,
        input.mechanism_type ?? 'physical',
        JSON.stringify(input.applicable_conditions ?? {}),
        JSON.stringify(input.accuracy_metrics ?? {}),
        ownerId,
        input.owner_name ?? null,
        input.contact ?? null,
        JSON.stringify(input.tags ?? []),
        actor?.id ?? null,
        kind,
      ],
    );
    await q(
      `INSERT INTO mechanism_model_versions
         (id, model_id, version, status, execution_mode, hybrid_plan, change_summary, created_by)
       VALUES ($1,$2,1,'draft',$4,'{}'::jsonb,'初始版本',$3)`,
      [versionId, id, actor?.id ?? null, kind === 'hybrid' ? 'hybrid' : 'formula'],
    );
  });

  const created = await getModel(id);
  if (!created) throw new MechanismError('创建失败：模型记录不存在', 500);
  return created;
}

const MODEL_UPDATABLE: Record<string, string> = {
  name: 'name',
  kind: 'kind',
  name_en: 'name_en',
  description: 'description',
  process_code: 'process_code',
  line_id: 'line_id',
  mechanism_type: 'mechanism_type',
  applicable_conditions: 'applicable_conditions',
  accuracy_metrics: 'accuracy_metrics',
  owner_id: 'owner_id',
  owner_name: 'owner_name',
  contact: 'contact',
  tags: 'tags',
};

export async function updateModel(
  id: string,
  patch: Record<string, unknown>,
  actor?: Actor | null,
): Promise<MechanismModel> {
  await ensureMechanismSchema();
  const model = await getModel(id);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);

  const sets: string[] = [];
  const args: unknown[] = [];
  for (const [key, column] of Object.entries(MODEL_UPDATABLE)) {
    if (!(key in patch)) continue;
    args.push(patch[key]);
    if (key === 'applicable_conditions' || key === 'accuracy_metrics' || key === 'tags') {
      sets.push(`${column} = $${args.length}::jsonb`);
      args[args.length - 1] = JSON.stringify(patch[key] ?? (key === 'tags' ? [] : {}));
    } else {
      sets.push(`${column} = $${args.length}`);
    }
  }
  if (sets.length === 0) return model;
  args.push(actor?.id ?? null, id);
  sets.push(`updated_by = $${args.length - 1}`, 'updated_at = now()');
  await queryDb(`UPDATE mechanism_models SET ${sets.join(', ')} WHERE id = $${args.length}`, args);

  if ('name' in patch || 'description' in patch || 'kind' in patch) {
    await queryDb(
      `UPDATE model_registry SET name = $1, description = $2, kind = $4, updated_at = now()
       WHERE source_ref = $3`,
      [
        patch.name ?? model.name,
        patch.description ?? model.description ?? null,
        id,
        patch.kind === 'hybrid' ? 'hybrid' : patch.kind === 'mechanism' ? 'mechanism' : model.kind,
      ],
    );
  }
  const updated = await getModel(id);
  if (!updated) throw new MechanismError('模型不存在', 404);
  return updated;
}

export async function setModelEnabled(id: string, enabled: boolean, actor?: Actor | null): Promise<MechanismModel> {
  await ensureMechanismSchema();
  const model = await getModel(id);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  await queryDb('UPDATE mechanism_models SET enabled = $1, updated_at = now() WHERE id = $2', [enabled, id]);
  const updated = await getModel(id);
  if (!updated) throw new MechanismError('模型不存在', 404);
  return updated;
}

/** 删除前引用检查：工作流图 / 工作流版本 / 产线绑定 */
export async function findModelReferences(id: string): Promise<Array<{ type: string; id: string; name: string }>> {
  const refs: Array<{ type: string; id: string; name: string }> = [];
  const { rows: wfRows } = await queryDb<{ id: string; name: string }>(
    `SELECT id, name FROM workflows WHERE graph_json::text LIKE $1 LIMIT 20`,
    [`%${id}%`],
  );
  for (const r of wfRows) refs.push({ type: 'workflow', id: r.id, name: r.name });
  const { rows: wfvRows } = await queryDb<{ id: string; workflow_id: string; version: string }>(
    `SELECT id, workflow_id, version FROM workflow_versions WHERE graph_json::text LIKE $1 LIMIT 20`,
    [`%${id}%`],
  );
  for (const r of wfvRows) {
    refs.push({ type: 'workflow_version', id: r.id, name: `${r.workflow_id} v${r.version}` });
  }
  const { rows: bindRows } = await queryDb<{ id: string; line_id: string }>(
    'SELECT id, line_id FROM mechanism_model_bindings WHERE model_id = $1 AND enabled = true',
    [id],
  );
  for (const r of bindRows) refs.push({ type: 'binding', id: r.id, name: r.line_id });
  return refs;
}

export async function deleteModel(id: string, actor?: Actor | null): Promise<void> {
  await ensureMechanismSchema();
  const model = await getModel(id);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  const refs = await findModelReferences(id);
  if (refs.length > 0) {
    throw new MechanismError(
      `模型被引用，无法删除：${refs.map((r) => `${r.type}:${r.name}`).join('；')}`,
      409,
    );
  }
  await withTx(async (q) => {
    await q(
      `UPDATE mechanism_models SET deleted_at = now(), status = 'offline', enabled = false, updated_at = now()
       WHERE id = $1`,
      [id],
    );
    await q(
      `UPDATE model_registry SET status = 'offline', updated_at = now()
       WHERE source_ref = $1 AND kind IN ('mechanism','hybrid')`,
      [id],
    );
  });
}

function assertWriteAccess(model: MechanismModel | null, actor?: Actor | null): void {
  if (!model) return;
  if (!actor) return; // 内部调用（工作流节点等）不做用户级校验
  if (actor.role === 'admin') return;
  // 历史模型可能没有 owner_id：收紧为仅管理员可写，不回退为“谁都能改”
  if (!model.owner_id) {
    throw new MechanismError('该历史模型未记录创建者，仅管理员可修改', 403);
  }
  if (model.owner_id === actor.id) return;
  throw new MechanismError('无权修改他人创建的模型（仅创建者或管理员可操作）', 403);
}

export function isModelPublished(model: MechanismModel): boolean {
  return model.status === 'published' || (model.gray_version !== null && model.published_version !== null);
}

// ========== 版本 ==========

export async function listVersions(modelId: string): Promise<MechanismVersion[]> {
  await ensureMechanismSchema();
  const { rows } = await queryDb(
    'SELECT * FROM mechanism_model_versions WHERE model_id = $1 ORDER BY version DESC',
    [modelId],
  );
  return (rows as Record<string, unknown>[]).map(rowToVersion);
}

export async function getVersion(modelId: string, versionId: string): Promise<{
  version: MechanismVersion;
  variables: MechanismVariable[];
  formulas: MechanismFormula[];
} | null> {
  await ensureMechanismSchema();
  const { rows } = await queryDb(
    'SELECT * FROM mechanism_model_versions WHERE id = $1 AND model_id = $2',
    [versionId, modelId],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const [{ rows: varRows }, { rows: formulaRows }] = await Promise.all([
    queryDb(
      'SELECT * FROM mechanism_model_variables WHERE version_id = $1 ORDER BY sort_order, code',
      [versionId],
    ),
    queryDb(
      'SELECT * FROM mechanism_model_formulas WHERE version_id = $1 ORDER BY sort_order, output_code',
      [versionId],
    ),
  ]);
  return {
    version: rowToVersion(row),
    variables: (varRows as Record<string, unknown>[]).map(rowToVariable),
    formulas: (formulaRows as Record<string, unknown>[]).map(rowToFormula),
  };
}

export async function createVersion(
  modelId: string,
  baseVersion: number | undefined,
  changeSummary: string | undefined,
  actor?: Actor | null,
): Promise<{ version: MechanismVersion; variables: MechanismVariable[]; formulas: MechanismFormula[] }> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);

  let base: Awaited<ReturnType<typeof getVersion>> = null;
  if (baseVersion !== undefined) {
    const { rows } = await queryDb<{ id: string }>(
      'SELECT id FROM mechanism_model_versions WHERE model_id = $1 AND version = $2',
      [modelId, baseVersion],
    );
    if (!rows[0]) throw new MechanismError(`基础版本不存在：v${baseVersion}`);
    base = await getVersion(modelId, rows[0].id);
  } else {
    const versions = await listVersions(modelId);
    if (versions.length > 0) base = await getVersion(modelId, versions[0].id);
  }

  const nextVersion = Math.max(model.latest_version, ...(await listVersions(modelId)).map((v) => v.version)) + 1;
  if (nextVersion < 1) throw new MechanismError('版本号计算失败', 500);
  const versionId = genId('mmv');

  await withTx(async (q) => {
    await q(
      `INSERT INTO mechanism_model_versions
         (id, model_id, version, status, execution_mode, runtime_id, runtime_config, hybrid_plan, change_summary, created_by)
       VALUES ($1,$2,$3,'draft',$4,$5,$6::jsonb,$9::jsonb,$7,$8)`,
      [
        versionId,
        modelId,
        nextVersion,
        base?.version.execution_mode ?? 'formula',
        base?.version.runtime_id ?? null,
        JSON.stringify(base?.version.runtime_config ?? {}),
        changeSummary ?? `基于 v${base?.version.version ?? 0} 新建`,
        actor?.id ?? null,
        JSON.stringify(base?.version.hybrid_plan ?? {}),
      ],
    );
    await q('UPDATE mechanism_models SET latest_version = $1, updated_at = now() WHERE id = $2', [nextVersion, modelId]);
    if (base) {
      for (const v of base.variables) {
        await q(
          `INSERT INTO mechanism_model_variables
             (id, version_id, direction, code, name, unit, dimension, data_type, required, default_value,
              min_value, max_value, enum_values, source_type, source_tag, tunable, description, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13::jsonb,$14,$15,$16,$17,$18)`,
          [
            genId('mmvar'),
            versionId,
            v.direction,
            v.code,
            v.name,
            v.unit,
            v.dimension,
            v.data_type,
            v.required,
            v.default_value === undefined ? null : JSON.stringify(v.default_value),
            v.min_value,
            v.max_value,
            JSON.stringify(v.enum_values ?? []),
            v.source_type,
            v.source_tag,
            v.tunable,
            v.description,
            v.sort_order,
          ],
        );
      }
      for (const f of base.formulas) {
        await q(
          `INSERT INTO mechanism_model_formulas
             (id, version_id, output_code, expression, expression_lang, unit, depends_on, description, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)`,
          [
            genId('mmf'),
            versionId,
            f.output_code,
            f.expression,
            f.expression_lang,
            f.unit,
            JSON.stringify(f.depends_on ?? []),
            f.description,
            f.sort_order,
          ],
        );
      }
    }
  });

  const created = await getVersion(modelId, versionId);
  if (!created) throw new MechanismError('版本创建失败', 500);
  return created;
}

export interface VariableInput {
  direction: VariableDirection;
  code: string;
  name: string;
  unit?: string | null;
  dimension?: string | null;
  data_type?: string;
  required?: boolean;
  default_value?: unknown;
  min_value?: number | null;
  max_value?: number | null;
  enum_values?: unknown[];
  source_type?: string | null;
  source_tag?: string | null;
  tunable?: boolean;
  description?: string | null;
  sort_order?: number;
}

export interface FormulaInput {
  output_code: string;
  expression: string;
  unit?: string | null;
  depends_on?: string[];
  description?: string | null;
  sort_order?: number;
}

export async function updateVersionDefinition(
  modelId: string,
  versionId: string,
  payload: {
    variables?: VariableInput[];
    formulas?: FormulaInput[];
    change_summary?: string;
    precision_spec?: Record<string, unknown>;
  },
  actor?: Actor | null,
): Promise<{ version: MechanismVersion; variables: MechanismVariable[]; formulas: MechanismFormula[] }> {
  await ensureMechanismSchema();
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  if (detail.version.status !== 'draft' && detail.version.status !== 'validated') {
    throw new MechanismError('仅草稿/已校验版本可编辑，请新建版本', 409);
  }

  const variables = payload.variables ?? detail.variables.map((v) => ({ ...v } as VariableInput));
  const formulas = payload.formulas ?? detail.formulas.map((f) => ({ ...f } as FormulaInput));
  validateVariableShapes(variables, formulas);

  await withTx(async (q) => {
    await q('DELETE FROM mechanism_model_formulas WHERE version_id = $1', [versionId]);
    await q('DELETE FROM mechanism_model_variables WHERE version_id = $1', [versionId]);
    for (const v of variables) {
      await q(
        `INSERT INTO mechanism_model_variables
           (id, version_id, direction, code, name, unit, dimension, data_type, required, default_value,
            min_value, max_value, enum_values, source_type, source_tag, tunable, description, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13::jsonb,$14,$15,$16,$17,$18)`,
        [
          genId('mmvar'),
          versionId,
          v.direction,
          v.code.trim(),
          v.name.trim(),
          v.unit ?? null,
          v.dimension ?? null,
          v.data_type ?? 'number',
          v.required ?? true,
          v.default_value === undefined ? null : JSON.stringify(v.default_value),
          v.min_value ?? null,
          v.max_value ?? null,
          JSON.stringify(v.enum_values ?? []),
          v.source_type ?? null,
          v.source_tag ?? null,
          Boolean(v.tunable),
          v.description ?? null,
          v.sort_order ?? 0,
        ],
      );
    }
    let order = 0;
    for (const f of formulas) {
      await q(
        `INSERT INTO mechanism_model_formulas
           (id, version_id, output_code, expression, expression_lang, unit, depends_on, description, sort_order)
         VALUES ($1,$2,$3,$4,'safe-arith',$5,$6::jsonb,$7,$8)`,
        [
          genId('mmf'),
          versionId,
          f.output_code.trim(),
          f.expression.trim(),
          f.unit ?? null,
          JSON.stringify(f.depends_on ?? []),
          f.description ?? null,
          f.sort_order ?? order++,
        ],
      );
    }
    await q(
      `UPDATE mechanism_model_versions
         SET status = 'draft', validation_result = '{}'::jsonb, change_summary = COALESCE($1, change_summary),
             precision_spec = COALESCE($2::jsonb, precision_spec), updated_at = now()
       WHERE id = $3`,
      [
        payload.change_summary ?? null,
        payload.precision_spec ? JSON.stringify(payload.precision_spec) : null,
        versionId,
      ],
    );
  });

  const updated = await getVersion(modelId, versionId);
  if (!updated) throw new MechanismError('版本更新失败', 500);
  return updated;
}

function validateVariableShapes(variables: VariableInput[], formulas: FormulaInput[]): void {
  const allowedDirections = new Set(['input', 'output', 'parameter', 'constant']);
  const codeSet = new Map<string, VariableInput>();
  for (const v of variables) {
    const code = String(v.code || '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(code)) {
      throw new MechanismError(`变量编码非法：${code || '(空)'}，需以字母/下划线开头，仅含字母数字下划线`);
    }
    if (!allowedDirections.has(v.direction)) {
      throw new MechanismError(`变量 ${code} 的方向非法：${v.direction}`);
    }
    if (codeSet.has(code)) {
      throw new MechanismError(`变量编码重复（输入/输出/参数需全局唯一）：${code}`);
    }
    if (!String(v.name || '').trim()) throw new MechanismError(`变量 ${code} 缺少中文名称`);
    codeSet.set(code, v);
  }
  for (const f of formulas) {
    const output = String(f.output_code || '').trim();
    if (!output) throw new MechanismError('公式缺少输出变量编码');
    if (!String(f.expression || '').trim()) throw new MechanismError(`输出 ${output} 的公式为空`);
  }
}

// ========== 校验 ==========

function variableDimension(v: MechanismVariable | VariableInput): string | null {
  return dimensionFromName(v.dimension) ?? dimensionOf(v.unit);
}

function staticLookup(variables: Array<MechanismVariable | VariableInput>): (name: string) => string | null {
  const map = new Map<string, string | null>();
  for (const v of variables) map.set(v.code, variableDimension(v));
  return (name: string) => (map.has(name) ? map.get(name) ?? null : null);
}

export async function validateVersion(
  modelId: string,
  versionId: string,
  actor?: Actor | null,
): Promise<{ ok: boolean; issues: ValidationIssue[]; dimension_summary: Record<string, string | null> }> {
  await ensureMechanismSchema();
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);

  const issues: ValidationIssue[] = [];
  const isHybrid = model.kind === 'hybrid' || detail.version.execution_mode === 'hybrid';
  const lookup = staticLookup(detail.variables);
  const dimensionSummary: Record<string, string | null> = {};

  const inputs = detail.variables.filter((v) => v.direction === 'input');
  const outputs = detail.variables.filter((v) => v.direction === 'output');
  if (outputs.length === 0) {
    issues.push({ level: 'error', code: 'NO_OUTPUT', message: '至少需要一个输出变量' });
  }
  if (inputs.length === 0) {
    issues.push({ level: 'warning', code: 'NO_INPUT', message: '当前版本没有任何输入变量' });
  }

  for (const v of detail.variables) {
    const field = `${v.direction}.${v.code}`;
    if (!v.unit && !v.dimension) {
      issues.push({ level: 'warning', code: 'NO_UNIT', field, message: `变量 ${v.code} 未声明单位/量纲，量纲校验将跳过` });
    } else {
      const dim = variableDimension(v);
      if (!dim) {
        issues.push({ level: 'warning', code: 'UNKNOWN_UNIT', field, message: `变量 ${v.code} 的单位「${v.unit ?? v.dimension}」无法识别` });
      }
      dimensionSummary[v.code] = dim;
    }
    if (v.min_value !== null && v.min_value !== undefined && v.max_value !== null && v.max_value !== undefined && v.min_value > v.max_value) {
      issues.push({ level: 'error', code: 'RANGE_INVALID', field, message: `变量 ${v.code} 的最小值大于最大值` });
    }
    if ((v.direction === 'parameter' || v.direction === 'constant') && v.default_value === null) {
      issues.push({ level: 'error', code: 'PARAM_NO_DEFAULT', field, message: `参数/常量 ${v.code} 缺少默认值` });
    }
    if (v.direction === 'input' && v.required && v.default_value !== null && v.data_type === 'enum') {
      issues.push({ level: 'warning', code: 'INPUT_DEFAULT', field, message: `必填输入 ${v.code} 配置了默认值，调用时仍会优先使用入参` });
    }
    if (v.data_type === 'enum' && v.enum_values.length === 0) {
      issues.push({ level: 'error', code: 'ENUM_EMPTY', field, message: `枚举变量 ${v.code} 未配置枚举值` });
    }
  }

  const formulaMap = new Map<string, MechanismFormula>();
  for (const f of detail.formulas) {
    if (formulaMap.has(f.output_code)) {
      issues.push({ level: 'error', code: 'DUP_FORMULA', field: f.output_code, message: `输出 ${f.output_code} 存在重复公式` });
    }
    formulaMap.set(f.output_code, f);
    const outputVar = outputs.find((v) => v.code === f.output_code);
    if (!outputVar) {
      issues.push({
        level: 'error',
        code: 'FORMULA_OUTPUT_UNKNOWN',
        field: f.output_code,
        message: `公式的输出变量 ${f.output_code} 未在变量表中声明为 output`,
      });
      continue;
    }
    if (f.expression_lang !== 'safe-arith') {
      issues.push({ level: 'error', code: 'LANG_UNSUPPORTED', field: f.output_code, message: `不支持的公式语言：${f.expression_lang}` });
      continue;
    }
    try {
      const ast = parseExpression(f.expression);
      for (const name of collectVariables(ast)) {
        if (Object.prototype.hasOwnProperty.call(CONSTANTS, name)) continue;
        if (!detail.variables.some((v) => v.code === name)) {
          issues.push({
            level: 'error',
            code: 'UNKNOWN_VARIABLE',
            field: f.output_code,
            message: `公式引用了未声明变量：${name}`,
          });
        }
      }
      const inferred = inferDimension(ast, lookup);
      dimensionSummary[`formula:${f.output_code}`] = inferred;
      const expected = variableDimension(outputVar);
      if (inferred && expected && inferred !== expected) {
        issues.push({
          level: 'error',
          code: 'UNIT_MISMATCH',
          field: f.output_code,
          message: `公式量纲与输出变量不一致：公式 ${inferred}，变量 ${expected}（${outputVar.unit ?? outputVar.dimension}）`,
        });
      }
      if (f.unit && outputVar.unit && !dimensionOf(f.unit)) {
        issues.push({ level: 'warning', code: 'FORMULA_UNIT_UNKNOWN', field: f.output_code, message: `公式单位无法识别：${f.unit}` });
      }
    } catch (e) {
      const err = e as FormulaError;
      issues.push({
        level: 'error',
        code: err.code ?? 'FORMULA_ERROR',
        field: f.output_code,
        message: `输出 ${f.output_code} 公式校验失败：${err.message}`,
      });
    }
  }

  for (const out of outputs) {
    if (!formulaMap.has(out.code) && out.default_value === null && !isHybrid) {
      issues.push({
        level: 'error',
        code: 'OUTPUT_NO_FORMULA',
        field: out.code,
        message: `输出变量 ${out.code} 既没有公式也没有默认值`,
      });
    }
  }

  if (isHybrid) {
    const planIssues = validateHybridPlan(detail.version.hybrid_plan);
    for (const message of planIssues) {
      issues.push({ level: 'error', code: 'HYBRID_PLAN_INVALID', message });
    }
    const plan = detail.version.hybrid_plan as Partial<HybridPlan>;
    const childId = String(plan?.mechanism?.model_id ?? '');
    if (childId) {
      if (childId === modelId) {
        issues.push({ level: 'error', code: 'HYBRID_SELF_REF', message: 'hybrid 模型的机理子步骤不能引用自身' });
      } else {
        const child = await getModel(childId);
        if (!child) {
          issues.push({ level: 'error', code: 'HYBRID_CHILD_NOT_FOUND', message: `机理子模型不存在：${childId}` });
        } else {
          if (child.kind === 'hybrid') {
            issues.push({ level: 'error', code: 'HYBRID_CHILD_NESTED', message: '机理子步骤必须引用普通机理模型，暂不支持嵌套 hybrid' });
          }
          const policy = plan?.mechanism?.version_policy ?? 'latest_published';
          if (policy === 'latest_published' && child.published_version === null) {
            issues.push({ level: 'error', code: 'HYBRID_CHILD_UNPUBLISHED', message: '机理子模型尚无已发布版本' });
          }
          if (policy === 'pinned' && plan?.mechanism?.version) {
            const exists = await queryDb(
              'SELECT id FROM mechanism_model_versions WHERE model_id = $1 AND version = $2',
              [childId, plan.mechanism.version],
            );
            if (exists.rows.length === 0) {
              issues.push({ level: 'error', code: 'HYBRID_CHILD_VERSION_MISSING', message: `机理子模型不存在版本 v${plan.mechanism.version}` });
            }
          }
        }
      }
    }
  }

  // 依赖环检测（依据公式中引用到的输出变量）
  const depGraph = new Map<string, Set<string>>();
  for (const f of detail.formulas) {
    const deps = new Set<string>();
    try {
      const ast = parseExpression(f.expression);
      for (const name of collectVariables(ast)) {
        if (outputs.some((o) => o.code === name)) deps.add(name);
      }
    } catch {
      // 解析错误已在上方记录
    }
    depGraph.set(f.output_code, deps);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cycleNodes: string[] = [];
  const dfs = (node: string): void => {
    if (visiting.has(node)) {
      cycleNodes.push(node);
      return;
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of depGraph.get(node) ?? []) dfs(dep);
    visiting.delete(node);
    visited.add(node);
  };
  for (const node of depGraph.keys()) dfs(node);
  if (cycleNodes.length > 0) {
    issues.push({
      level: 'error',
      code: 'DEPENDENCY_CYCLE',
      field: cycleNodes[0],
      message: `输出公式存在循环依赖：${Array.from(new Set(cycleNodes)).join(' → ')}`,
    });
  }

  const ok = issues.filter((i) => i.level === 'error').length === 0;
  const summary = {
    ok,
    issues,
    errors: issues.filter((i) => i.level === 'error').length,
    warnings: issues.filter((i) => i.level === 'warning').length,
    validated_at: new Date().toISOString(),
  };
  await queryDb(
    `UPDATE mechanism_model_versions
       SET validation_result = $1::jsonb,
           status = CASE WHEN $2::boolean AND status = 'draft' THEN 'validated' ELSE status END,
           updated_at = now()
     WHERE id = $3`,
    [JSON.stringify(summary), ok, versionId],
  );
  if (ok) {
    await queryDb(
      `UPDATE mechanism_models SET status = CASE WHEN status = 'draft' THEN 'validated' ELSE status END, updated_at = now()
       WHERE id = $1 AND status = 'draft'`,
      [modelId],
    );
  }
  return { ok, issues, dimension_summary: dimensionSummary };
}

// ========== 求值 ==========

interface ResolvedVarValues {
  values: Record<string, number>;
  params: Record<string, unknown>;
  warnings: string[];
}

function coerceNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  if (raw && typeof raw === 'object' && 'value' in (raw as Record<string, unknown>)) {
    return coerceNumber((raw as Record<string, unknown>).value);
  }
  return null;
}

function resolveVariableValues(
  variables: MechanismVariable[],
  inputs: Record<string, unknown>,
  paramsOverride: Record<string, unknown>,
  strictUnit: boolean,
): ResolvedVarValues {
  const values: Record<string, number> = {};
  const params: Record<string, unknown> = {};
  const warnings: string[] = [];

  for (const v of variables) {
    if (v.direction === 'output') continue;
    const isParam = v.direction === 'parameter' || v.direction === 'constant';
    let raw: unknown;
    let unitOverride: string | undefined;
    if (isParam) {
      raw = paramsOverride[v.code] !== undefined ? paramsOverride[v.code] : v.default_value;
      params[v.code] = raw ?? null;
    } else {
      raw = inputs[v.code] !== undefined ? inputs[v.code] : v.default_value;
    }

    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in (raw as Record<string, unknown>)) {
      const obj = raw as Record<string, unknown>;
      unitOverride = typeof obj.unit === 'string' ? obj.unit : undefined;
      raw = obj.value;
    }

    if (raw === undefined || raw === null || raw === '') {
      if (v.required && !isParam) {
        throw new MechanismError(`缺少必填输入变量：${v.code}（${v.name}）`);
      }
      continue;
    }

    if (v.data_type === 'string' || v.data_type === 'boolean' || v.data_type === 'enum') {
      if (v.data_type === 'enum' && v.enum_values.length > 0 && !v.enum_values.map(String).includes(String(raw))) {
        throw new MechanismError(`变量 ${v.code} 的值不在枚举范围内：${String(raw)}`);
      }
      // 非数值变量不参与公式计算；由公式引擎在引用时报错
      if (v.data_type === 'enum' || v.data_type === 'string' || v.data_type === 'boolean') {
        const asNum = coerceNumber(raw);
        if (asNum !== null) values[v.code] = asNum;
        continue;
      }
    }

    let num = coerceNumber(raw);
    if (num === null) throw new MechanismError(`变量 ${v.code}（${v.name}）的值不是数字`);
    if (unitOverride && v.unit && unitOverride !== v.unit) {
      const converted = convertValue(num, unitOverride, v.unit);
      if (converted === null) {
        const msg = `变量 ${v.code} 的单位 ${unitOverride} 与声明单位 ${v.unit} 不兼容`;
        if (strictUnit) throw new MechanismError(msg);
        warnings.push(msg);
      } else {
        num = converted;
      }
    }
    if (v.min_value !== null && v.min_value !== undefined && num < v.min_value) {
      throw new MechanismError(`变量 ${v.code} 的值 ${num} 小于下限 ${v.min_value}`);
    }
    if (v.max_value !== null && v.max_value !== undefined && num > v.max_value) {
      throw new MechanismError(`变量 ${v.code} 的值 ${num} 大于上限 ${v.max_value}`);
    }
    values[v.code] = num;
  }
  return { values, params, warnings };
}

function orderFormulaEvaluation(formulas: MechanismFormula[], variableCodes: Set<string>): MechanismFormula[] {
  const map = new Map<string, MechanismFormula>();
  for (const f of formulas) map.set(f.output_code, f);
  const ordered: MechanismFormula[] = [];
  const state = new Map<string, 0 | 1 | 2>();

  const visit = (code: string): void => {
    const st = state.get(code);
    if (st === 2) return;
    if (st === 1) throw new MechanismError(`公式存在循环依赖：${code}`);
    const f = map.get(code);
    if (!f) return;
    state.set(code, 1);
    let ast;
    try {
      ast = parseExpression(f.expression);
    } catch (e) {
      throw new MechanismError(`公式解析失败（${code}）：${e instanceof Error ? e.message : String(e)}`);
    }
    for (const name of collectVariables(ast)) {
      if (variableCodes.has(name)) visit(name);
    }
    state.set(code, 2);
    ordered.push(f);
  };
  for (const f of formulas) visit(f.output_code);
  return ordered;
}

export interface ExecuteResult {
  outputs: Record<string, unknown>;
  output_meta: Record<string, { unit: string | null; dimension: string | null }>;
  intermediate: Record<string, number>;
  unit_warnings: string[];
  /** hybrid 专有：降级状态与步骤轨迹 */
  hybrid?: {
    degraded: boolean;
    fallback_used: string | null;
    llm_model: string | null;
    hypothesis: Record<string, unknown> | null;
    steps: Array<Record<string, unknown>>;
  };
}

export function executeVersion(
  variables: MechanismVariable[],
  formulas: MechanismFormula[],
  inputs: Record<string, unknown>,
  paramsOverride: Record<string, unknown> = {},
  strictUnit = false,
): ExecuteResult {
  const { values, warnings } = resolveVariableValues(variables, inputs, paramsOverride, strictUnit);
  const outputVars = variables.filter((v) => v.direction === 'output');
  const variableCodes = new Set(variables.map((v) => v.code));
  const ordered = orderFormulaEvaluation(formulas, variableCodes);

  for (const f of ordered) {
    let result: number;
    try {
      const ast = parseExpression(f.expression);
      result = evaluateAst(ast, values);
    } catch (e) {
      const err = e as FormulaError;
      const prefix = err.code === 'UNKNOWN_VARIABLE' ? '公式变量缺失：' : '公式计算失败：';
      throw new MechanismError(`${prefix}${err.message}（输出 ${f.output_code}）`);
    }
    values[f.output_code] = result;
  }

  const outputs: Record<string, number> = {};
  const outputMeta: Record<string, { unit: string | null; dimension: string | null }> = {};
  for (const out of outputVars) {
    if (values[out.code] !== undefined) {
      outputs[out.code] = values[out.code];
    } else if (out.default_value !== null) {
      const n = coerceNumber(out.default_value);
      if (n !== null) outputs[out.code] = n;
    }
    outputMeta[out.code] = { unit: out.unit ?? null, dimension: variableDimension(out) };
  }

  return {
    outputs,
    output_meta: outputMeta,
    intermediate: { ...values },
    unit_warnings: warnings,
  };
}

/** 进程内调用：供 API / 工作流节点复用 */
export async function invokeModel(params: {
  modelId: string;
  versionPolicy?: 'latest_published' | 'pinned';
  version?: number;
  lineId?: string | null;
  /** 灰度分流上下文：租户/用户/请求特征（批次号、工况标签等） */
  tenantId?: string | null;
  userId?: string | null;
  requestTags?: Record<string, unknown> | null;
  inputs: Record<string, unknown>;
  params?: Record<string, unknown>;
  strictUnit?: boolean;
  source?: 'manual' | 'test' | 'workflow' | 'agent' | 'api' | 'schedule' | 'hybrid' | 'agent_tool' | 'policy';
  dataSourceId?: string | null;
  workflowId?: string | null;
  runId?: string | null;
  nodeId?: string | null;
  agentId?: string | null;
  actor?: Actor | null;
}): Promise<{
  result: ExecuteResult;
  model: MechanismModel;
  version: MechanismVersion;
  invocation_id: string;
}> {
  await ensureMechanismSchema();
  const model = await getModel(params.modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  if (!model.enabled) throw new MechanismError('模型已停用', 409);
  if (!isModelPublished(model)) throw new MechanismError('模型尚未发布，无法调用', 409);

  const version = await resolveVersionForInvocation(
    model,
    params.versionPolicy ?? 'latest_published',
    params.version,
    params.lineId,
    { lineId: params.lineId, tenantId: params.tenantId, userId: params.userId, tags: params.requestTags },
  );
  const detail = await getVersion(model.id, version.id);
  if (!detail) throw new MechanismError('版本不存在', 404);

  const source = params.source ?? 'manual';
  const started = Date.now();
  const invocationId = genId('mminv');
  const inputs = params.inputs ?? {};
  const paramsOverride = params.params ?? {};
  try {
    const runtimeExecution =
      version.execution_mode === 'runtime'
        ? await executeRuntimeVersion({
            modelCode: model.code,
            version,
            variables: detail.variables,
            inputs,
            params: paramsOverride,
          })
        : null;
    const hybridExecution =
      version.execution_mode === 'hybrid' || model.kind === 'hybrid'
        ? await executeHybridVersion({
            invocationId,
            model: { id: model.id, code: model.code },
            version,
            inputs,
            params: paramsOverride,
            runMechanism: async (p) => {
              const child = await getModel(p.modelId);
              if (!child) throw new MechanismError(`机理子模型不存在：${p.modelId}`, 404);
              if (child.kind === 'hybrid') throw new MechanismError('不支持嵌套 hybrid 模型', 400);
              const r = await invokeModel({
                modelId: p.modelId,
                versionPolicy: p.versionPolicy,
                version: p.version,
                inputs: p.inputs,
                params: p.params,
                strictUnit: p.strictUnit,
                source: 'hybrid',
                lineId: params.lineId,
                tenantId: params.tenantId,
                userId: params.userId,
                requestTags: params.requestTags,
                workflowId: params.workflowId,
                runId: params.runId,
                nodeId: params.nodeId,
                agentId: params.agentId,
                actor: params.actor,
              });
              return {
                outputs: r.result.outputs,
                output_meta: r.result.output_meta,
                intermediate: r.result.intermediate,
                unit_warnings: r.result.unit_warnings,
                version: { id: r.version.id, version: r.version.version },
                invocation_id: r.invocation_id,
              };
            },
          })
        : null;
    const result: ExecuteResult = hybridExecution
      ? {
          outputs: hybridExecution.outputs,
          output_meta: hybridExecution.output_meta,
          intermediate: hybridExecution.intermediate,
          unit_warnings: hybridExecution.unit_warnings,
          hybrid: {
            degraded: hybridExecution.degraded,
            fallback_used: hybridExecution.fallback_used,
            llm_model: hybridExecution.llm_model,
            hypothesis: hybridExecution.hypothesis,
            steps: hybridExecution.steps as unknown as Array<Record<string, unknown>>,
          },
        }
      : runtimeExecution
        ? runtimeExecution.result
        : executeVersion(detail.variables, detail.formulas, inputs, paramsOverride, Boolean(params.strictUnit));
    await recordInvocation({
      id: invocationId,
      model,
      version,
      source,
      inputs,
      params: paramsOverride,
      outputs: result.outputs,
      warnings: result.unit_warnings,
      status: 'success',
      latencyMs: runtimeExecution ? runtimeExecution.meta.latencyMs : Date.now() - started,
      runtimeType: runtimeExecution?.meta.runtimeType ?? (version.execution_mode === 'runtime' ? 'runtime' : version.execution_mode === 'hybrid' ? 'hybrid' : 'formula'),
      httpStatus: runtimeExecution?.meta.httpStatus ?? null,
      errorCode: null,
      rawResponse: runtimeExecution?.meta.rawResponse ?? null,
      attempts: runtimeExecution?.meta.attempts ?? 1,
      lineId: params.lineId ?? null,
      dataSourceId: params.dataSourceId ?? null,
      workflowId: params.workflowId ?? null,
      runId: params.runId ?? null,
      nodeId: params.nodeId ?? null,
      agentId: params.agentId ?? null,
      actor: params.actor ?? null,
    });
    return { result, model, version, invocation_id: invocationId };
  } catch (e) {
    const runtimeMeta = version.execution_mode === 'runtime' ? runtimeErrorMeta(e, Date.now() - started) : null;
    await recordInvocation({
      id: invocationId,
      model,
      version,
      source,
      inputs,
      params: paramsOverride,
      outputs: {},
      warnings: [],
      status: runtimeMeta?.errorCode === 'TIMEOUT' ? 'timeout' : 'failed',
      errorType: runtimeMeta ? runtimeMeta.errorCode ?? 'EXECUTION' : e instanceof FormulaError ? e.code : 'EXECUTION',
      errorMessage: e instanceof Error ? e.message : String(e),
      latencyMs: runtimeMeta?.latencyMs ?? Date.now() - started,
      runtimeType: runtimeMeta?.runtimeType ?? (version.execution_mode === 'runtime' ? 'runtime' : version.execution_mode === 'hybrid' ? 'hybrid' : 'formula'),
      httpStatus: runtimeMeta?.httpStatus ?? null,
      errorCode: runtimeMeta?.errorCode ?? null,
      rawResponse: runtimeMeta?.rawResponse ?? null,
      attempts: runtimeMeta?.attempts ?? 1,
      lineId: params.lineId ?? null,
      dataSourceId: params.dataSourceId ?? null,
      workflowId: params.workflowId ?? null,
      runId: params.runId ?? null,
      nodeId: params.nodeId ?? null,
      agentId: params.agentId ?? null,
      actor: params.actor ?? null,
    });
    if (runtimeMeta) throw toReadableRuntimeError(e);
    throw e;
  }
}

/** 试算：允许草稿版本，仍写入调用记录（source='test'） */
export async function testVersion(
  modelId: string,
  versionId: string,
  inputs: Record<string, unknown>,
  params: Record<string, unknown>,
  strictUnit = false,
  actor?: Actor | null,
  dataSourceId?: string | null,
): Promise<{
  result: ExecuteResult;
  invocation_id: string;
  version: MechanismVersion;
}> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);

  const started = Date.now();
  const invocationId = genId('mminv');
  try {
    const runtimeExecution =
      detail.version.execution_mode === 'runtime'
        ? await executeRuntimeVersion({
            modelCode: model.code,
            version: detail.version,
            variables: detail.variables,
            inputs,
            params,
          })
        : null;
    const hybridExecution =
      detail.version.execution_mode === 'hybrid' || model.kind === 'hybrid'
        ? await executeHybridVersion({
            invocationId,
            model: { id: model.id, code: model.code },
            version: detail.version,
            inputs,
            params,
            runMechanism: async (p) => {
              const child = await getModel(p.modelId);
              if (!child) throw new MechanismError(`机理子模型不存在：${p.modelId}`, 404);
              if (child.kind === 'hybrid') throw new MechanismError('不支持嵌套 hybrid 模型', 400);
              const r = await invokeModel({
                modelId: p.modelId,
                versionPolicy: p.versionPolicy,
                version: p.version,
                inputs: p.inputs,
                params: p.params,
                strictUnit: p.strictUnit,
                source: 'hybrid',
                actor: actor ?? null,
              });
              return {
                outputs: r.result.outputs,
                output_meta: r.result.output_meta,
                intermediate: r.result.intermediate,
                unit_warnings: r.result.unit_warnings,
                version: { id: r.version.id, version: r.version.version },
                invocation_id: r.invocation_id,
              };
            },
          })
        : null;
    const result: ExecuteResult = hybridExecution
      ? {
          outputs: hybridExecution.outputs,
          output_meta: hybridExecution.output_meta,
          intermediate: hybridExecution.intermediate,
          unit_warnings: hybridExecution.unit_warnings,
          hybrid: {
            degraded: hybridExecution.degraded,
            fallback_used: hybridExecution.fallback_used,
            llm_model: hybridExecution.llm_model,
            hypothesis: hybridExecution.hypothesis,
            steps: hybridExecution.steps as unknown as Array<Record<string, unknown>>,
          },
        }
      : runtimeExecution
        ? runtimeExecution.result
        : executeVersion(detail.variables, detail.formulas, inputs, params, strictUnit);
    await recordInvocation({
      id: invocationId,
      model,
      version: detail.version,
      source: 'test',
      inputs,
      params,
      outputs: result.outputs,
      warnings: result.unit_warnings,
      status: 'success',
      latencyMs: runtimeExecution ? runtimeExecution.meta.latencyMs : Date.now() - started,
      runtimeType: runtimeExecution?.meta.runtimeType ?? (detail.version.execution_mode === 'runtime' ? 'runtime' : detail.version.execution_mode === 'hybrid' ? 'hybrid' : 'formula'),
      httpStatus: runtimeExecution?.meta.httpStatus ?? null,
      errorCode: null,
      rawResponse: runtimeExecution?.meta.rawResponse ?? null,
      attempts: runtimeExecution?.meta.attempts ?? 1,
      lineId: null,
      dataSourceId: dataSourceId ?? null,
      workflowId: null,
      runId: null,
      nodeId: null,
      agentId: null,
      actor: actor ?? null,
    });
    return { result, invocation_id: invocationId, version: detail.version };
  } catch (e) {
    const runtimeMeta = detail.version.execution_mode === 'runtime' ? runtimeErrorMeta(e, Date.now() - started) : null;
    await recordInvocation({
      id: invocationId,
      model,
      version: detail.version,
      source: 'test',
      inputs,
      params,
      outputs: {},
      warnings: [],
      status: runtimeMeta?.errorCode === 'TIMEOUT' ? 'timeout' : e instanceof MechanismError ? 'invalid_input' : 'failed',
      errorType: runtimeMeta ? runtimeMeta.errorCode ?? 'EXECUTION' : e instanceof FormulaError ? e.code : 'EXECUTION',
      errorMessage: e instanceof Error ? e.message : String(e),
      latencyMs: runtimeMeta?.latencyMs ?? Date.now() - started,
      runtimeType: runtimeMeta?.runtimeType ?? (detail.version.execution_mode === 'runtime' ? 'runtime' : detail.version.execution_mode === 'hybrid' ? 'hybrid' : 'formula'),
      httpStatus: runtimeMeta?.httpStatus ?? null,
      errorCode: runtimeMeta?.errorCode ?? null,
      rawResponse: runtimeMeta?.rawResponse ?? null,
      attempts: runtimeMeta?.attempts ?? 1,
      lineId: null,
      dataSourceId: dataSourceId ?? null,
      workflowId: null,
      runId: null,
      nodeId: null,
      agentId: null,
      actor: actor ?? null,
    });
    if (runtimeMeta) throw toReadableRuntimeError(e);
    throw e;
  }
}

export async function resolveVersionForInvocation(
  model: MechanismModel,
  policy: 'latest_published' | 'pinned',
  pinnedVersion: number | undefined,
  lineId?: string | null,
  ctx?: GrayRequestContext,
): Promise<MechanismVersion> {
  const versions = await listVersions(model.id);
  const published = versions.filter((v) => v.status === 'published');
  if (published.length === 0) throw new MechanismError('模型没有已发布版本', 409);

  if (policy === 'pinned') {
    if (pinnedVersion === undefined || pinnedVersion === null) {
      throw new MechanismError('pinned 策略必须指定版本号');
    }
    const v = versions.find((x) => x.version === pinnedVersion);
    if (!v) throw new MechanismError(`版本不存在：v${pinnedVersion}`, 404);
    if (v.status !== 'published') throw new MechanismError(`版本 v${pinnedVersion} 不是已发布状态`, 409);
    return v;
  }

  // 产线显式绑定优先（用于“回滚到指定版本”这类按产线切换）
  if (lineId) {
    const { rows } = await queryDb<{ version_id?: string | null }>(
      `SELECT version_id FROM mechanism_model_bindings
        WHERE model_id = $1 AND line_id = $2 AND enabled = true AND version_id IS NOT NULL
          AND (effective_from IS NULL OR effective_from <= now())
          AND (effective_to IS NULL OR effective_to >= now())
        ORDER BY updated_at DESC LIMIT 1`,
      [model.id, lineId],
    );
    const boundId = rows[0]?.version_id ? String(rows[0].version_id) : null;
    if (boundId) {
      const bound = published.find((v) => v.id === boundId);
      if (bound) return bound;
    }
  }

  // 灰度命中判断：白名单（租户/用户/产线/请求特征）优先，其次多维百分比并集
  const gray = published.find((v) => Object.keys(v.gray_config).length > 0 && Number(v.gray_config.enabled) === 1);
  if (gray) {
    const match = matchGrayConfig(
      normalizeGrayConfig(gray.gray_config),
      { lineId, tenantId: ctx?.tenantId, userId: ctx?.userId, tags: ctx?.tags },
      model.id,
    );
    if (match.hit) return gray;
    // 未命中灰度：回到非灰度的全量基线版本，避免灰度版本同时承担 100% 流量
    const baseline = published
      .filter((v) => v.id !== gray.id)
      .sort((a, b) => b.version - a.version)[0];
    if (baseline) return baseline;
  }

  // 默认回到模型当前指向的已发布版本（回滚后可立刻生效），找不到再取最高版本
  if (model.published_version !== null && model.published_version !== undefined) {
    const preferred = published.find((v) => v.version === Number(model.published_version));
    if (preferred) return preferred;
  }
  const latest = published.sort((a, b) => b.version - a.version)[0];
  return latest;
}

interface RecordInvocationParams {
  id: string;
  model: MechanismModel;
  version: MechanismVersion;
  source: string;
  inputs: Record<string, unknown>;
  params: Record<string, unknown>;
  outputs: Record<string, unknown>;
  warnings: string[];
  status: 'success' | 'failed' | 'invalid_input' | 'timeout';
  errorType?: string;
  errorMessage?: string;
  latencyMs: number;
  runtimeType?: string | null;
  httpStatus?: number | null;
  errorCode?: string | null;
  rawResponse?: string | null;
  attempts?: number | null;
  lineId?: string | null;
  dataSourceId?: string | null;
  workflowId: string | null;
  runId: string | null;
  nodeId: string | null;
  agentId: string | null;
  actor: Actor | null;
}

async function recordInvocation(p: RecordInvocationParams): Promise<void> {
  try {
    await queryDb(
      `INSERT INTO mechanism_model_invocations
         (id, model_id, version_id, model_code, version, source, workflow_id, run_id, node_id, agent_id,
          user_id, team_id, inputs, params_snapshot, outputs, unit_warnings, status, error_type, error_message,
          latency_ms, runtime_type, http_status, error_code, raw_response, attempts, line_id, data_source_id, trace_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18,$19,
               $20,$21,$22,$23,$24,$25,$26,$27,$28)`,
      [
        p.id,
        p.model.id,
        p.version.id,
        p.model.code,
        p.version.version,
        p.source,
        p.workflowId,
        p.runId,
        p.nodeId,
        p.agentId,
        p.actor?.id ?? null,
        null,
        JSON.stringify(p.inputs),
        JSON.stringify(p.params),
        JSON.stringify(p.outputs),
        JSON.stringify(p.warnings),
        p.status,
        p.errorType ?? null,
        p.errorMessage ?? null,
        p.latencyMs,
        p.runtimeType ?? null,
        p.httpStatus ?? null,
        p.errorCode ?? null,
        p.rawResponse ?? null,
        p.attempts ?? null,
        p.lineId ?? null,
        p.dataSourceId ?? null,
        p.runId ?? p.id,
      ],
    );
    // 逐条超阈计数：写入期按 drift 阈值判定，同一 (invocation, output) 最多计 1 次
    const overThresholdCounts =
      p.status === 'success'
        ? await computeInvocationOverThreshold(p.model.id, p.version.version, p.outputs)
        : null;
    await bumpInvocationDaily({
      modelId: p.model.id,
      versionId: p.version.id,
      lineId: p.lineId ?? null,
      latencyMs: p.latencyMs,
      success: p.status === 'success',
      timeout: p.status === 'timeout',
      outputs: p.outputs,
      overThresholdCounts,
    });
  } catch (e) {
    console.warn('[mechanism] 调用记录写入失败：', e instanceof Error ? e.message : String(e));
  }
}

// ========== 发布 / 下架 / 灰度 ==========

export async function publishVersion(
  modelId: string,
  versionId: string,
  opts: { effectiveAt?: string; gray?: Record<string, unknown> },
  actor?: Actor | null,
): Promise<MechanismVersion> {
  await ensureMechanismSchema();
  const validation = await validateVersion(modelId, versionId, actor);
  if (!validation.ok) {
    throw new MechanismError(
      `校验未通过，无法发布：${validation.issues.filter((i) => i.level === 'error').map((i) => i.message).join('；')}`,
      400,
      validation.issues,
    );
  }
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);

  // 发布时可携带灰度配置：统一归一化后再落库，避免线上出现两套字段格式
  const grayPayload: Record<string, unknown> = opts.gray
    ? serializeGrayConfig(normalizeGrayConfig(opts.gray))
    : {};
  const grayEnabled = Number(grayPayload.enabled ?? 0) === 1;

  await withTx(async (q) => {
    // 同一模型只允许一个灰度版本，发布新版本时清空其它版本的灰度配置
    await q(
      `UPDATE mechanism_model_versions SET gray_config = '{}'::jsonb
       WHERE model_id = $1 AND id <> $2`,
      [modelId, versionId],
    );
    await q(
      `UPDATE mechanism_model_versions
         SET status = 'published', published_at = COALESCE($1::timestamptz, now()), published_by = $2,
             gray_config = $3::jsonb, offline_at = NULL, updated_at = now()
       WHERE id = $4`,
      [
        opts.effectiveAt ?? null,
        actor?.id ?? null,
        JSON.stringify(grayPayload),
        versionId,
      ],
    );
    await q(
      `UPDATE mechanism_models
         SET status = 'published', published_version = $1,
             gray_version = CASE WHEN $2::boolean THEN $4::integer ELSE NULL::integer END,
             published_at = COALESCE(published_at, now()), offline_at = NULL, updated_at = now()
       WHERE id = $3`,
      [
        detail.version.version,
        grayEnabled,
        modelId,
        detail.version.version,
      ],
    );
    await q(
      `UPDATE model_registry SET status = 'published', updated_at = now()
       WHERE source_ref = $1 AND kind IN ('mechanism','hybrid')`,
      [modelId],
    );
  });

  const updated = await getVersion(modelId, versionId);
  if (!updated) throw new MechanismError('发布后版本查询失败', 500);
  void syncMechanismTools().catch((e) => {
    console.warn('[mechanism] Agent 工具注册同步失败：', e instanceof Error ? e.message : String(e));
  });
  return updated.version;
}

export async function offlineVersion(
  modelId: string,
  versionId: string,
  actor?: Actor | null,
): Promise<MechanismVersion> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);

  await withTx(async (q) => {
    await q(
      `UPDATE mechanism_model_versions SET status = 'offline', offline_at = now(), updated_at = now() WHERE id = $1`,
      [versionId],
    );
    const { rows } = await q(
      `SELECT version FROM mechanism_model_versions
       WHERE model_id = $1 AND status = 'published' AND version <> $2
       ORDER BY version DESC LIMIT 1`,
      [modelId, detail.version.version],
    );
    const fallback = rows[0] ? Number((rows[0] as Record<string, unknown>).version) : null;
    await q(
      `UPDATE mechanism_models
         SET published_version = $1,
             gray_version = CASE WHEN gray_version = $2 THEN NULL ELSE gray_version END,
             status = CASE WHEN $1::integer IS NULL THEN 'offline' ELSE 'published' END,
             updated_at = now()
       WHERE id = $3`,
      [fallback, detail.version.version, modelId],
    );
    if (fallback === null) {
      await q(
        `UPDATE model_registry SET status = 'offline', updated_at = now()
         WHERE source_ref = $1 AND kind IN ('mechanism','hybrid')`,
        [modelId],
      );
    }
  });

  const updated = await getVersion(modelId, versionId);
  if (!updated) throw new MechanismError('下架后版本查询失败', 500);
  void syncMechanismTools().catch((e) => {
    console.warn('[mechanism] Agent 工具注册同步失败：', e instanceof Error ? e.message : String(e));
  });
  return updated.version;
}

export async function setGrayConfig(
  modelId: string,
  versionId: string,
  gray: Record<string, unknown>,
  actor?: Actor | null,
): Promise<MechanismVersion> {
  await ensureMechanismSchema();
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);
  if (detail.version.status !== 'published') {
    throw new MechanismError('只有已发布版本可设置灰度', 409);
  }
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);

  const normalized = normalizeGrayConfig(gray);
  const percentFields: Array<[string, number]> = [
    ['percent', normalized.percent],
    ['line_percent', normalized.linePercent],
    ['tenant_percent', normalized.tenantPercent],
    ['user_percent', normalized.userPercent],
    ['tag_percent', normalized.tagPercent],
  ];
  for (const [field, value] of percentFields) {
    if (value < 0 || value > 100) throw new MechanismError(`灰度比例 ${field} 必须在 0~100 之间`);
  }
  const enabled = normalized.enabled;
  if (!enabled) {
    await queryDb(
      `UPDATE mechanism_model_versions SET gray_config = '{}'::jsonb, updated_at = now() WHERE id = $1`,
      [versionId],
    );
    await queryDb(
      `UPDATE mechanism_models SET gray_version = NULL, updated_at = now() WHERE id = $1`,
      [modelId],
    );
  } else {
    await withTx(async (q) => {
      await q(
        `UPDATE mechanism_model_versions SET gray_config = $1::jsonb, updated_at = now() WHERE id = $2`,
        [JSON.stringify(serializeGrayConfig(normalized)), versionId],
      );
      await q(
        `UPDATE mechanism_models SET gray_version = $1, updated_at = now() WHERE id = $2`,
        [detail.version.version, modelId],
      );
    });
  }
  const updated = await getVersion(modelId, versionId);
  if (!updated) throw new MechanismError('灰度设置后版本查询失败', 500);
  return updated.version;
}

// ========== 执行方式绑定 / 灰度提升与回滚 ==========

export async function updateVersionRuntime(
  modelId: string,
  versionId: string,
  input: { execution_mode?: string; runtime_id?: string | null; runtime_config?: Record<string, unknown> },
  actor?: Actor | null,
): Promise<MechanismVersion> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);
  if (!['draft', 'validated'].includes(detail.version.status)) {
    throw new MechanismError('只有草稿/已验证版本可切换执行方式，已发布版本请新建版本后再切换', 409);
  }

  const mode = String(input.execution_mode ?? detail.version.execution_mode ?? 'formula');
  if (!['formula', 'runtime'].includes(mode)) throw new MechanismError('execution_mode 只能是 formula 或 runtime');
  let runtimeId: string | null = null;
  if (mode === 'runtime') {
    runtimeId = input.runtime_id ?? detail.version.runtime_id ?? null;
    if (!runtimeId) throw new MechanismError('切换到外部 runtime 时必须选择运行服务');
    const { rows } = await queryDb('SELECT id, type FROM mechanism_runtimes WHERE id = $1', [runtimeId]);
    if (!rows[0]) throw new MechanismError(`运行服务不存在：${runtimeId}`, 404);
  }
  const runtimeConfig = input.runtime_config ?? detail.version.runtime_config ?? {};

  await queryDb(
    `UPDATE mechanism_model_versions
       SET execution_mode = $1, runtime_id = $2, runtime_config = $3::jsonb, updated_at = now()
     WHERE id = $4`,
    [mode, runtimeId, JSON.stringify(runtimeConfig), versionId],
  );
  const updated = await getVersion(modelId, versionId);
  if (!updated) throw new MechanismError('执行方式更新后版本查询失败', 500);
  return updated.version;
}

/** 保存/更新 hybrid 编排描述（仅 hybrid 模型的草稿/已验证版本） */
export async function updateVersionHybridPlan(
  modelId: string,
  versionId: string,
  plan: Record<string, unknown>,
  actor?: Actor | null,
): Promise<MechanismVersion> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  if (model.kind !== 'hybrid') throw new MechanismError('只有 kind=hybrid 的模型可配置组合编排', 409);
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);
  if (!['draft', 'validated'].includes(detail.version.status)) {
    throw new MechanismError('只有草稿/已验证版本可修改编排，已发布版本请新建版本', 409);
  }
  const issues = validateHybridPlan(plan);
  if (issues.length > 0) throw new MechanismError(`编排描述不合法：${issues.join('；')}`, 400);
  const childId = String((plan.mechanism as Record<string, unknown> | undefined)?.model_id ?? '');
  if (childId === modelId) throw new MechanismError('机理子步骤不能引用自身', 400);
  if (childId) {
    const child = await getModel(childId);
    if (!child) throw new MechanismError(`机理子模型不存在：${childId}`, 404);
    if (child.kind === 'hybrid') throw new MechanismError('暂不支持嵌套 hybrid 模型', 400);
  }
  await queryDb(
    `UPDATE mechanism_model_versions
       SET execution_mode = 'hybrid', hybrid_plan = $1::jsonb, updated_at = now()
     WHERE id = $2`,
    [JSON.stringify(plan), versionId],
  );
  const updated = await getVersion(modelId, versionId);
  if (!updated) throw new MechanismError('编排更新后版本查询失败', 500);
  return updated.version;
}

/** 灰度提升为全量：清空灰度，模型指向该版本 */
export async function promoteVersion(
  modelId: string,
  versionId: string,
  actor?: Actor | null,
): Promise<{ model: MechanismModel; version: MechanismVersion }> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);
  if (detail.version.status !== 'published') throw new MechanismError('只有已发布版本可提升为全量', 409);

  await withTx(async (q) => {
    await q(
      `UPDATE mechanism_model_versions SET gray_config = '{}'::jsonb, updated_at = now()
       WHERE model_id = $1 AND status = 'published'`,
      [modelId],
    );
    await q(
      `UPDATE mechanism_models
         SET status = 'published', published_version = $1, gray_version = NULL, updated_at = now()
       WHERE id = $2`,
      [detail.version.version, modelId],
    );
    await q(
      `UPDATE model_registry SET status = 'published', updated_at = now()
       WHERE source_ref = $1 AND kind IN ('mechanism','hybrid')`,
      [modelId],
    );
  });

  const updatedModel = await getModel(modelId);
  const updatedVersion = await getVersion(modelId, versionId);
  if (!updatedModel || !updatedVersion) throw new MechanismError('提升后查询失败', 500);
  return { model: updatedModel, version: updatedVersion.version };
}

/** 回滚：全量切回指定已发布版本；或按产线绑定切回（opts.line_id） */
export async function rollbackVersion(
  modelId: string,
  versionId: string,
  opts: { line_id?: string | null; reason?: string | null } = {},
  actor?: Actor | null,
): Promise<{ model: MechanismModel; version: MechanismVersion; scope: 'all' | 'line'; line_id: string | null }> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  const detail = await getVersion(modelId, versionId);
  if (!detail) throw new MechanismError('版本不存在', 404);
  if (detail.version.status !== 'published') throw new MechanismError('只能回滚到已发布版本', 409);

  const lineId = opts.line_id ?? null;
  if (lineId) {
    const { rows } = await queryDb('SELECT id FROM steel_lines WHERE id = $1', [lineId]);
    if (!rows[0]) throw new MechanismError(`产线不存在：${lineId}`);
    await queryDb(
      `INSERT INTO mechanism_model_bindings (id, model_id, version_id, line_id, role, enabled, created_by)
       VALUES ($1,$2,$3,$4,'primary',true,$5)
       ON CONFLICT (model_id, line_id, role)
       DO UPDATE SET version_id = EXCLUDED.version_id, enabled = true, updated_at = now()`,
      [genId('mmbind'), modelId, versionId, lineId, actor?.id ?? null],
    );
  } else {
    await withTx(async (q) => {
      await q(
        `UPDATE mechanism_model_versions SET gray_config = '{}'::jsonb, updated_at = now()
         WHERE model_id = $1 AND status = 'published'`,
        [modelId],
      );
      await q(
        `UPDATE mechanism_models
           SET status = 'published', published_version = $1, gray_version = NULL, updated_at = now()
         WHERE id = $2`,
        [detail.version.version, modelId],
      );
      // 全量回滚：停用指向其它版本的产线绑定，避免绑定覆盖全量设置
      await q(
        `UPDATE mechanism_model_bindings SET enabled = false, updated_at = now()
         WHERE model_id = $1 AND version_id IS NOT NULL AND version_id <> $2`,
        [modelId, versionId],
      );
      await q(
        `UPDATE model_registry SET status = 'published', updated_at = now()
         WHERE source_ref = $1 AND kind IN ('mechanism','hybrid')`,
        [modelId],
      );
    });
  }

  const updatedModel = await getModel(modelId);
  const updatedVersion = await getVersion(modelId, versionId);
  if (!updatedModel || !updatedVersion) throw new MechanismError('回滚后查询失败', 500);
  return {
    model: updatedModel,
    version: updatedVersion.version,
    scope: lineId ? 'line' : 'all',
    line_id: lineId,
  };
}

/** 灰度观测指标：按版本/产线统计调用量、错误率、P50/P95 与基准版本输出偏差 */
export async function getGrayMetrics(
  modelId: string,
  opts: {
    days?: number;
    lineId?: string | null;
    baselineVersion?: number | null;
    grayVersion?: number | null;
    thresholdPercent?: number;
  } = {},
): Promise<Record<string, unknown>> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);

  const days = Math.min(90, Math.max(1, Number(opts.days ?? 7)));
  const args: unknown[] = [modelId, days];
  let where = 'd.model_id = $1 AND d.day >= CURRENT_DATE - make_interval(days => $2)';
  if (opts.lineId) {
    args.push(opts.lineId);
    where += ` AND d.line_id = $${args.length}`;
  }
  // 只读汇总表：调用量/错误率/P50/P95/输出均值均来自 mechanism_invocation_daily
  const { rows } = await queryDb(
    `SELECT d.version_id, v.version, d.line_id, d.day, d.calls, d.errors, d.timeouts,
            d.latency_sum, d.latency_max, d.latency_buckets, d.output_sums, d.output_counts,
            d.over_threshold_counts, d.over_threshold_mode
       FROM mechanism_invocation_daily d
       LEFT JOIN mechanism_model_versions v ON v.id = d.version_id
      WHERE ${where}
      ORDER BY d.day DESC`,
    args,
  );

  const grayVersion = opts.grayVersion ?? model.gray_version ?? null;
  let baselineVersion = opts.baselineVersion ?? model.published_version ?? null;
  if (grayVersion !== null && baselineVersion === grayVersion) {
    const { rows: publishedRows } = await queryDb<{ version: number }>(
      `SELECT version FROM mechanism_model_versions
        WHERE model_id = $1 AND status = 'published' AND version <> $2
        ORDER BY version DESC LIMIT 1`,
      [modelId, grayVersion],
    );
    baselineVersion = publishedRows[0] ? Number(publishedRows[0].version) : null;
  }

  const metrics = computeGrayMetricsFromDaily(rows as DailyMetricRow[], {
    grayVersion,
    baselineVersion,
    thresholdPercent: opts.thresholdPercent,
  });

  return {
    model_id: modelId,
    window_days: days,
    line_id: opts.lineId ?? null,
    ...metrics,
  };
}

// ========== 版本对比（结构化） ==========

export async function diffVersions(
  modelId: string,
  versionId: string,
  againstVersionId: string,
): Promise<Record<string, unknown>> {
  const left = await getVersion(modelId, versionId);
  const right = await getVersion(modelId, againstVersionId);
  if (!left || !right) throw new MechanismError('版本不存在', 404);
  return computeVersionDiff(
    { version: left.version, variables: left.variables, formulas: left.formulas },
    { version: right.version, variables: right.variables, formulas: right.formulas },
  );
}

// ========== 调用记录 ==========

export async function listInvocations(modelId: string, params: {
  source?: string;
  status?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}): Promise<{ list: Array<Record<string, unknown>>; total: number; page: number; page_size: number }> {
  await ensureMechanismSchema();
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
  const where: string[] = ['model_id = $1'];
  const args: unknown[] = [modelId];
  if (params.source) {
    args.push(params.source);
    where.push(`source = $${args.length}`);
  }
  if (params.status) {
    args.push(params.status);
    where.push(`status = $${args.length}`);
  }
  if (params.from) {
    args.push(params.from);
    where.push(`created_at >= $${args.length}::timestamptz`);
  }
  if (params.to) {
    args.push(params.to);
    where.push(`created_at <= $${args.length}::timestamptz`);
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const { rows: countRows } = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM mechanism_model_invocations ${whereSql}`,
    args,
  );
  const total = Number(countRows[0]?.count ?? 0);
  args.push(pageSize, (page - 1) * pageSize);
  const { rows } = await queryDb(
    `SELECT * FROM mechanism_model_invocations ${whereSql}
     ORDER BY created_at DESC LIMIT $${args.length - 1} OFFSET $${args.length}`,
    args,
  );
  return { list: rows as Array<Record<string, unknown>>, total, page, page_size: pageSize };
}

export async function getInvocation(modelId: string, invocationId: string): Promise<Record<string, unknown> | null> {
  await ensureMechanismSchema();
  const { rows } = await queryDb(
    'SELECT * FROM mechanism_model_invocations WHERE id = $1 AND model_id = $2',
    [invocationId, modelId],
  );
  const row = (rows[0] as Record<string, unknown> | undefined) ?? null;
  if (!row) return null;
  if (String(row.runtime_type ?? '') === 'hybrid') {
    row.steps = await listHybridSteps(invocationId);
  }
  return row;
}

// ========== 产线绑定 ==========

export async function listBindings(modelId: string): Promise<Array<Record<string, unknown>>> {
  await ensureMechanismSchema();
  const { rows } = await queryDb(
    `SELECT b.*, l.name AS line_name, l.code AS line_code FROM mechanism_model_bindings b
     LEFT JOIN steel_lines l ON l.id = b.line_id WHERE b.model_id = $1 ORDER BY b.created_at`,
    [modelId],
  );
  return rows as Array<Record<string, unknown>>;
}

export async function createBinding(
  modelId: string,
  input: { line_id: string; version_id?: string | null; role?: string; effective_from?: string; effective_to?: string },
  actor?: Actor | null,
): Promise<Record<string, unknown>> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  const { rows: lineRows } = await queryDb('SELECT id FROM steel_lines WHERE id = $1', [input.line_id]);
  if (!lineRows[0]) throw new MechanismError(`产线不存在：${input.line_id}`);
  if (input.version_id) {
    const { rows } = await queryDb('SELECT id FROM mechanism_model_versions WHERE id = $1 AND model_id = $2', [
      input.version_id,
      modelId,
    ]);
    if (!rows[0]) throw new MechanismError('绑定版本不属于该模型');
  }
  const id = genId('mmbind');
  const { rows } = await queryDb(
    `INSERT INTO mechanism_model_bindings
       (id, model_id, version_id, line_id, role, effective_from, effective_to, created_by)
     VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8)
     RETURNING *`,
    [
      id,
      modelId,
      input.version_id ?? null,
      input.line_id,
      input.role ?? 'primary',
      input.effective_from ?? null,
      input.effective_to ?? null,
      actor?.id ?? null,
    ],
  );
  return rows[0] as Record<string, unknown>;
}

export async function deleteBinding(modelId: string, bindingId: string, actor?: Actor | null): Promise<void> {
  await ensureMechanismSchema();
  const model = await getModel(modelId);
  if (!model) throw new MechanismError('模型不存在', 404);
  assertWriteAccess(model, actor);
  const { rowCount } = await queryDb('DELETE FROM mechanism_model_bindings WHERE id = $1 AND model_id = $2', [
    bindingId,
    modelId,
  ]);
  if (rowCount === 0) throw new MechanismError('绑定不存在', 404);
}

// ========== 外部运行服务 ==========

export async function listRuntimes(): Promise<Array<Record<string, unknown>>> {
  await ensureMechanismSchema();
  const { rows } = await queryDb('SELECT * FROM mechanism_runtimes ORDER BY created_at DESC');
  return rows as Array<Record<string, unknown>>;
}

function assertAuthRef(authRef: unknown): void {
  if (!authRef) return;
  const ref = String(authRef);
  if (!/^(env|secret|envvar):(?:[\\/]{0,2})?[A-Za-z_][A-Za-z0-9_]*$/i.test(ref)) {
    throw new MechanismError('auth_ref 必须使用 env:NAME / secret:NAME 引用，禁止写入明文密钥');
  }
}

export async function createRuntime(input: Record<string, unknown>, actor?: Actor | null): Promise<Record<string, unknown>> {
  await ensureMechanismSchema();
  const name = String(input.name || '').trim();
  if (!name) throw new MechanismError('运行服务名称不能为空');
  const type = String(input.type || 'rest');
  if (!['rest', 'grpc', 'container'].includes(type)) throw new MechanismError('运行服务类型非法');
  const authType = String(input.auth_type || 'none');
  if (!['none', 'bearer', 'basic', 'apikey', 'mtls'].includes(authType)) throw new MechanismError('鉴权类型非法');
  assertAuthRef(input.auth_ref);
  const method = String(input.method || 'POST').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH'].includes(method)) throw new MechanismError('运行服务请求方法非法');
  const headers =
    input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)
      ? JSON.stringify(input.headers)
      : '{}';
  const id = genId('mmrt');
  const { rows } = await queryDb(
    `INSERT INTO mechanism_runtimes
       (id, name, type, base_url, method, path_template, health_path, health_method, headers,
        auth_type, auth_ref, default_timeout_ms, max_retries, description, created_by, enabled)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [
      id,
      name,
      type,
      input.base_url ?? null,
      method,
      input.path_template ?? null,
      input.health_path ?? '/health',
      String(input.health_method || 'GET').toUpperCase(),
      headers,
      authType,
      input.auth_ref ?? null,
      Number(input.default_timeout_ms ?? 30000),
      Number(input.max_retries ?? 1),
      input.description ?? null,
      actor?.id ?? null,
      input.enabled === undefined ? true : Boolean(input.enabled),
    ],
  );
  return rows[0] as Record<string, unknown>;
}

export async function updateRuntime(id: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  await ensureMechanismSchema();
  if ('auth_ref' in input) assertAuthRef(input.auth_ref);
  const sets: string[] = [];
  const args: unknown[] = [];
  const fields = [
    'name',
    'type',
    'base_url',
    'method',
    'path_template',
    'health_path',
    'health_method',
    'auth_type',
    'auth_ref',
    'default_timeout_ms',
    'max_retries',
    'description',
    'status',
    'enabled',
  ];
  for (const f of fields) {
    if (!(f in input)) continue;
    args.push(
      f === 'method' || f === 'health_method'
        ? String(input[f]).toUpperCase()
        : f === 'enabled'
          ? Boolean(input[f])
          : input[f],
    );
    sets.push(`${f} = $${args.length}`);
  }
  if ('headers' in input) {
    args.push(JSON.stringify(input.headers && typeof input.headers === 'object' ? input.headers : {}));
    sets.push(`headers = $${args.length}::jsonb`);
  }
  if (sets.length === 0) {
    const { rows } = await queryDb('SELECT * FROM mechanism_runtimes WHERE id = $1', [id]);
    if (!rows[0]) throw new MechanismError('运行服务不存在', 404);
    return rows[0] as Record<string, unknown>;
  }
  args.push(id);
  const { rows } = await queryDb(
    `UPDATE mechanism_runtimes SET ${sets.join(', ')}, updated_at = now() WHERE id = $${args.length} RETURNING *`,
    args,
  );
  if (!rows[0]) throw new MechanismError('运行服务不存在', 404);
  return rows[0] as Record<string, unknown>;
}

export async function deleteRuntime(id: string): Promise<void> {
  await ensureMechanismSchema();
  const { rows } = await queryDb<{ count: string }>(
    'SELECT COUNT(*)::text AS count FROM mechanism_model_versions WHERE runtime_id = $1',
    [id],
  );
  if (Number(rows[0]?.count ?? 0) > 0) throw new MechanismError('运行服务已被版本引用，无法删除', 409);
  const { rowCount } = await queryDb('DELETE FROM mechanism_runtimes WHERE id = $1', [id]);
  if (rowCount === 0) throw new MechanismError('运行服务不存在', 404);
}

// ========== 列表过滤辅助 ==========

export function parsePageParams(searchParams: URLSearchParams): {
  page: number;
  pageSize: number;
} {
  return {
    page: Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1),
    pageSize: Math.min(100, Math.max(1, parseInt(searchParams.get('page_size') || '20', 10) || 20)),
  };
}
