import type { Role } from '../contracts';
import type { PolicyCondition } from '../policy/conditions';

/**
 * 工艺机理 / 安全联锁接入策略仲裁层的领域类型。
 *
 * 设计边界：
 *   - 只消费已发布机理模型与平台内信号值，不直连 PLC / MES；
 *   - 联锁条件复用策略条件树的受限结构，但禁止 aggregate（必须即时可判）；
 *   - 联锁触发产生的动作一律进入审批，不自动执行物理停机。
 */

export type InterlockAction = 'reject' | 'shutdown';
export type InterlockSeverity = 'warning' | 'critical';

export const INTERLOCK_ACTIONS: InterlockAction[] = ['reject', 'shutdown'];
export const INTERLOCK_SEVERITIES: InterlockSeverity[] = ['warning', 'critical'];

export type InterlockLabel =
  | 'unlabeled'
  | 'true_positive'
  | 'false_positive'
  | 'false_negative'
  | 'true_negative';

export const INTERLOCK_LABELS: InterlockLabel[] = [
  'unlabeled',
  'true_positive',
  'false_positive',
  'false_negative',
  'true_negative',
];

export type InterlockActionStatus = 'pending_approval' | 'executed' | 'rejected' | 'failed';

export interface InterlockDefinition {
  id: string;
  tenant_id: string;
  interlock_key: string;
  name: string;
  description: string | null;
  scenario_key: string | null;
  policy_key: string | null;
  policy_version: number;
  line_id: string | null;
  severity: InterlockSeverity;
  action: InterlockAction;
  requires_approval: boolean;
  approver_role: Role;
  condition: PolicyCondition;
  signal_keys: string[];
  enabled: boolean;
  version: number;
  created_by: string | null;
}

export interface PolicySignalBinding {
  id: string;
  tenant_id: string;
  policy_key: string;
  policy_version: number;
  scenario_key: string | null;
  model_id: string;
  version_policy: 'latest_published' | 'pinned';
  pinned_version: number | null;
  input_mapping: Record<string, unknown>;
  output_prefix: string | null;
  enabled: boolean;
}

/** 仲裁前投影出的信号命名空间（mechanism / signal） */
export interface ResolvedSignalSnapshot {
  mechanism: Record<string, Record<string, unknown>>;
  signal: Record<string, Record<string, unknown>>;
  errors: Array<{ source: string; message: string }>;
}

export interface InterlockTrigger {
  key: string;
  name: string;
  severity: InterlockSeverity;
  action: InterlockAction;
  requiresApproval: boolean;
  approverRole: Role;
  matchedPaths: string[];
  message: string;
}

export interface InterlockEvaluationResult {
  definition: InterlockDefinition;
  triggered: boolean;
  matchedPaths: string[];
  message: string;
  latencyMs: number;
}

export interface InterlockActionRecord {
  id: string;
  tenant_id: string;
  evaluation_id: string;
  interlock_id: string;
  interlock_key: string;
  scenario_key: string | null;
  instance_id: string | null;
  action: InterlockAction;
  status: InterlockActionStatus;
  approver_role: Role;
  requested_by?: string | null;
  execution_note?: string | null;
  created_at?: string | null;
}

export interface InterlockEvaluationRow {
  interlock_key: string;
  triggered: boolean;
  label: InterlockLabel;
}

export interface InterlockStatsSummary {
  total: number;
  triggered: number;
  unlabeled: number;
  labeled: number;
  true_positive: number;
  false_positive: number;
  false_negative: number;
  true_negative: number;
  /** 误报率 = fp / (tp + fp)，无样本为 null */
  false_positive_rate: number | null;
  /** 漏报率 = fn / (tp + fn)，无样本为 null */
  missed_rate: number | null;
  precision: number | null;
  recall: number | null;
}
