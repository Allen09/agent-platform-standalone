/**
 * P3.3 通用对账的领域类型。
 *
 * 设计边界：
 *   - 内部数据只声明「表 + 列 + 等值过滤」，不接受任意 SQL；
 *   - 外部数据只引用 kernel_external_connections 的连接登记，统一走 http /
 *     modbus-tcp / postgres 通用适配器，不出现具体 MES / ERP 词汇；
 *   - 每轮只产出三类差异：只有内部 / 只有外部 / 同键但字段值不一致；
 *   - 差异跨轮次按 fingerprint 收敛，人工处置只改状态并留痕，不改原始值。
 */

export const RECONCILE_DIFF_KINDS = ['internal_only', 'external_only', 'field_mismatch'] as const;
export type ReconcileDiffKind = (typeof RECONCILE_DIFF_KINDS)[number];

export const RECONCILE_DIFF_STATUSES = [
  'open',
  'acknowledged',
  'accepted_internal',
  'accepted_external',
  'ignored',
  'resolved',
] as const;
export type ReconcileDiffStatus = (typeof RECONCILE_DIFF_STATUSES)[number];

export const RECONCILE_DIFF_ACTIONS = [
  'acknowledge',
  'accept_internal',
  'accept_external',
  'ignore',
  'resolve',
  'reopen',
] as const;
export type ReconcileDiffAction = (typeof RECONCILE_DIFF_ACTIONS)[number];

export type ReconcileRunTrigger = 'schedule' | 'manual';
export type ReconcileRunStatus = 'running' | 'succeeded' | 'failed' | 'skipped';
export type ReconcileTaskStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'skipped';

export type ReconcileFieldType = 'string' | 'number' | 'decimal' | 'boolean';

export type ReconcileFilterValue = string | number | boolean | null;

/** 内部数据声明：只允许标识符，运行期由 buildInternalQuery 生成参数化语句 */
export interface ReconcileInternalSource {
  table: string;
  columns: string[];
  /** 租户列，默认 tenant_id；显式 null 表示不加租户过滤（仅 admin 场景） */
  tenant_column?: string | null;
  filters?: Record<string, ReconcileFilterValue>;
  limit?: number;
}

/** 外部数据声明：连接引用 + 一次读请求 */
export interface ReconcileExternalSource {
  connection_ref: string;
  request?: Record<string, unknown>;
  /** 从适配器结果中取记录数组的路径；缺省按协议推导（rows / registers / body） */
  records_path?: string | null;
  timeout_ms?: number;
}

export interface ReconcileKeySpec {
  internal: string[];
  external: string[];
  /** 比对键是否 trim，默认 true */
  trim?: boolean;
  /** 比对键是否大小写敏感，默认 true */
  case_sensitive?: boolean;
}

export interface ReconcileFieldMapping {
  internal: string;
  external: string;
  type?: ReconcileFieldType;
  /** 数值类型的容差（绝对差），缺省 0 */
  tolerance?: number;
  /** null 与空字符串视为相等，默认 false */
  null_equals_empty?: boolean;
}

export interface ReconcileTask {
  id: string;
  tenant_id: string;
  task_key: string;
  name: string;
  description: string | null;
  internal_source: ReconcileInternalSource;
  external_source: ReconcileExternalSource;
  key_spec: ReconcileKeySpec;
  field_mappings: ReconcileFieldMapping[];
  cron_expr: string;
  timezone: string;
  enabled: boolean;
  overlap_policy: string;
  max_internal_rows: number;
  max_external_rows: number;
  max_diffs: number;
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_id: string | null;
  last_status: string | null;
  last_error: string | null;
  consecutive_failures: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReconcileTaskInput {
  task_key?: string;
  name?: string;
  description?: string | null;
  internal_source?: unknown;
  external_source?: unknown;
  key_spec?: unknown;
  field_mappings?: unknown;
  cron_expr?: string;
  timezone?: string;
  enabled?: boolean;
  overlap_policy?: string;
  max_internal_rows?: number;
  max_external_rows?: number;
  max_diffs?: number;
}

export interface ComputedDiff {
  kind: ReconcileDiffKind;
  match_key: string;
  field: string | null;
  internal_value: unknown;
  external_value: unknown;
  fingerprint: string;
}

export interface ReconcileDiffStats {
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
}

export interface ReconcileComputeResult {
  diffs: ComputedDiff[];
  stats: ReconcileDiffStats;
  truncated: boolean;
}

export interface ReconcileRun {
  id: string;
  tenant_id: string;
  task_id: string;
  task_key: string;
  trigger: ReconcileRunTrigger;
  status: ReconcileRunStatus;
  started_at: string;
  finished_at: string | null;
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
  detail: Record<string, unknown>;
  created_at: string;
}

export interface ReconcileDiff {
  id: string;
  tenant_id: string;
  task_id: string;
  task_key: string;
  fingerprint: string;
  kind: ReconcileDiffKind;
  match_key: string;
  field: string | null;
  internal_value: unknown;
  external_value: unknown;
  status: ReconcileDiffStatus;
  first_run_id: string | null;
  last_run_id: string | null;
  first_seen_at: string;
  last_seen_at: string;
  occurrences: number;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReconcileDiffActionRecord {
  id: string;
  tenant_id: string;
  diff_id: string;
  task_id: string;
  action: ReconcileDiffAction;
  from_status: ReconcileDiffStatus | null;
  to_status: ReconcileDiffStatus;
  note: string | null;
  actor_id: string | null;
  actor_role: string | null;
  created_at: string;
}

/** 收敛计划：由纯函数生成，DB 层只按计划落库 */
export interface ExistingDiffState {
  fingerprint: string;
  status: ReconcileDiffStatus;
}

export interface ConvergencePlan {
  insert: ComputedDiff[];
  reopen: ComputedDiff[];
  update: ComputedDiff[];
  autoResolve: string[];
}

export interface ReconcileRunSummary {
  run: ReconcileRun;
  stats: ReconcileDiffStats;
  convergence: {
    new_diffs: number;
    updated_diffs: number;
    reopened_diffs: number;
    auto_resolved_diffs: number;
  };
}
