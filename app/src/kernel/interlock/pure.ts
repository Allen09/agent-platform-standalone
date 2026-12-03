import type {
  InterlockActionSummary,
  InterlockTriggerSummary,
  PolicyArbitration,
  Role,
  SafetyLevel,
} from '../contracts';
import { pickField } from '../util';
import type {
  InterlockActionRecord,
  InterlockEvaluationRow,
  InterlockStatsSummary,
  InterlockTrigger,
} from './types';

const SEVERITY_RANK: Record<SafetyLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2 };

export function maxSeverity(a: SafetyLevel, b: SafetyLevel): SafetyLevel {
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}

export function normalizeSignalKey(value: string): string {
  return String(value)
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
}

/**
 * 机理模型入参映射（纯函数）。
 *
 * 映射值支持：
 *   - `$.temperature` / `input.temperature` / `payload.temperature`：从本次仲裁输入取；
 *   - `$` / `input` / `payload`：整个输入对象；
 *   - `{ from: 'temperature', default: 0 }`：带缺省值；
 *   - 其它字符串或标量：按字面量处理。
 */
export function mapBindingInputs(
  mapping: Record<string, unknown>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [code, raw] of Object.entries(mapping ?? {})) {
    let value: unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const spec = raw as Record<string, unknown>;
      if (typeof spec.from === 'string') {
        value = readInputPath(spec.from, input);
        if (value === undefined) value = spec.default;
      } else {
        value = raw;
      }
    } else if (typeof raw === 'string') {
      if (raw === '$' || raw === 'input' || raw === 'payload') {
        value = input;
      } else if (raw.startsWith('$.') || raw.startsWith('input.') || raw.startsWith('payload.')) {
        value = readInputPath(raw, input);
      } else {
        value = raw;
      }
    } else {
      value = raw;
    }
    if (value !== undefined) out[code] = value;
  }
  return out;
}

function readInputPath(path: string, input: Record<string, unknown>): unknown {
  if (path === '$' || path === 'input' || path === 'payload') return input;
  const normalized = path.startsWith('$.')
    ? path.slice(2)
    : path.startsWith('input.')
      ? path.slice('input.'.length)
      : path.startsWith('payload.')
        ? path.slice('payload.'.length)
        : path;
  return pickField(input, normalized);
}

/**
 * 把联锁命中的阻塞结论叠加到策略仲裁结果。
 *
 * 规则：
 *   - 任何命中都不会把结论“放松”；
 *   - 声明了 requires_approval 的联锁把 allow 提升为 require_approval；
 *   - 全部命中都无需审批时提升为 reject；
 *   - 安全等级取策略与联锁的最严值。
 */
export function applyInterlockTriggers(
  arbitration: PolicyArbitration,
  triggers: InterlockTrigger[],
  actions: InterlockActionRecord[] = [],
): PolicyArbitration {
  if (triggers.length === 0) return arbitration;

  let safetyLevel = arbitration.safetyLevel;
  for (const trigger of triggers) {
    safetyLevel = maxSeverity(safetyLevel, trigger.severity === 'critical' ? 'critical' : 'high');
  }

  let decision = arbitration.decision;
  if (decision === 'allow') {
    const needsApproval = triggers.some((trigger) => trigger.requiresApproval);
    decision = needsApproval ? 'require_approval' : 'reject';
  }

  let approvalRequiredBy = arbitration.approvalRequiredBy;
  if (decision === 'require_approval') {
    const candidates = triggers.filter((trigger) => trigger.requiresApproval);
    approvalRequiredBy =
      candidates.sort((a, b) => ROLE_RANK[b.approverRole] - ROLE_RANK[a.approverRole])[0]
        ?.approverRole ??
      approvalRequiredBy ??
      'admin';
  }

  const note = triggers.map((trigger) => trigger.message).join('；');
  const constraintNote = arbitration.constraintNote
    ? `${arbitration.constraintNote}；${note}`
    : note;

  const interlockSummaries: InterlockTriggerSummary[] = triggers.map((trigger) => ({
    key: trigger.key,
    name: trigger.name,
    severity: trigger.severity,
    action: trigger.action,
    requiresApproval: trigger.requiresApproval,
    approverRole: trigger.approverRole,
    matchedPaths: trigger.matchedPaths,
    message: trigger.message,
  }));

  const actionSummaries: InterlockActionSummary[] = actions.map((action) => ({
    id: action.id,
    interlockKey: action.interlock_key,
    action: action.action,
    status: action.status,
    approverRole: action.approver_role,
  }));

  return {
    ...arbitration,
    decision,
    safetyLevel,
    approvalRequiredBy,
    constraintNote,
    interlocks: interlockSummaries,
    ...(actionSummaries.length > 0 ? { interlockActions: actionSummaries } : {}),
  };
}

function rate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10000) / 10000;
}

export interface InterlockStatsCounts {
  total: number;
  triggered: number;
  unlabeled: number;
  true_positive: number;
  false_positive: number;
  false_negative: number;
  true_negative: number;
}

export function emptyInterlockStatsCounts(): InterlockStatsCounts {
  return {
    total: 0,
    triggered: 0,
    unlabeled: 0,
    true_positive: 0,
    false_positive: 0,
    false_negative: 0,
    true_negative: 0,
  };
}

/** 计数 → 误报 / 漏报指标（接口与纯函数共用同一口径） */
export function finalizeInterlockStats(counts: InterlockStatsCounts): InterlockStatsSummary {
  const labeled =
    counts.true_positive + counts.false_positive + counts.false_negative + counts.true_negative;
  return {
    ...counts,
    labeled,
    false_positive_rate: rate(
      counts.false_positive,
      counts.true_positive + counts.false_positive,
    ),
    missed_rate: rate(counts.false_negative, counts.true_positive + counts.false_negative),
    precision: rate(counts.true_positive, counts.true_positive + counts.false_positive),
    recall: rate(counts.true_positive, counts.true_positive + counts.false_negative),
  };
}

/** 误报 / 漏报统计（纯函数，供单测使用） */
export function summarizeInterlockStats(rows: InterlockEvaluationRow[]): InterlockStatsSummary {
  const counts = emptyInterlockStatsCounts();
  for (const row of rows) {
    counts.total += 1;
    if (row.triggered) counts.triggered += 1;
    switch (row.label) {
      case 'true_positive':
      case 'false_positive':
      case 'false_negative':
      case 'true_negative':
        counts[row.label] += 1;
        break;
      default:
        counts.unlabeled += 1;
        break;
    }
  }
  return finalizeInterlockStats(counts);
}
