import { sha256, stableStringify } from '../util';
import {
  EVAL_ASSERTION_TYPES,
  EVAL_SEVERITIES,
  type EvalAssertion,
  type EvalCaseInput,
  type EvalSeverity,
  type EvalVerdict,
  type FeedbackKind,
  type QualityGateConfig,
  type QualityGateMode,
} from './types';

const CASE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function isValidCaseKey(value: unknown): value is string {
  return typeof value === 'string' && CASE_KEY_RE.test(value);
}

/** 用例哈希口径：去掉 id/created_at，按 case_key 排序后稳定序列化 */
export function normalizeCaseForHash(input: EvalCaseInput | Record<string, unknown>): Record<string, unknown> {
  const raw = input as Record<string, unknown>;
  return {
    case_key: raw.case_key,
    input: raw.input ?? {},
    expected: raw.expected ?? {},
    assertions: raw.assertions ?? [],
    weight: raw.weight ?? 1,
    severity: raw.severity ?? 'normal',
    tags: raw.tags ?? [],
    source: raw.source ?? 'manual',
    source_ref: raw.source_ref ?? null,
    sensitivity: raw.sensitivity ?? 'internal',
  };
}

export function caseContentHash(input: EvalCaseInput | Record<string, unknown>): string {
  return sha256(stableStringify(normalizeCaseForHash(input)));
}

export function evalCasesContentHash(cases: Array<EvalCaseInput | Record<string, unknown>>): string {
  const normalized = cases
    .map(normalizeCaseForHash)
    .sort((a, b) => String(a.case_key).localeCompare(String(b.case_key)));
  return sha256(stableStringify(normalized));
}

export interface CaseValidationIssue {
  index: number;
  case_key: string | null;
  reason: string;
}

export function validateEvalCases(cases: unknown): { ok: boolean; issues: CaseValidationIssue[] } {
  const issues: CaseValidationIssue[] = [];
  if (!Array.isArray(cases) || cases.length === 0) {
    return { ok: false, issues: [{ index: -1, case_key: null, reason: '至少需要一条用例' }] };
  }
  const seen = new Set<string>();
  cases.forEach((item, index) => {
    const raw = (item ?? {}) as Record<string, unknown>;
    const caseKey = typeof raw.case_key === 'string' ? raw.case_key : null;
    if (!isValidCaseKey(caseKey)) {
      issues.push({ index, case_key: caseKey, reason: 'case_key 不合法（字母数字开头，允许 _.:-）' });
      return;
    }
    if (seen.has(caseKey)) {
      issues.push({ index, case_key: caseKey, reason: 'case_key 重复' });
      return;
    }
    seen.add(caseKey);
    if (!raw.input || typeof raw.input !== 'object' || Array.isArray(raw.input)) {
      issues.push({ index, case_key: caseKey, reason: 'input 必须是对象' });
    }
    if (!raw.expected || typeof raw.expected !== 'object' || Array.isArray(raw.expected)) {
      issues.push({ index, case_key: caseKey, reason: 'expected 必须是对象' });
    }
    const weight = raw.weight ?? 1;
    if (!Number.isFinite(Number(weight)) || Number(weight) <= 0) {
      issues.push({ index, case_key: caseKey, reason: 'weight 必须是正数' });
    }
    const severity = raw.severity ?? 'normal';
    if (!(EVAL_SEVERITIES as readonly string[]).includes(String(severity))) {
      issues.push({ index, case_key: caseKey, reason: `severity 非法：${String(severity)}` });
    }
    const assertions = raw.assertions ?? [];
    if (!Array.isArray(assertions)) {
      issues.push({ index, case_key: caseKey, reason: 'assertions 必须是数组' });
    } else {
      assertions.forEach((assertion, i) => {
        const type = (assertion as { type?: unknown } | null)?.type;
        if (!(EVAL_ASSERTION_TYPES as readonly string[]).includes(String(type))) {
          issues.push({ index, case_key: caseKey, reason: `assertions[${i}].type 非法：${String(type)}` });
        }
      });
    }
  });
  return { ok: issues.length === 0, issues };
}

export interface VerdictInput {
  weight: number;
  verdict: EvalVerdict;
  score?: number | null;
  severity?: EvalSeverity;
}

export interface ScoreSummary {
  total: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
  stale: number;
  blockerFailed: number;
  score: number | null;
}

/** 加权通过率；stale/skipped 不计入分母，error 计入分母（不伪造通过） */
export function summarizeVerdicts(items: VerdictInput[]): ScoreSummary {
  const summary: ScoreSummary = {
    total: items.length,
    passed: 0,
    failed: 0,
    errored: 0,
    skipped: 0,
    stale: 0,
    blockerFailed: 0,
    score: null,
  };
  let weighted = 0;
  let denominator = 0;
  for (const item of items) {
    switch (item.verdict) {
      case 'pass':
        summary.passed += 1;
        break;
      case 'fail':
        summary.failed += 1;
        if (item.severity === 'blocker') summary.blockerFailed += 1;
        break;
      case 'error':
        summary.errored += 1;
        break;
      case 'skipped':
        summary.skipped += 1;
        break;
      case 'stale':
        summary.stale += 1;
        break;
    }
    if (item.verdict === 'skipped' || item.verdict === 'stale') continue;
    const weight = Number.isFinite(item.weight) && item.weight > 0 ? item.weight : 1;
    denominator += weight;
    if (item.verdict === 'pass') {
      weighted += weight * (item.score === null || item.score === undefined ? 1 : Math.min(1, Math.max(0, item.score)));
    }
  }
  summary.score = denominator > 0 ? Math.round((weighted / denominator) * 10000) / 10000 : null;
  return summary;
}

export interface QualityGateEvaluation {
  decision: 'pass' | 'report' | 'block';
  blocking: boolean;
  reasons: Array<{ code: string; detail?: unknown }>;
}

export interface QualityGateRunInput {
  id: string;
  status: string;
  set_key: string;
  set_version: number;
  candidate_version: string | null;
  total: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
  stale: number;
  blocker_failed: number;
  regressions: number;
  score: number | null;
  finished_at: string | null;
}

function modeOf(gate: QualityGateConfig): QualityGateMode {
  return gate.mode === 'block' ? 'block' : 'report';
}

/**
 * 发布质量闸门（纯函数）。
 *
 * 分级规则：
 *  - blocker 用例失败：无论模式一律阻断（P0 阻断）；
 *  - 其它阈值不达标：mode=block 阻断，mode=report 只报告；
 *  - 无配置 / 未启用：放行。
 */
export function evaluateQualityGate(input: {
  gate: QualityGateConfig | null;
  run: QualityGateRunInput | null;
  candidateVersion?: string | null;
}): QualityGateEvaluation {
  const { gate, run, candidateVersion } = input;
  if (!gate || !gate.enabled) {
    return { decision: 'pass', blocking: false, reasons: [] };
  }
  const mode = modeOf(gate);
  const reasons: QualityGateEvaluation['reasons'] = [];
  const decide = (code: string, detail?: unknown, forceBlock = false): QualityGateEvaluation => {
    reasons.push({ code, detail });
    const blocking = forceBlock || mode === 'block';
    return { decision: blocking ? 'block' : 'report', blocking, reasons };
  };

  if (!run) return decide('run_missing');
  if (run.status !== 'succeeded') return decide('run_not_succeeded', { status: run.status, run_id: run.id });
  if (candidateVersion && run.candidate_version && run.candidate_version !== candidateVersion) {
    return decide('run_stale_version', {
      run_version: run.candidate_version,
      candidate_version: candidateVersion,
    });
  }

  const required = gate.required_sets ?? [];
  if (required.length > 0) {
    const matched = required.some(
      (item) =>
        item.set_key === run.set_key &&
        (item.min_version === undefined || run.set_version >= item.min_version),
    );
    if (!matched) {
      return decide('required_set_missing', { run_set: run.set_key, run_version: run.set_version });
    }
  }

  // P0：blocker 用例失败直接阻断
  if (run.blocker_failed > 0) {
    return decide('blocker_case_failed', { count: run.blocker_failed }, true);
  }

  const effective = Math.max(1, run.total - run.skipped - run.stale);
  const errorRate = run.errored / effective;
  const passRate = run.score ?? run.passed / effective;
  if (errorRate > gate.max_error_rate) {
    return decide('error_rate_exceeded', { error_rate: errorRate, max: gate.max_error_rate });
  }
  if (passRate < gate.min_pass_rate) {
    return decide('pass_rate_below_min', { pass_rate: passRate, min: gate.min_pass_rate });
  }
  if (run.regressions > gate.max_regressions) {
    return decide('regressions_exceeded', { regressions: run.regressions, max: gate.max_regressions });
  }
  return { decision: 'pass', blocking: false, reasons: [] };
}

/** 闸门结果是否在 TTL 内可用 */
export function isRunFresh(finishedAt: string | null, ttlMinutes: number, now = new Date()): boolean {
  if (!finishedAt) return false;
  const finished = new Date(finishedAt).getTime();
  if (!Number.isFinite(finished)) return false;
  const ttl = Math.max(1, ttlMinutes) * 60_000;
  return now.getTime() - finished <= ttl;
}

/** 负向反馈 100% 入队；正向按 1% 确定性采样（同一 id 结果稳定） */
export function shouldEnqueueAnnotation(kind: FeedbackKind, rating: string | null, feedbackId: string): boolean {
  if (kind !== 'rating') return true;
  if (rating === 'down') return true;
  if (rating !== 'up') return false;
  const bucket = parseInt(sha256(feedbackId).slice(0, 8), 16) % 100;
  return bucket < 1;
}

/** 用户/会话伪名化：sha256(tenant|salt|value) 前 16 位 */
export function pseudonymize(tenantId: string, value: string | null | undefined, salt: string): string | null {
  if (!value) return null;
  return sha256(`${tenantId}|${salt}|${value}`).slice(0, 16);
}

export function severityOf(value: unknown): EvalSeverity {
  return (EVAL_SEVERITIES as readonly string[]).includes(String(value)) ? (value as EvalSeverity) : 'normal';
}

export function assertionWeight(assertion: EvalAssertion): number {
  return Number.isFinite(Number(assertion.weight)) && Number(assertion.weight) > 0
    ? Number(assertion.weight)
    : 1;
}
