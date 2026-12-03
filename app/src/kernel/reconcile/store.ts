import { computeNextRun, validateCron } from '@/lib/cron';
import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { executeExternalConnection } from '../external';
import { newId } from '../util';
import {
  buildInternalQuery,
  extractRecords,
  validateTaskInputFields,
} from './pure';
import type {
  ConvergencePlan,
  ExistingDiffState,
  ReconcileDiff,
  ReconcileDiffAction,
  ReconcileDiffActionRecord,
  ReconcileDiffKind,
  ReconcileDiffStatus,
  ReconcileRun,
  ReconcileRunStatus,
  ReconcileRunTrigger,
  ReconcileTask,
  ReconcileTaskInput,
} from './types';

/**
 * 对账任务的持久化与外部/内部数据读取。
 *
 * - 任务、运行、差异、处置动作全部按 tenant_id 隔离；
 * - 内部数据只执行参数化 SELECT（表/列/过滤键均为标识符白名单）；
 * - 外部数据统一走 kernel/external 的统一出口（熔断、死信、审计均复用）。
 */

interface ReconcileTaskRow {
  id: string;
  tenant_id: string;
  task_key: string;
  name: string;
  description: string | null;
  internal_source: unknown;
  external_source: unknown;
  key_spec: unknown;
  field_mappings: unknown;
  cron_expr: string;
  timezone: string;
  enabled: boolean;
  overlap_policy: string;
  max_internal_rows: number;
  max_external_rows: number;
  max_diffs: number;
  next_run_at: Date | string | null;
  last_run_at: Date | string | null;
  last_run_id: string | null;
  last_status: string | null;
  last_error: string | null;
  consecutive_failures: number | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ReconcileRunRow {
  id: string;
  tenant_id: string;
  task_id: string;
  task_key: string;
  trigger: string;
  status: string;
  started_at: Date | string;
  finished_at: Date | string | null;
  internal_rows: number;
  external_rows: number;
  internal_keys: number;
  external_keys: number;
  internal_only: number;
  external_only: number;
  field_mismatch: number;
  diff_total: number;
  duplicate_internal_keys: number;
  duplicate_external_keys: number;
  invalid_internal_keys: number;
  invalid_external_keys: number;
  new_diffs: number;
  updated_diffs: number;
  reopened_diffs: number;
  auto_resolved_diffs: number;
  truncated: boolean;
  error: string | null;
  detail: Record<string, unknown> | null;
  created_at: Date | string;
}

interface ReconcileDiffRow {
  id: string;
  tenant_id: string;
  task_id: string;
  task_key: string;
  fingerprint: string;
  kind: string;
  match_key: string;
  field: string | null;
  internal_value: unknown;
  external_value: unknown;
  status: string;
  first_run_id: string | null;
  last_run_id: string | null;
  first_seen_at: Date | string;
  last_seen_at: Date | string;
  occurrences: number;
  resolved_at: Date | string | null;
  resolved_by: string | null;
  resolution_note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ReconcileActionRow {
  id: string;
  tenant_id: string;
  diff_id: string;
  task_id: string;
  action: string;
  from_status: string | null;
  to_status: string;
  note: string | null;
  actor_id: string | null;
  actor_role: string | null;
  created_at: Date | string;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function rowToTask(row: ReconcileTaskRow): ReconcileTask {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    task_key: row.task_key,
    name: row.name,
    description: row.description,
    internal_source: (row.internal_source ?? {}) as ReconcileTask['internal_source'],
    external_source: (row.external_source ?? {}) as ReconcileTask['external_source'],
    key_spec: (row.key_spec ?? {}) as ReconcileTask['key_spec'],
    field_mappings: (row.field_mappings ?? []) as ReconcileTask['field_mappings'],
    cron_expr: row.cron_expr,
    timezone: row.timezone || 'UTC',
    enabled: Boolean(row.enabled),
    overlap_policy: row.overlap_policy || 'skip',
    max_internal_rows: num(row.max_internal_rows, 5000),
    max_external_rows: num(row.max_external_rows, 5000),
    max_diffs: num(row.max_diffs, 5000),
    next_run_at: iso(row.next_run_at),
    last_run_at: iso(row.last_run_at),
    last_run_id: row.last_run_id,
    last_status: row.last_status,
    last_error: row.last_error,
    consecutive_failures: num(row.consecutive_failures, 0),
    created_by: row.created_by,
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
  };
}

function rowToRun(row: ReconcileRunRow): ReconcileRun {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    task_id: row.task_id,
    task_key: row.task_key,
    trigger: row.trigger as ReconcileRunTrigger,
    status: row.status as ReconcileRunStatus,
    started_at: iso(row.started_at) ?? '',
    finished_at: iso(row.finished_at),
    internal_rows: num(row.internal_rows),
    external_rows: num(row.external_rows),
    internal_keys: num(row.internal_keys),
    external_keys: num(row.external_keys),
    internal_only: num(row.internal_only),
    external_only: num(row.external_only),
    field_mismatch: num(row.field_mismatch),
    diff_total: num(row.diff_total),
    duplicate_internal_keys: num(row.duplicate_internal_keys),
    duplicate_external_keys: num(row.duplicate_external_keys),
    invalid_internal_keys: num(row.invalid_internal_keys),
    invalid_external_keys: num(row.invalid_external_keys),
    new_diffs: num(row.new_diffs),
    updated_diffs: num(row.updated_diffs),
    reopened_diffs: num(row.reopened_diffs),
    auto_resolved_diffs: num(row.auto_resolved_diffs),
    truncated: Boolean(row.truncated),
    error: row.error,
    detail: row.detail ?? {},
    created_at: iso(row.created_at) ?? '',
  };
}

function rowToDiff(row: ReconcileDiffRow): ReconcileDiff {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    task_id: row.task_id,
    task_key: row.task_key,
    fingerprint: row.fingerprint,
    kind: row.kind as ReconcileDiffKind,
    match_key: row.match_key,
    field: row.field,
    internal_value: row.internal_value ?? null,
    external_value: row.external_value ?? null,
    status: row.status as ReconcileDiffStatus,
    first_run_id: row.first_run_id,
    last_run_id: row.last_run_id,
    first_seen_at: iso(row.first_seen_at) ?? '',
    last_seen_at: iso(row.last_seen_at) ?? '',
    occurrences: num(row.occurrences, 1),
    resolved_at: iso(row.resolved_at),
    resolved_by: row.resolved_by,
    resolution_note: row.resolution_note,
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
  };
}

function rowToAction(row: ReconcileActionRow): ReconcileDiffActionRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    diff_id: row.diff_id,
    task_id: row.task_id,
    action: row.action as ReconcileDiffAction,
    from_status: (row.from_status ?? null) as ReconcileDiffStatus | null,
    to_status: row.to_status as ReconcileDiffStatus,
    note: row.note,
    actor_id: row.actor_id,
    actor_role: row.actor_role,
    created_at: iso(row.created_at) ?? '',
  };
}

const TASK_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{2,80}$/;

interface NormalizedTask {
  task_key: string;
  name: string;
  description: string | null;
  internal_source: ReconcileTask['internal_source'];
  external_source: ReconcileTask['external_source'];
  key_spec: ReconcileTask['key_spec'];
  field_mappings: ReconcileTask['field_mappings'];
  cron_expr: string;
  timezone: string;
  enabled: boolean;
  overlap_policy: string;
  max_internal_rows: number;
  max_external_rows: number;
  max_diffs: number;
  next_run_at: string | null;
}

function clampRows(value: unknown, fallback: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(50000, Math.trunc(n)));
}

function normalizeTask(value: ReconcileTaskInput, existing?: ReconcileTask): NormalizedTask {
  const taskKey = String(value.task_key ?? existing?.task_key ?? '').trim();
  if (!TASK_KEY_RE.test(taskKey)) {
    throw new KernelError(
      'TOOL_INPUT_INVALID',
      'task_key 必须是字母开头的 3~80 位标识符（允许字母、数字、下划线、点、短横线）',
    );
  }
  const name = String(value.name ?? existing?.name ?? '').trim();
  if (!name) throw new KernelError('TOOL_INPUT_INVALID', 'name 必填');
  if (name.length > 200) throw new KernelError('TOOL_INPUT_INVALID', 'name 最长 200 字符');

  let sources;
  try {
    sources = validateTaskInputFields({
      internal_source: value.internal_source ?? existing?.internal_source,
      external_source: value.external_source ?? existing?.external_source,
      key_spec: value.key_spec ?? existing?.key_spec,
      field_mappings: value.field_mappings ?? existing?.field_mappings,
    });
  } catch (err) {
    throw new KernelError('TOOL_INPUT_INVALID', err instanceof Error ? err.message : String(err));
  }

  const timezone = String(value.timezone ?? existing?.timezone ?? 'UTC').trim() || 'UTC';
  const cronExpr = String(value.cron_expr ?? existing?.cron_expr ?? '0 * * * *').trim();
  const cronError = validateCron(cronExpr, timezone);
  if (cronError) {
    throw new KernelError('TOOL_INPUT_INVALID', `cron_expr 无效：${cronError}`);
  }
  const enabled = value.enabled === undefined ? (existing?.enabled ?? true) : Boolean(value.enabled);
  const overlapPolicy = String(value.overlap_policy ?? existing?.overlap_policy ?? 'skip');
  if (overlapPolicy !== 'skip') {
    throw new KernelError('TOOL_INPUT_INVALID', 'overlap_policy 当前只支持 skip（同一任务串行执行）');
  }

  const scheduleUnchanged =
    existing !== undefined &&
    existing.cron_expr === cronExpr &&
    existing.timezone === timezone &&
    existing.enabled === enabled;
  let nextRunAt: string | null;
  if (!enabled) {
    nextRunAt = null;
  } else if (scheduleUnchanged && existing?.next_run_at) {
    nextRunAt = existing.next_run_at;
  } else {
    const next = computeNextRun(cronExpr, timezone);
    if (!next) throw new KernelError('TOOL_INPUT_INVALID', '无法计算下一次执行时间');
    nextRunAt = next.toISOString();
  }

  return {
    task_key: taskKey,
    name,
    description: value.description === undefined ? (existing?.description ?? null) : value.description === null ? null : String(value.description).slice(0, 1000),
    ...sources,
    cron_expr: cronExpr,
    timezone,
    enabled,
    overlap_policy: overlapPolicy,
    max_internal_rows: clampRows(value.max_internal_rows, existing?.max_internal_rows ?? 5000),
    max_external_rows: clampRows(value.max_external_rows, existing?.max_external_rows ?? 5000),
    max_diffs: clampRows(value.max_diffs, existing?.max_diffs ?? 5000),
    next_run_at: nextRunAt,
  };
}

// ---------------------------------------------------------------------------
// 任务 CRUD
// ---------------------------------------------------------------------------

export async function listReconcileTasks(
  tenantId: string,
  filter: { enabled?: boolean | null; keyword?: string | null } = {},
): Promise<ReconcileTask[]> {
  const { rows } = await queryDb<ReconcileTaskRow>(
    `SELECT * FROM kernel_reconcile_tasks
      WHERE tenant_id = $1
        AND ($2::boolean IS NULL OR enabled = $2)
        AND ($3::text IS NULL OR task_key ILIKE '%' || $3 || '%' OR name ILIKE '%' || $3 || '%')
      ORDER BY updated_at DESC`,
    [tenantId, filter.enabled ?? null, filter.keyword ?? null],
  );
  return rows.map(rowToTask);
}

export async function getReconcileTask(tenantId: string, id: string): Promise<ReconcileTask> {
  const { rows } = await queryDb<ReconcileTaskRow>(
    `SELECT * FROM kernel_reconcile_tasks WHERE id = $1 AND tenant_id = $2`,
    [id, tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '对账任务不存在');
  return rowToTask(rows[0]);
}

export async function createReconcileTask(input: {
  tenantId: string;
  actorId: string | null;
  value: ReconcileTaskInput;
}): Promise<ReconcileTask> {
  const task = normalizeTask(input.value);
  try {
    const { rows } = await queryDb<ReconcileTaskRow>(
      `INSERT INTO kernel_reconcile_tasks
         (id, tenant_id, task_key, name, description, internal_source, external_source,
          key_spec, field_mappings, cron_expr, timezone, enabled, overlap_policy,
          max_internal_rows, max_external_rows, max_diffs, next_run_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,
               $14,$15,$16,$17,$18)
       RETURNING *`,
      [
        newId('rct'),
        input.tenantId,
        task.task_key,
        task.name,
        task.description,
        JSON.stringify(task.internal_source),
        JSON.stringify(task.external_source),
        JSON.stringify(task.key_spec),
        JSON.stringify(task.field_mappings),
        task.cron_expr,
        task.timezone,
        task.enabled,
        task.overlap_policy,
        task.max_internal_rows,
        task.max_external_rows,
        task.max_diffs,
        task.next_run_at,
        input.actorId,
      ],
    );
    const created = rowToTask(rows[0]);
    await auditTask(input.tenantId, input.actorId, 'reconcile.task_created', created).catch(() => undefined);
    return created;
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
      throw new KernelError('STATE_INVALID', `对账任务 key 已存在：${task.task_key}`);
    }
    throw err;
  }
}

export async function updateReconcileTask(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
  value: ReconcileTaskInput;
}): Promise<ReconcileTask> {
  const existing = await getReconcileTask(input.tenantId, input.id);
  const task = normalizeTask(input.value, existing);
  try {
    const { rows } = await queryDb<ReconcileTaskRow>(
      `UPDATE kernel_reconcile_tasks SET
         task_key = $3, name = $4, description = $5,
         internal_source = $6::jsonb, external_source = $7::jsonb,
         key_spec = $8::jsonb, field_mappings = $9::jsonb,
         cron_expr = $10, timezone = $11, enabled = $12, overlap_policy = $13,
         max_internal_rows = $14, max_external_rows = $15, max_diffs = $16,
         next_run_at = $17, updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2
       RETURNING *`,
      [
        input.id,
        input.tenantId,
        task.task_key,
        task.name,
        task.description,
        JSON.stringify(task.internal_source),
        JSON.stringify(task.external_source),
        JSON.stringify(task.key_spec),
        JSON.stringify(task.field_mappings),
        task.cron_expr,
        task.timezone,
        task.enabled,
        task.overlap_policy,
        task.max_internal_rows,
        task.max_external_rows,
        task.max_diffs,
        task.next_run_at,
      ],
    );
    const updated = rowToTask(rows[0]);
    await auditTask(input.tenantId, input.actorId, 'reconcile.task_updated', updated).catch(() => undefined);
    return updated;
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
      throw new KernelError('STATE_INVALID', `对账任务 key 已存在：${task.task_key}`);
    }
    throw err;
  }
}

export async function deleteReconcileTask(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
}): Promise<{ id: string; deleted: true }> {
  const { rows } = await queryDb<{ id: string; task_key: string }>(
    `DELETE FROM kernel_reconcile_tasks WHERE id = $1 AND tenant_id = $2 RETURNING id, task_key`,
    [input.id, input.tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '对账任务不存在');
  await createAuditApi({ scenarioKey: 'kernel.reconcile', tenantId: input.tenantId })
    .append({
      category: 'state_changed',
      action: 'reconcile.task_deleted',
      actor: input.actorId ? { id: input.actorId, role: 'admin' } : null,
      resourceType: 'kernel_reconcile_task',
      resourceId: rows[0].id,
      payload: { task_key: rows[0].task_key },
    })
    .catch(() => undefined);
  return { id: rows[0].id, deleted: true };
}

async function auditTask(
  tenantId: string,
  actorId: string | null,
  action: string,
  task: ReconcileTask,
): Promise<void> {
  await createAuditApi({ scenarioKey: 'kernel.reconcile', tenantId }).append({
    category: 'state_changed',
    action,
    actor: actorId ? { id: actorId, role: 'admin' } : null,
    resourceType: 'kernel_reconcile_task',
    resourceId: task.id,
    payload: {
      task_key: task.task_key,
      cron_expr: task.cron_expr,
      timezone: task.timezone,
      enabled: task.enabled,
      next_run_at: task.next_run_at,
    },
  });
}

// ---------------------------------------------------------------------------
// 执行：数据读取
// ---------------------------------------------------------------------------

export interface LoadedRows {
  rows: unknown[];
  truncated: boolean;
}

export async function loadInternalRows(task: ReconcileTask): Promise<LoadedRows> {
  const { text, params } = buildInternalQuery(task.internal_source, task.tenant_id);
  try {
    const { rows } = await queryDb<Record<string, unknown>>(text, params);
    const truncated = rows.length > task.max_internal_rows;
    return {
      rows: truncated ? rows.slice(0, task.max_internal_rows) : rows,
      truncated,
    };
  } catch (err) {
    throw new KernelError(
      'KERNEL_DB_ERROR',
      `内部数据读取失败：${err instanceof Error ? err.message : String(err)}`,
      { details: { table: task.internal_source.table } },
    );
  }
}

export async function loadExternalRows(task: ReconcileTask): Promise<LoadedRows> {
  const source = task.external_source;
  const { rows } = await queryDb<{ id: string }>(
    `SELECT id FROM kernel_external_connections WHERE tenant_id = $1 AND key = $2`,
    [task.tenant_id, source.connection_ref],
  );
  if (!rows[0]) {
    throw new KernelError(
      'ADAPTER_CONFIG_INVALID',
      `外部连接不存在：${source.connection_ref}`,
      { details: { connection_ref: source.connection_ref } },
    );
  }
  const result = await executeExternalConnection({
    tenantId: task.tenant_id,
    id: rows[0].id,
    actorId: null,
    operation: 'read',
    payload: source.request ?? {},
    timeoutMs: source.timeout_ms,
  });
  const records = extractRecords({
    protocol: result.protocol,
    data: result.data,
    recordsPath: source.records_path,
  });
  const truncated = records.length > task.max_external_rows;
  return {
    rows: truncated ? records.slice(0, task.max_external_rows) : records,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// 执行：运行记录 / 差异收敛
// ---------------------------------------------------------------------------

export async function claimReconcileTaskRun(
  tenantId: string,
  taskId: string,
): Promise<ReconcileTask> {
  const { rows } = await queryDb<ReconcileTaskRow>(
    `UPDATE kernel_reconcile_tasks
        SET last_status = 'running', last_run_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2
        AND (last_status IS DISTINCT FROM 'running'
             OR updated_at < NOW() - INTERVAL '15 minutes')
      RETURNING *`,
    [taskId, tenantId],
  );
  if (!rows[0]) {
    throw new KernelError('STATE_INVALID', '对账任务正在执行，本次触发已跳过');
  }
  return rowToTask(rows[0]);
}

export async function createReconcileRun(input: {
  tenantId: string;
  task: ReconcileTask;
  trigger: ReconcileRunTrigger;
}): Promise<ReconcileRun> {
  const { rows } = await queryDb<ReconcileRunRow>(
    `INSERT INTO kernel_reconcile_runs
       (id, tenant_id, task_id, task_key, trigger, status)
     VALUES ($1,$2,$3,$4,$5,'running')
     RETURNING *`,
    [newId('rcr'), input.tenantId, input.task.id, input.task.task_key, input.trigger],
  );
  return rowToRun(rows[0]);
}

export async function finishReconcileRun(input: {
  runId: string;
  status: ReconcileRunStatus;
  result?: {
    stats: {
      internal_rows: number;
      external_rows: number;
      internal_keys: number;
      external_keys: number;
      internal_only: number;
      external_only: number;
      field_mismatch: number;
      diff_total: number;
      duplicate_internal_keys: number;
      duplicate_external_keys: number;
      invalid_internal_keys: number;
      invalid_external_keys: number;
    };
    convergence: {
      new_diffs: number;
      updated_diffs: number;
      reopened_diffs: number;
      auto_resolved_diffs: number;
    };
    truncated: boolean;
    detail?: Record<string, unknown>;
  };
  error?: string | null;
}): Promise<void> {
  const stats = input.result?.stats;
  const convergence = input.result?.convergence;
  await queryDb(
    `UPDATE kernel_reconcile_runs SET
       status = $2, finished_at = NOW(),
       internal_rows = COALESCE($3, internal_rows),
       external_rows = COALESCE($4, external_rows),
       internal_keys = COALESCE($5, internal_keys),
       external_keys = COALESCE($6, external_keys),
       internal_only = COALESCE($7, internal_only),
       external_only = COALESCE($8, external_only),
       field_mismatch = COALESCE($9, field_mismatch),
       diff_total = COALESCE($10, diff_total),
       duplicate_internal_keys = COALESCE($11, duplicate_internal_keys),
       duplicate_external_keys = COALESCE($12, duplicate_external_keys),
       invalid_internal_keys = COALESCE($13, invalid_internal_keys),
       invalid_external_keys = COALESCE($14, invalid_external_keys),
       new_diffs = COALESCE($15, new_diffs),
       updated_diffs = COALESCE($16, updated_diffs),
       reopened_diffs = COALESCE($17, reopened_diffs),
       auto_resolved_diffs = COALESCE($18, auto_resolved_diffs),
       truncated = COALESCE($19, truncated),
       error = $20,
       detail = COALESCE($21::jsonb, detail)
     WHERE id = $1`,
    [
      input.runId,
      input.status,
      stats?.internal_rows ?? null,
      stats?.external_rows ?? null,
      stats?.internal_keys ?? null,
      stats?.external_keys ?? null,
      stats?.internal_only ?? null,
      stats?.external_only ?? null,
      stats?.field_mismatch ?? null,
      stats?.diff_total ?? null,
      stats?.duplicate_internal_keys ?? null,
      stats?.duplicate_external_keys ?? null,
      stats?.invalid_internal_keys ?? null,
      stats?.invalid_external_keys ?? null,
      convergence?.new_diffs ?? null,
      convergence?.updated_diffs ?? null,
      convergence?.reopened_diffs ?? null,
      convergence?.auto_resolved_diffs ?? null,
      input.result?.truncated ?? null,
      input.error ?? null,
      input.result?.detail ? JSON.stringify(input.result.detail) : null,
    ],
  );
}

export async function markTaskSucceeded(input: {
  tenantId: string;
  taskId: string;
  runId: string;
  nextRunAt?: string | null;
}): Promise<void> {
  await queryDb(
    `UPDATE kernel_reconcile_tasks SET
       last_status = 'succeeded', last_error = NULL, last_run_id = $3,
       consecutive_failures = 0,
       next_run_at = COALESCE($4::timestamptz, next_run_at),
       updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2`,
    [input.taskId, input.tenantId, input.runId, input.nextRunAt ?? null],
  );
}

export async function markTaskFailed(input: {
  tenantId: string;
  taskId: string;
  runId: string;
  error: string;
  nextRunAt?: string | null;
}): Promise<number> {
  const { rows } = await queryDb<{ consecutive_failures: number }>(
    `UPDATE kernel_reconcile_tasks SET
       last_status = 'failed', last_error = $3, last_run_id = $4,
       consecutive_failures = consecutive_failures + 1,
       next_run_at = COALESCE($5::timestamptz, next_run_at),
       updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2
     RETURNING consecutive_failures`,
    [
      input.taskId,
      input.tenantId,
      input.error.slice(0, 2000),
      input.runId,
      input.nextRunAt ?? null,
    ],
  );
  return num(rows[0]?.consecutive_failures, 1);
}

export async function loadExistingDiffStates(taskId: string): Promise<ExistingDiffState[]> {
  const { rows } = await queryDb<{ fingerprint: string; status: string }>(
    `SELECT fingerprint, status FROM kernel_reconcile_diffs WHERE task_id = $1`,
    [taskId],
  );
  return rows.map((row) => ({
    fingerprint: row.fingerprint,
    status: row.status as ReconcileDiffStatus,
  }));
}

function jsonParam(value: unknown): string {
  return JSON.stringify(value === undefined ? null : value);
}

/** 按收敛计划落库；返回实际生效计数 */
export async function applyConvergence(input: {
  tenantId: string;
  task: ReconcileTask;
  runId: string;
  plan: ConvergencePlan;
}): Promise<{
  new_diffs: number;
  updated_diffs: number;
  reopened_diffs: number;
  auto_resolved_diffs: number;
}> {
  let inserted = 0;
  let updated = 0;
  let reopened = 0;
  let autoResolved = 0;

  for (const diff of input.plan.insert) {
    const result = await queryDb(
      `INSERT INTO kernel_reconcile_diffs
         (id, tenant_id, task_id, task_key, fingerprint, kind, match_key, field,
          internal_value, external_value, status, first_run_id, last_run_id,
          first_seen_at, last_seen_at, occurrences)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,'open',$11,$11,NOW(),NOW(),1)
       ON CONFLICT (task_id, fingerprint) DO NOTHING`,
      [
        newId('rdf'),
        input.tenantId,
        input.task.id,
        input.task.task_key,
        diff.fingerprint,
        diff.kind,
        diff.match_key,
        diff.field,
        jsonParam(diff.internal_value),
        jsonParam(diff.external_value),
        input.runId,
      ],
    );
    inserted += result.rowCount;
  }

  for (const diff of input.plan.update) {
    const result = await queryDb(
      `UPDATE kernel_reconcile_diffs SET
         internal_value = $3::jsonb, external_value = $4::jsonb,
         last_run_id = $5, last_seen_at = NOW(), occurrences = occurrences + 1,
         updated_at = NOW()
       WHERE task_id = $1 AND fingerprint = $2`,
      [
        input.task.id,
        diff.fingerprint,
        jsonParam(diff.internal_value),
        jsonParam(diff.external_value),
        input.runId,
      ],
    );
    updated += result.rowCount;
  }

  for (const diff of input.plan.reopen) {
    const result = await queryDb(
      `UPDATE kernel_reconcile_diffs SET
         status = 'open', internal_value = $3::jsonb, external_value = $4::jsonb,
         last_run_id = $5, last_seen_at = NOW(), occurrences = occurrences + 1,
         resolved_at = NULL, resolved_by = NULL, resolution_note = NULL,
         updated_at = NOW()
       WHERE task_id = $1 AND fingerprint = $2 AND status = 'resolved'`,
      [
        input.task.id,
        diff.fingerprint,
        jsonParam(diff.internal_value),
        jsonParam(diff.external_value),
        input.runId,
      ],
    );
    reopened += result.rowCount;
  }

  if (input.plan.autoResolve.length > 0) {
    const result = await queryDb(
      `UPDATE kernel_reconcile_diffs SET
         status = 'resolved', resolved_at = NOW(), resolved_by = 'system:reconcile',
         resolution_note = '最新一轮未再出现，自动收敛',
         updated_at = NOW()
       WHERE task_id = $1
         AND fingerprint = ANY($2::text[])
         AND status IN ('open', 'acknowledged')`,
      [input.task.id, input.plan.autoResolve],
    );
    autoResolved += result.rowCount;
  }

  return {
    new_diffs: inserted,
    updated_diffs: updated,
    reopened_diffs: reopened,
    auto_resolved_diffs: autoResolved,
  };
}

// ---------------------------------------------------------------------------
// 查询与人工处置
// ---------------------------------------------------------------------------

export async function getReconcileRun(tenantId: string, id: string): Promise<ReconcileRun> {
  const { rows } = await queryDb<ReconcileRunRow>(
    `SELECT * FROM kernel_reconcile_runs WHERE id = $1 AND tenant_id = $2`,
    [id, tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '对账运行记录不存在');
  return rowToRun(rows[0]);
}

export async function listReconcileRuns(input: {
  tenantId: string;
  taskId?: string | null;
  status?: string | null;
  limit?: number;
}): Promise<ReconcileRun[]> {
  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
  const { rows } = await queryDb<ReconcileRunRow>(
    `SELECT * FROM kernel_reconcile_runs
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR task_id = $2)
        AND ($3::text IS NULL OR status = $3)
      ORDER BY started_at DESC
      LIMIT $4`,
    [input.tenantId, input.taskId ?? null, input.status ?? null, limit],
  );
  return rows.map(rowToRun);
}

export async function listReconcileDiffs(input: {
  tenantId: string;
  taskId?: string | null;
  kind?: string | null;
  status?: string | null;
  limit?: number;
}): Promise<ReconcileDiff[]> {
  const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 100)));
  const { rows } = await queryDb<ReconcileDiffRow>(
    `SELECT * FROM kernel_reconcile_diffs
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR task_id = $2)
        AND ($3::text IS NULL OR kind = $3)
        AND ($4::text IS NULL OR status = $4)
      ORDER BY last_seen_at DESC
      LIMIT $5`,
    [input.tenantId, input.taskId ?? null, input.kind ?? null, input.status ?? null, limit],
  );
  return rows.map(rowToDiff);
}

export async function getReconcileDiff(
  tenantId: string,
  id: string,
): Promise<ReconcileDiff> {
  const { rows } = await queryDb<ReconcileDiffRow>(
    `SELECT * FROM kernel_reconcile_diffs WHERE id = $1 AND tenant_id = $2`,
    [id, tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '差异记录不存在');
  return rowToDiff(rows[0]);
}

export async function listReconcileDiffActions(input: {
  tenantId: string;
  diffId: string;
}): Promise<ReconcileDiffActionRecord[]> {
  const { rows } = await queryDb<ReconcileActionRow>(
    `SELECT * FROM kernel_reconcile_diff_actions
      WHERE tenant_id = $1 AND diff_id = $2
      ORDER BY created_at ASC`,
    [input.tenantId, input.diffId],
  );
  return rows.map(rowToAction);
}

const ACTION_TARGET: Record<ReconcileDiffAction, ReconcileDiffStatus> = {
  acknowledge: 'acknowledged',
  accept_internal: 'accepted_internal',
  accept_external: 'accepted_external',
  ignore: 'ignored',
  resolve: 'resolved',
  reopen: 'open',
};

const ACTION_FROM: Record<ReconcileDiffAction, ReconcileDiffStatus[]> = {
  acknowledge: ['open'],
  accept_internal: ['open', 'acknowledged'],
  accept_external: ['open', 'acknowledged'],
  ignore: ['open', 'acknowledged'],
  resolve: ['open', 'acknowledged', 'accepted_internal', 'accepted_external', 'ignored'],
  reopen: ['acknowledged', 'accepted_internal', 'accepted_external', 'ignored', 'resolved'],
};

const TERMINAL_STATUSES: ReconcileDiffStatus[] = [
  'accepted_internal',
  'accepted_external',
  'ignored',
  'resolved',
];

export function isReconcileDiffAction(value: unknown): value is ReconcileDiffAction {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ACTION_TARGET, value);
}

export async function applyReconcileDiffAction(input: {
  tenantId: string;
  diffId: string;
  action: ReconcileDiffAction;
  note?: string | null;
  actorId: string | null;
  actorRole: string | null;
}): Promise<{ diff: ReconcileDiff; action: ReconcileDiffActionRecord }> {
  const current = await getReconcileDiff(input.tenantId, input.diffId);
  const allowedFrom = ACTION_FROM[input.action];
  if (!allowedFrom.includes(current.status)) {
    throw new KernelError(
      'STATE_INVALID',
      `差异当前状态为 ${current.status}，不能执行 ${input.action}`,
    );
  }
  const toStatus = ACTION_TARGET[input.action];
  const terminal = TERMINAL_STATUSES.includes(toStatus);
  const note = input.note === undefined || input.note === null ? null : String(input.note).slice(0, 1000);

  const { rows } = await queryDb<ReconcileDiffRow>(
    `UPDATE kernel_reconcile_diffs SET
       status = $3,
       resolved_at = $4,
       resolved_by = $5,
       resolution_note = $6,
       updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = $7
     RETURNING *`,
    [
      input.diffId,
      input.tenantId,
      toStatus,
      terminal ? new Date().toISOString() : null,
      terminal ? input.actorId : null,
      terminal ? note : null,
      current.status,
    ],
  );
  if (!rows[0]) {
    throw new KernelError('STATE_INVALID', '差异状态已被其他处置更新，请刷新后重试');
  }
  const updated = rowToDiff(rows[0]);

  const actionRow = await queryDb<ReconcileActionRow>(
    `INSERT INTO kernel_reconcile_diff_actions
       (id, tenant_id, diff_id, task_id, action, from_status, to_status, note, actor_id, actor_role)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING *`,
    [
      newId('rda'),
      input.tenantId,
      input.diffId,
      current.task_id,
      input.action,
      current.status,
      toStatus,
      note,
      input.actorId,
      input.actorRole,
    ],
  );

  await createAuditApi({ scenarioKey: 'kernel.reconcile', tenantId: input.tenantId })
    .append({
      category: 'manual_intervention',
      action: `reconcile.diff_${input.action}`,
      actor: input.actorId ? { id: input.actorId, role: input.actorRole ?? 'member' } : null,
      resourceType: 'kernel_reconcile_diff',
      resourceId: input.diffId,
      payload: {
        task_id: current.task_id,
        kind: current.kind,
        from_status: current.status,
        to_status: toStatus,
        note,
      },
    })
    .catch(() => undefined);

  return { diff: updated, action: rowToAction(actionRow.rows[0]) };
}

export type { ReconcileTaskRow };
