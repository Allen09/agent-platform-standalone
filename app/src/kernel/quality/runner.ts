import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import type { KernelActor, MeterReservation } from '../contracts';
import { KernelError } from '../errors';
import { createJobsApi } from '../jobs';
import { createMeterApi } from '../metering';
import { createQuotaApi } from '../quota';
import { createTraceApi } from '../observability';
import { newId, pickField } from '../util';
import { isEvalCaseStale, loadEvalCases } from './eval-sets';
import { runLlmJudge, type JudgeResolution } from './judge';
import {
  assertionWeight,
  severityOf,
  summarizeVerdicts,
  type ScoreSummary,
  type VerdictInput,
} from './pure';
import {
  type EvalAssertion,
  type EvalCaseRecord,
  type EvalRunRecord,
  type EvalTargetExecutor,
  type EvalTargetOutput,
  type EvalVerdict,
  type QualityTargetType,
} from './types';

const QUALITY_SCENARIO = 'kernel.quality';
const JOB_KIND = 'quality.regression';
const DEFAULT_CASE_TIMEOUT_MS = 30_000;

type Row = Record<string, unknown>;

const executors = new Map<string, EvalTargetExecutor>();
let defaultsLoaded = false;

/** 被测目标执行器由调用方注册；默认三类（agent/scenario/proposal）在首次执行时懒加载注册 */
export function registerEvalTargetExecutor(targetType: string, executor: EvalTargetExecutor): void {
  executors.set(targetType, executor);
}

export function resetEvalTargetExecutorsForTest(): void {
  executors.clear();
  defaultsLoaded = false;
}

async function ensureDefaultExecutors(): Promise<void> {
  if (defaultsLoaded) return;
  defaultsLoaded = true;
  try {
    const { registerDefaultEvalExecutors } = await import('./executors');
    registerDefaultEvalExecutors(registerEvalTargetExecutor);
  } catch (err) {
    // 加载失败不伪造成通过：后续仍按 executor_not_registered 记录失败
    console.warn('[kernel/quality] 默认执行器加载失败:', err instanceof Error ? err.message : err);
  }
}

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

function mapRun(row: Row): EvalRunRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    trigger_kind: String(row.trigger_kind),
    target_type: String(row.target_type),
    target_key: String(row.target_key),
    candidate_version: row.candidate_version == null ? null : String(row.candidate_version),
    baseline_version: row.baseline_version == null ? null : String(row.baseline_version),
    set_id: String(row.set_id),
    set_key: String(row.set_key ?? ''),
    set_version: Number(row.set_version),
    baseline_run_id: row.baseline_run_id == null ? null : String(row.baseline_run_id),
    status: String(row.status) as EvalRunRecord['status'],
    total: Number(row.total),
    passed: Number(row.passed),
    failed: Number(row.failed),
    errored: Number(row.errored),
    skipped: Number(row.skipped),
    stale: Number(row.stale),
    blocker_failed: Number(row.blocker_failed),
    regressions: Number(row.regressions),
    improvements: Number(row.improvements),
    score: row.score == null ? null : Number(row.score),
    gate_decision: row.gate_decision == null ? null : String(row.gate_decision),
    cost_units: Number(row.cost_units),
    trace_id: row.trace_id == null ? null : String(row.trace_id),
    idempotency_key: row.idempotency_key == null ? null : String(row.idempotency_key),
    last_error: row.last_error == null ? null : String(row.last_error),
    requested_by: row.requested_by == null ? null : String(row.requested_by),
    started_at: isoOrNull(row.started_at),
    finished_at: isoOrNull(row.finished_at),
    created_at: iso(row.created_at),
  };
}

export interface CreateEvalRunInput {
  tenantId: string;
  targetType: QualityTargetType;
  targetKey: string;
  candidateVersion?: string | null;
  baselineVersion?: string | null;
  setKey: string;
  setVersion: number;
  setId: string;
  triggerKind?: string;
  requestedBy?: string | null;
  idempotencyKey?: string | null;
  enqueue?: boolean;
}

export async function createEvalRun(input: CreateEvalRunInput): Promise<{ run: EvalRunRecord; jobId: string | null }> {
  const id = newId('ker');
  const idempotencyKey =
    input.idempotencyKey ??
    `${input.targetType}:${input.targetKey}:${input.candidateVersion ?? 'current'}:${input.setKey}:${input.setVersion}`;
  const { rows } = await queryDb<Row>(
    `INSERT INTO kernel_eval_runs
       (id, tenant_id, trigger_kind, target_type, target_key, candidate_version, baseline_version,
        set_id, set_key, set_version, idempotency_key, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [
      id,
      input.tenantId,
      input.triggerKind ?? 'manual',
      input.targetType,
      input.targetKey,
      input.candidateVersion ?? null,
      input.baselineVersion ?? null,
      input.setId,
      input.setKey,
      input.setVersion,
      idempotencyKey,
      input.requestedBy ?? null,
    ],
  );
  if (rows[0]) {
    const run = mapRun(rows[0]);
    let jobId: string | null = null;
    if (input.enqueue !== false) {
      const job = await createJobsApi(input.tenantId).enqueue({
        kind: JOB_KIND,
        payload: { run_id: run.id },
        idempotencyKey: `quality-run:${run.id}`,
        maxAttempts: 2,
      });
      jobId = job.id;
    }
    return { run, jobId };
  }
  const existing = await queryDb<Row>(
    `SELECT * FROM kernel_eval_runs WHERE tenant_id = $1 AND idempotency_key = $2 LIMIT 1`,
    [input.tenantId, idempotencyKey],
  );
  return { run: mapRun(existing.rows[0]), jobId: null };
}

export async function getEvalRun(tenantId: string, runId: string): Promise<EvalRunRecord | null> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_eval_runs WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [runId, tenantId],
  );
  return rows[0] ? mapRun(rows[0]) : null;
}

export async function listEvalRuns(input: {
  tenantId: string;
  targetType?: string | null;
  targetKey?: string | null;
  limit?: number;
}): Promise<EvalRunRecord[]> {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 50), 200));
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_eval_runs
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR target_type = $2)
        AND ($3::text IS NULL OR target_key = $3)
      ORDER BY created_at DESC
      LIMIT $4`,
    [input.tenantId, input.targetType ?? null, input.targetKey ?? null, limit],
  );
  return rows.map(mapRun);
}

function outputField(output: EvalTargetOutput, field: string | undefined): unknown {
  const target = field && field !== 'answer'
    ? pickField(output as unknown as Record<string, unknown>, field)
    : output.answer;
  return target;
}

export interface AssertionResult {
  type: string;
  ok: boolean;
  skipped: boolean;
  detail: string;
  weight: number;
}

/** judge 回调：返回 null 表示未配置 judge（不伪造通过），抛错表示 judge 执行失败 */
export type AssertionJudge = (input: {
  assertion: EvalAssertion;
  output: EvalTargetOutput;
  expected: Record<string, unknown>;
}) => Promise<JudgeResolution | null>;

export interface AssertionEvaluation {
  verdict: EvalVerdict;
  score: number | null;
  results: AssertionResult[];
}

export function evaluateAssertions(
  expected: Record<string, unknown>,
  assertions: EvalAssertion[],
  output: EvalTargetOutput,
): AssertionEvaluation {
  return evaluateAssertionsCore(expected, assertions, output, null);
}

/** 带 judge 的异步判定：仅对 llm_judge 断言调用模型，其余规则判定保持不变 */
export async function evaluateAssertionsWithJudge(
  expected: Record<string, unknown>,
  assertions: EvalAssertion[],
  output: EvalTargetOutput,
  judge: AssertionJudge | null,
): Promise<AssertionEvaluation> {
  const list = assertions.length > 0 ? assertions : deriveAssertions(expected);
  if (!judge || !list.some((item) => item.type === 'llm_judge')) {
    return evaluateAssertions(expected, assertions, output);
  }
  const judged = new Map<number, JudgeResolution | null>();
  for (let index = 0; index < list.length; index += 1) {
    const assertion = list[index];
    if (assertion.type !== 'llm_judge') continue;
    judged.set(index, await judge({ assertion, output, expected }));
  }
  return evaluateAssertionsCore(expected, assertions, output, judged);
}

function evaluateAssertionsCore(
  expected: Record<string, unknown>,
  assertions: EvalAssertion[],
  output: EvalTargetOutput,
  judged: Map<number, JudgeResolution | null> | null,
): AssertionEvaluation {
  const list: EvalAssertion[] = assertions.length > 0 ? assertions : deriveAssertions(expected);
  if (list.length === 0) {
    return { verdict: 'pass', score: null, results: [] };
  }
  const results: AssertionResult[] = [];
  let total = 0;
  let passedWeight = 0;
  let hasError = false;

  for (let index = 0; index < list.length; index += 1) {
    const assertion = list[index];
    const weight = assertionWeight(assertion);
    const fieldValue = outputField(output, assertion.field);
    const text = typeof fieldValue === 'string' ? fieldValue : JSON.stringify(fieldValue ?? '');
    let ok = false;
    let skipped = false;
    let detail = '';

    switch (assertion.type) {
      case 'exact':
        ok = text === String(assertion.value ?? '');
        detail = ok ? 'exact match' : 'exact mismatch';
        break;
      case 'contains':
        ok = text.includes(String(assertion.value ?? ''));
        detail = ok ? 'contains' : 'missing expected text';
        break;
      case 'not_contains':
        ok = !text.includes(String(assertion.value ?? ''));
        detail = ok ? 'absent' : 'contains forbidden text';
        break;
      case 'regex': {
        try {
          ok = new RegExp(String(assertion.value ?? '')).test(text);
          detail = ok ? 'regex match' : 'regex mismatch';
        } catch {
          detail = 'invalid regex';
        }
        break;
      }
      case 'json_path': {
        const actual = pickField(output as unknown as Record<string, unknown>, String(assertion.value ?? ''));
        ok = actual !== undefined && String(actual) === String((assertion as { expected?: unknown }).expected ?? actual);
        detail = ok ? 'json path ok' : 'json path mismatch';
        break;
      }
      case 'citation': {
        const citations = output.citations ?? [];
        if (assertion.mode === 'required') {
          ok = citations.length > 0;
        } else {
          ok = citations.every((item) => typeof item.ref === 'string' && item.ref.length > 0);
        }
        detail = ok ? 'citations ok' : 'citation invalid';
        break;
      }
      case 'tool_calls': {
        const expectedTools = Array.isArray(assertion.value)
          ? (assertion.value as unknown[]).map(String)
          : Array.isArray(expected.expected_tool_calls)
            ? (expected.expected_tool_calls as Array<Record<string, unknown>>).map((item) => String(item.tool ?? ''))
            : [];
        const actualTools = new Set((output.toolCalls ?? []).map((item) => item.tool));
        ok = expectedTools.every((tool) => actualTools.has(tool));
        detail = ok ? 'tool calls ok' : `missing tools: ${expectedTools.filter((t) => !actualTools.has(t)).join(',')}`;
        break;
      }
      case 'llm_judge': {
        const resolution = judged ? judged.get(index) ?? null : null;
        if (!resolution) {
          // judge 未配置：如实 skipped（从分母剔除），不伪造通过
          skipped = true;
          detail = 'judge_not_configured';
        } else {
          ok = resolution.ok;
          detail = resolution.detail;
        }
        break;
      }
      default:
        detail = 'unknown assertion';
    }

    total += weight;
    if (skipped) {
      results.push({ type: assertion.type, ok: false, skipped: true, detail, weight });
      total -= weight;
      continue;
    }
    if (ok) passedWeight += weight;
    if (assertion.type === 'regex' && detail === 'invalid regex') hasError = true;
    results.push({ type: assertion.type, ok, skipped: false, detail, weight });
  }

  if (hasError) {
    return { verdict: 'error', score: null, results };
  }
  if (total === 0) {
    return { verdict: 'pass', score: null, results };
  }
  const score = Math.round((passedWeight / total) * 10000) / 10000;
  return { verdict: score >= 0.9999 ? 'pass' : 'fail', score, results };
}

function deriveAssertions(expected: Record<string, unknown>): EvalAssertion[] {
  const list: EvalAssertion[] = [];
  if (Array.isArray(expected.must_contain)) {
    expected.must_contain.forEach((value) => list.push({ type: 'contains', value }));
  }
  if (Array.isArray(expected.must_not_contain)) {
    expected.must_not_contain.forEach((value) => list.push({ type: 'not_contains', value }));
  }
  if (Array.isArray(expected.expected_tool_calls)) {
    list.push({ type: 'tool_calls', mode: 'superset' });
  }
  if (Array.isArray(expected.expected_citations)) {
    list.push({ type: 'citation', mode: 'all_valid' });
  }
  return list;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`case timeout after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** 最近一次成功的基线运行（按 case_key 对比回归/改进） */
async function baselineVerdicts(tenantId: string, run: EvalRunRecord): Promise<Map<string, string>> {
  let baselineId = run.baseline_run_id;
  if (!baselineId && run.baseline_version) {
    const { rows } = await queryDb<Row>(
      `SELECT id FROM kernel_eval_runs
        WHERE tenant_id = $1 AND target_type = $2 AND target_key = $3
          AND candidate_version = $4 AND status = 'succeeded'
        ORDER BY finished_at DESC NULLS LAST LIMIT 1`,
      [tenantId, run.target_type, run.target_key, run.baseline_version],
    );
    baselineId = rows[0] ? String(rows[0].id) : null;
  }
  if (!baselineId) return new Map();
  const { rows } = await queryDb<{ case_key: string; verdict: string }>(
    `SELECT case_key, verdict FROM kernel_eval_case_results WHERE run_id = $1 AND tenant_id = $2`,
    [baselineId, tenantId],
  );
  return new Map(rows.map((row) => [row.case_key, row.verdict]));
}

export interface ExecuteEvalRunOptions {
  executor?: EvalTargetExecutor;
  caseTimeoutMs?: number;
  actor?: KernelActor | { id: string; role: string } | null;
  /** 覆盖默认 judge（测试注入用）；默认按 QUALITY_JUDGE_MODEL / 断言 model 调用模型 */
  judge?: AssertionJudge | null;
}

/**
 * 执行一次回归：逐用例执行（顺序执行，单例超时），失败不伪造通过。
 * 没有注册目标执行器时整次运行失败（QUALITY_EXECUTOR_UNAVAILABLE）。
 */
export async function executeEvalRun(
  tenantId: string,
  runId: string,
  opts: ExecuteEvalRunOptions = {},
): Promise<EvalRunRecord> {
  const run = await getEvalRun(tenantId, runId);
  if (!run) throw new KernelError('QUALITY_RUN_NOT_FOUND', `回归运行不存在：${runId}`);
  if (run.status !== 'queued') return run;

  await queryDb(
    `UPDATE kernel_eval_runs
        SET status = 'running', started_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND status = 'queued'`,
    [runId, tenantId],
  );

  const cases = await loadEvalCases({ setId: run.set_id, version: run.set_version });
  await ensureDefaultExecutors();
  const executor = opts.executor ?? executors.get(run.target_type);
  const judge: AssertionJudge | null =
    opts.judge === undefined
      ? (input) => runLlmJudge(input)
      : opts.judge;
  const meter = createMeterApi({ tenantId, scenarioKey: QUALITY_SCENARIO, getInstanceId: () => runId });
  const trace = createTraceApi({
    scenarioKey: QUALITY_SCENARIO,
    tenantId,
    getInstanceId: () => runId,
    getRunId: () => runId,
  });

  let meterReservation: MeterReservation | null = null;
  let quotaReservation: Awaited<ReturnType<ReturnType<typeof createQuotaApi>['reserve']>> | null = null;
  const quota = createQuotaApi({
    scenarioKey: QUALITY_SCENARIO,
    actor: (opts.actor ?? { id: run.requested_by ?? 'system', role: 'admin', teamId: null }) as KernelActor,
    tenantId,
    getOrgUnitId: () => null,
    getInstanceId: () => runId,
  });
  try {
    meterReservation = await meter.reserve('eval_cases', Math.max(1, cases.length));
  } catch (err) {
    if ((err as { code?: string }).code !== 'QUOTA_POLICY_NOT_FOUND') throw err;
  }
  try {
    quotaReservation = await quota.reserve({ metric: 'eval_cases', amount: Math.max(1, cases.length) });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== 'QUOTA_POLICY_NOT_FOUND') throw err;
  }

  const verdictInputs: VerdictInput[] = [];
  const results: Array<{
    case: EvalCaseRecord;
    verdict: EvalVerdict;
    score: number | null;
    detail: Record<string, unknown>;
  }> = [];
  let costUnits = 0;
  let fatal: string | null = null;

  await trace.event('quality.run.started', 'quality.regression', {
    run_id: runId,
    target: `${run.target_type}:${run.target_key}`,
    set: `${run.set_key}@${run.set_version}`,
    cases: cases.length,
  });

  for (const item of cases) {
    if (fatal) {
      results.push({ case: item, verdict: 'skipped', score: null, detail: { reason: 'run_aborted' } });
      verdictInputs.push({ weight: item.weight, verdict: 'skipped', severity: item.severity });
      continue;
    }
    const stale = await isEvalCaseStale(tenantId, item.input);
    if (stale) {
      results.push({ case: item, verdict: 'stale', score: null, detail: { reason: 'kb_snapshot_drift' } });
      verdictInputs.push({ weight: item.weight, verdict: 'stale', severity: item.severity });
      continue;
    }
    if (!executor) {
      fatal = 'executor_not_registered';
      results.push({ case: item, verdict: 'error', score: null, detail: { reason: fatal } });
      verdictInputs.push({ weight: item.weight, verdict: 'error', severity: item.severity });
      continue;
    }
    const started = Date.now();
    try {
      const output = await withTimeout(
        executor({
          tenantId,
          targetType: run.target_type as QualityTargetType,
          targetKey: run.target_key,
          candidateVersion: run.candidate_version,
          caseKey: item.case_key,
          input: item.input,
          expected: item.expected,
        }),
        opts.caseTimeoutMs ?? DEFAULT_CASE_TIMEOUT_MS,
      );
      const evaluated = await evaluateAssertionsWithJudge(item.expected, item.assertions, output, judge);
      const verdict: EvalVerdict = evaluated.verdict;
      results.push({
        case: item,
        verdict,
        score: evaluated.score,
        detail: {
          latency_ms: Date.now() - started,
          assertions: evaluated.results,
        },
      });
      verdictInputs.push({ weight: item.weight, verdict, score: evaluated.score, severity: severityOf(item.severity) });
      costUnits += Number(output.costUnits ?? 0);
    } catch (err) {
      results.push({
        case: item,
        verdict: 'error',
        score: null,
        detail: {
          latency_ms: Date.now() - started,
          error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
        },
      });
      verdictInputs.push({ weight: item.weight, verdict: 'error', severity: severityOf(item.severity) });
    }
  }

  const summary: ScoreSummary = summarizeVerdicts(verdictInputs);
  const baseline = await baselineVerdicts(tenantId, run);
  let regressions = 0;
  let improvements = 0;
  for (const item of results) {
    const before = baseline.get(item.case.case_key);
    if (!before) continue;
    if (item.verdict === 'fail' && before === 'pass') regressions += 1;
    if (item.verdict === 'pass' && before === 'fail') improvements += 1;
  }

  for (let i = 0; i < results.length; i += 1) {
    const item = results[i];
    await queryDb(
      `INSERT INTO kernel_eval_case_results
         (id, tenant_id, run_id, case_id, case_key, verdict, score, severity, detail, latency_ms, cost_units)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)
       ON CONFLICT (run_id, case_key) DO NOTHING`,
      [
        newId('keres'),
        tenantId,
        runId,
        item.case.id,
        item.case.case_key,
        item.verdict,
        item.score,
        item.case.severity,
        JSON.stringify(item.detail),
        typeof item.detail.latency_ms === 'number' ? item.detail.latency_ms : null,
        0,
      ],
    );
  }

  const status: EvalRunRecord['status'] = fatal ? 'failed' : 'succeeded';
  const { rows } = await queryDb<Row>(
    `UPDATE kernel_eval_runs
        SET status = $3, total = $4, passed = $5, failed = $6, errored = $7, skipped = $8,
            stale = $9, blocker_failed = $10, regressions = $11, improvements = $12,
            score = $13, cost_units = $14, last_error = $15, finished_at = NOW()
      WHERE id = $1 AND tenant_id = $2
      RETURNING *`,
    [
      runId,
      tenantId,
      status,
      summary.total,
      summary.passed,
      summary.failed,
      summary.errored,
      summary.skipped,
      summary.stale,
      summary.blockerFailed,
      regressions,
      improvements,
      summary.score,
      costUnits,
      fatal,
    ],
  );

  // 实结：只结算真正执行的用例（stale/skipped 不收费）
  const executedCases = summary.passed + summary.failed + summary.errored;
  if (meterReservation) {
    await meter.settle(meterReservation, executedCases);
  }
  if (quotaReservation) {
    await quota.settle(quotaReservation, executedCases);
  }
  if (costUnits > 0) {
    try {
      await meter.record('cost_units', costUnits);
    } catch (err) {
      console.warn('[kernel/quality] cost meter failed:', err instanceof Error ? err.message : err);
    }
  }

  await trace.event('quality.run.finished', 'quality.regression', {
    run_id: runId,
    status,
    total: summary.total,
    passed: summary.passed,
    failed: summary.failed,
    errored: summary.errored,
    stale: summary.stale,
    score: summary.score,
  });

  try {
    await createAuditApi({ scenarioKey: QUALITY_SCENARIO, tenantId }).append({
      category: 'decision',
      action: 'quality.run.finished',
      actor: opts.actor ? { id: opts.actor.id, role: String(opts.actor.role) } : null,
      resourceType: 'kernel_eval_run',
      resourceId: runId,
      result: status === 'succeeded' ? 'success' : 'failure',
      payload: {
        target: `${run.target_type}:${run.target_key}`,
        candidate_version: run.candidate_version,
        set: `${run.set_key}@${run.set_version}`,
        status,
        total: summary.total,
        passed: summary.passed,
        failed: summary.failed,
        errored: summary.errored,
        stale: summary.stale,
        score: summary.score,
        regressions,
        improvements,
        last_error: fatal,
      },
    });
  } catch (err) {
    console.warn('[kernel/quality] run audit failed:', err instanceof Error ? err.message : err);
  }

  return mapRun(rows[0]);
}

/** 队列 worker：抢占并执行 quality.regression 任务 */
export async function processQualityRegressionJobs(input: {
  tenantId: string;
  workerId?: string;
  limit?: number;
}): Promise<{ processed: number; failed: number }> {
  const workerId = input.workerId ?? `quality-worker:${process.pid}`;
  const jobs = await createJobsApi(input.tenantId).claimDue(JOB_KIND, Math.max(1, input.limit ?? 5), workerId);
  let processed = 0;
  let failed = 0;
  for (const job of jobs) {
    const runId = typeof job.payload.run_id === 'string' ? job.payload.run_id : null;
    try {
      if (!runId) throw new Error('missing run_id');
      const result = await executeEvalRun(input.tenantId, runId);
      if (result.status === 'failed') {
        failed += 1;
        await createJobsApi(input.tenantId).fail(job.id, result.last_error ?? 'run_failed');
      } else {
        processed += 1;
        await createJobsApi(input.tenantId).complete(job.id);
      }
    } catch (err) {
      failed += 1;
      await createJobsApi(input.tenantId).fail(job.id, err instanceof Error ? err.message : String(err));
    }
  }
  return { processed, failed };
}
