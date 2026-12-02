/**
 * P4 质量闭环的领域类型。
 *
 * 这里只放跨模块共享的结构；纯函数在 `pure.ts`，DB 访问在各领域文件里。
 */

export const QUALITY_TARGET_TYPES = ['agent', 'scenario', 'prompt', 'tool', 'dataset', 'proposal'] as const;
export type QualityTargetType = (typeof QUALITY_TARGET_TYPES)[number];

export const EVAL_SEVERITIES = ['blocker', 'high', 'normal', 'low'] as const;
export type EvalSeverity = (typeof EVAL_SEVERITIES)[number];

export const EVAL_VERDICTS = ['pass', 'fail', 'error', 'skipped', 'stale'] as const;
export type EvalVerdict = (typeof EVAL_VERDICTS)[number];

export const EVAL_ASSERTION_TYPES = [
  'exact',
  'contains',
  'not_contains',
  'regex',
  'json_path',
  'citation',
  'tool_calls',
  'llm_judge',
] as const;
export type EvalAssertionType = (typeof EVAL_ASSERTION_TYPES)[number];

export const FEEDBACK_KINDS = ['rating', 'correction', 'citation_issue', 'tool_issue', 'manual_flag'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_STATUSES = ['open', 'triaged', 'resolved', 'ignored'] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export const ANNOTATION_STATUSES = ['pending', 'claimed', 'labeled', 'skipped', 'conflicted'] as const;
export type AnnotationStatus = (typeof ANNOTATION_STATUSES)[number];

export const ANNOTATION_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type AnnotationPriority = (typeof ANNOTATION_PRIORITIES)[number];

export const BADCASE_ROOT_CAUSES = [
  'prompt',
  'tool',
  'retrieval',
  'data',
  'model',
  'permission',
  'latency',
  'other',
] as const;
export type BadcaseRootCause = (typeof BADCASE_ROOT_CAUSES)[number];

export const BADCASE_STATUSES = ['open', 'triaged', 'fixing', 'fixed', 'wontfix'] as const;
export type BadcaseStatus = (typeof BADCASE_STATUSES)[number];

export const QUALITY_GATE_MODES = ['report', 'block'] as const;
export type QualityGateMode = (typeof QUALITY_GATE_MODES)[number];

export const QUALITY_EXPORT_PURPOSES = ['dataset_training', 'annotation', 'audit', 'bugfix'] as const;
export type QualityExportPurpose = (typeof QUALITY_EXPORT_PURPOSES)[number];

export const QUALITY_EXPORT_SCHEMA = 'kernel-quality-export';
export const QUALITY_EXPORT_SCHEMA_VERSION = 1;
export const REDACTION_POLICY_VERSION = 'mask-v1';
export const QUALITY_EXPORT_JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type QualityExportJobStatus = (typeof QUALITY_EXPORT_JOB_STATUSES)[number];

/** 单条用例输入（发布时校验） */
export interface EvalCaseInput {
  case_key: string;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
  assertions?: EvalAssertion[];
  weight?: number;
  severity?: EvalSeverity;
  tags?: string[];
  source?: 'manual' | 'feedback' | 'badcase' | 'import';
  source_ref?: string | null;
  sensitivity?: string;
}

export interface EvalAssertion {
  type: EvalAssertionType;
  /** 断言目标字段，默认 answer */
  field?: string;
  value?: unknown;
  mode?: string;
  weight?: number;
  rubric_key?: string;
  model?: string;
}

export interface EvalCaseRecord {
  id: string;
  set_id: string;
  tenant_id: string;
  version: number;
  case_key: string;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
  assertions: EvalAssertion[];
  weight: number;
  severity: EvalSeverity;
  tags: string[];
  source: string;
  source_ref: string | null;
  sensitivity: string;
  content_hash: string;
  created_at: string;
}

export interface EvalSetRecord {
  id: string;
  tenant_id: string;
  set_key: string;
  name: string;
  description: string | null;
  target_type: QualityTargetType;
  target_key: string | null;
  status: string;
  current_version: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface EvalSetVersionRecord {
  id: string;
  set_id: string;
  tenant_id: string;
  version: number;
  case_count: number;
  content_hash: string;
  note: string | null;
  frozen_at: string;
  created_by: string | null;
}

export interface QualityGateConfig {
  id: string;
  tenant_id: string;
  target_type: QualityTargetType;
  target_key: string;
  required_sets: Array<{ set_key: string; min_version?: number; required?: boolean }>;
  min_pass_rate: number;
  max_regressions: number;
  max_error_rate: number;
  mode: QualityGateMode;
  ttl_minutes: number;
  enabled: boolean;
  updated_by: string | null;
  updated_at: string;
}

export interface EvalRunRecord {
  id: string;
  tenant_id: string;
  trigger_kind: string;
  target_type: string;
  target_key: string;
  candidate_version: string | null;
  baseline_version: string | null;
  set_id: string;
  set_key: string;
  set_version: number;
  baseline_run_id: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  total: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
  stale: number;
  blocker_failed: number;
  regressions: number;
  improvements: number;
  score: number | null;
  gate_decision: string | null;
  cost_units: number;
  trace_id: string | null;
  idempotency_key: string | null;
  last_error: string | null;
  requested_by: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface EvalCaseResultRecord {
  id: string;
  tenant_id: string;
  run_id: string;
  case_id: string;
  case_key: string;
  verdict: EvalVerdict;
  score: number | null;
  severity: EvalSeverity;
  detail: Record<string, unknown>;
  latency_ms: number | null;
  cost_units: number;
  created_at: string;
}

/** 被测目标执行器返回值；结构化输出字段会摊平到顶层，供 json_path 断言使用 */
export interface EvalTargetOutput {
  answer: string;
  toolCalls?: Array<{ tool: string; ok?: boolean }>;
  citations?: Array<{ ref: string; hash?: string }>;
  costUnits?: number;
  [key: string]: unknown;
}

export interface EvalTargetRequest {
  tenantId: string;
  targetType: QualityTargetType;
  targetKey: string;
  candidateVersion: string | null;
  caseKey: string;
  input: Record<string, unknown>;
  expected: Record<string, unknown>;
}

export type EvalTargetExecutor = (request: EvalTargetRequest) => Promise<EvalTargetOutput>;

export interface FeedbackInput {
  kind: FeedbackKind;
  rating?: 'up' | 'down' | null;
  target_type: string;
  target_id: string;
  session_id?: string | null;
  message_id?: string | null;
  instance_id?: string | null;
  run_id?: string | null;
  scenario_key?: string | null;
  agent_id?: string | null;
  model?: string | null;
  prompt_version?: string | null;
  reason_code?: string | null;
  comment?: string | null;
  citation_ref?: string | null;
  metadata?: Record<string, unknown>;
  input_text?: string | null;
  output_text?: string | null;
  input_hash?: string | null;
  output_hash?: string | null;
  snapshot?: Record<string, unknown> | null;
}

export interface FeedbackRecord {
  id: string;
  tenant_id: string;
  user_id: string | null;
  kind: FeedbackKind;
  rating: string | null;
  target_type: string;
  target_id: string;
  session_id: string | null;
  message_id: string | null;
  instance_id: string | null;
  run_id: string | null;
  scenario_key: string | null;
  agent_id: string | null;
  model: string | null;
  prompt_version: string | null;
  reason_code: string | null;
  comment: string | null;
  citation_ref: string | null;
  payload: Record<string, unknown>;
  input_hash: string | null;
  output_hash: string | null;
  snapshot_ref: string | null;
  sensitivity: string;
  status: FeedbackStatus;
  anchored_at: string | null;
  created_at: string;
  updated_at: string;
  withdrawn_at: string | null;
}

export interface AnnotationTaskRecord {
  id: string;
  tenant_id: string;
  feedback_id: string | null;
  eval_case_id: string | null;
  badcase_id: string | null;
  status: AnnotationStatus;
  priority: AnnotationPriority;
  assignee: string | null;
  labels: string[];
  root_cause: string | null;
  note: string | null;
  review_status: string;
  reviewer_id: string | null;
  review_note: string | null;
  deadline_at: string | null;
  claimed_at: string | null;
  labeled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BadcaseRecord {
  id: string;
  tenant_id: string;
  source: string;
  source_ref: string | null;
  target_type: string;
  target_key: string;
  target_version: string | null;
  severity: EvalSeverity;
  root_cause: BadcaseRootCause | null;
  status: BadcaseStatus;
  owner: string | null;
  linked_eval_case_id: string | null;
  tags: string[];
  summary: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface QualityExportRecord {
  id: string;
  tenant_id: string;
  schema_version: number;
  selector: Record<string, unknown>;
  row_count: number;
  content_sha256: string;
  redaction_policy_version: string;
  purpose: string;
  requested_by: string;
  generated_at: string;
  created_at: string;
}

export interface QualityExportArtifact {
  format: 'jsonl';
  schemaVersion: number;
  tenantId: string;
  exportId: string;
  generatedAt: string;
  rowCount: number;
  contentSha256: string;
  redactionPolicyVersion: string;
  redactionUnresolved: number;
  content: string;
}

/** 大导出分片 job：进度可查询，游标可续跑 */
export interface QualityExportJobRecord {
  id: string;
  tenant_id: string;
  schema_version: number;
  selector: Record<string, unknown>;
  purpose: string;
  requested_by: string;
  generated_at: string;
  status: QualityExportJobStatus;
  total_rows: number;
  processed_rows: number;
  shard_count: number;
  chunk_size: number;
  content_sha256: string | null;
  redaction_unresolved: number;
  redaction_rules: string[];
  strict: boolean;
  error: string | null;
  attempts: number;
  /** 0..1；total_rows 未知时为 0 */
  progress: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface QualityExportShardRecord {
  id: string;
  job_id: string;
  shard_index: number;
  row_start: number;
  row_count: number;
  content_sha256: string;
  created_at: string;
}
