import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateAssertions, evaluateAssertionsWithJudge } from './runner';
import { DEFAULT_EVAL_EXECUTORS } from './executors';
import { JUDGE_MODEL_ENV, resolveJudgeModel } from './judge';
import {
  buildQualityExportHeader,
  buildShardContent,
  hashShardContents,
  verifyShardContents,
} from './export';
import { QUALITY_EXPORT_SCHEMA, QUALITY_EXPORT_SCHEMA_VERSION, REDACTION_POLICY_VERSION } from './types';
import {
  evalCasesContentHash,
  evaluateQualityGate,
  isRunFresh,
  pseudonymize,
  shouldEnqueueAnnotation,
  summarizeVerdicts,
  validateEvalCases,
  type QualityGateRunInput,
} from './pure';
import type { EvalAssertion, QualityGateConfig } from './types';

function gate(overrides: Partial<QualityGateConfig> = {}): QualityGateConfig {
  return {
    id: 'kqg_1',
    tenant_id: 't-default',
    target_type: 'agent',
    target_key: 'agt_1',
    required_sets: [{ set_key: 'agent.core', min_version: 1 }],
    min_pass_rate: 0.95,
    max_regressions: 0,
    max_error_rate: 0.02,
    mode: 'block',
    ttl_minutes: 60,
    enabled: true,
    updated_by: null,
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function run(overrides: Partial<QualityGateRunInput> = {}): QualityGateRunInput {
  return {
    id: 'ker_1',
    status: 'succeeded',
    set_key: 'agent.core',
    set_version: 1,
    candidate_version: '3',
    total: 10,
    passed: 10,
    failed: 0,
    errored: 0,
    skipped: 0,
    stale: 0,
    blocker_failed: 0,
    regressions: 0,
    score: 1,
    finished_at: new Date().toISOString(),
    ...overrides,
  };
}

test('evalCasesContentHash 与用例顺序无关，内容变化会变', () => {
  const a = [
    { case_key: 'b', input: { q: 2 }, expected: { answer: 'x' } },
    { case_key: 'a', input: { q: 1 }, expected: { answer: 'y' } },
  ];
  const b = [...a].reverse();
  assert.equal(evalCasesContentHash(a), evalCasesContentHash(b));
  const changed = [{ ...a[0], expected: { answer: 'z' } }, a[1]];
  assert.notEqual(evalCasesContentHash(a), evalCasesContentHash(changed));
});

test('validateEvalCases 拒绝空集、重复 case_key 与非法 severity', () => {
  assert.equal(validateEvalCases([]).ok, false);
  const duplicate = validateEvalCases([
    { case_key: 'a', input: {}, expected: {} },
    { case_key: 'a', input: {}, expected: {} },
  ]);
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.issues.map((item) => item.reason).join(','), /重复/);
  const badSeverity = validateEvalCases([
    { case_key: 'a', input: {}, expected: {}, severity: 'urgent' },
  ]);
  assert.equal(badSeverity.ok, false);
});

test('summarizeVerdicts 加权计算，stale/skipped 不进分母，error 计入分母', () => {
  const summary = summarizeVerdicts([
    { weight: 1, verdict: 'pass' },
    { weight: 1, verdict: 'pass' },
    { weight: 2, verdict: 'fail' },
    { weight: 5, verdict: 'skipped' },
    { weight: 5, verdict: 'stale' },
    { weight: 1, verdict: 'error' },
  ]);
  assert.equal(summary.total, 6);
  assert.equal(summary.passed, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.errored, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.stale, 1);
  // (1+1) / (1+1+2+1) = 0.4
  assert.equal(summary.score, 0.4);
});

test('summarizeVerdicts 统计 blocker 失败', () => {
  const summary = summarizeVerdicts([
    { weight: 1, verdict: 'fail', severity: 'blocker' },
    { weight: 1, verdict: 'pass' },
  ]);
  assert.equal(summary.blockerFailed, 1);
  assert.equal(summary.score, 0.5);
});

test('evaluateQualityGate：无配置放行，无 run 按模式报告/阻断', () => {
  assert.equal(evaluateQualityGate({ gate: null, run: null }).decision, 'pass');
  assert.equal(evaluateQualityGate({ gate: gate({ enabled: false }), run: null }).decision, 'pass');
  assert.equal(evaluateQualityGate({ gate: gate({ mode: 'report' }), run: null }).decision, 'report');
  const blocked = evaluateQualityGate({ gate: gate(), run: null });
  assert.equal(blocked.decision, 'block');
  assert.equal(blocked.reasons[0].code, 'run_missing');
});

test('evaluateQualityGate：P0 blocker 失败在 report 模式也阻断', () => {
  const result = evaluateQualityGate({
    gate: gate({ mode: 'report' }),
    run: run({ blocker_failed: 1, failed: 1, passed: 9, score: 0.9 }),
  });
  assert.equal(result.decision, 'block');
  assert.equal(result.reasons[0].code, 'blocker_case_failed');
});

test('evaluateQualityGate：阈值不达标按模式报告或阻断', () => {
  const lowScore = run({ passed: 8, failed: 2, score: 0.8 });
  assert.equal(evaluateQualityGate({ gate: gate({ mode: 'report' }), run: lowScore }).decision, 'report');
  assert.equal(evaluateQualityGate({ gate: gate(), run: lowScore }).decision, 'block');
  const regressed = run({ regressions: 2 });
  const result = evaluateQualityGate({ gate: gate({ max_regressions: 1 }), run: regressed });
  assert.equal(result.decision, 'block');
  assert.equal(result.reasons[0].code, 'regressions_exceeded');
});

test('evaluateQualityGate：候选版本不一致 / 运行未成功 / 必跑集缺失', () => {
  const stale = evaluateQualityGate({
    gate: gate(),
    run: run({ candidate_version: '2' }),
    candidateVersion: '3',
  });
  assert.equal(stale.reasons[0].code, 'run_stale_version');
  const failedRun = evaluateQualityGate({ gate: gate(), run: run({ status: 'failed' }) });
  assert.equal(failedRun.reasons[0].code, 'run_not_succeeded');
  const missingSet = evaluateQualityGate({
    gate: gate({ required_sets: [{ set_key: 'other', min_version: 1 }] }),
    run: run(),
  });
  assert.equal(missingSet.reasons[0].code, 'required_set_missing');
});

test('isRunFresh 按 TTL 判断', () => {
  const now = new Date('2026-12-02T00:00:00.000Z');
  assert.equal(isRunFresh('2026-12-01T23:30:00.000Z', 60, now), true);
  assert.equal(isRunFresh('2026-12-01T22:00:00.000Z', 60, now), false);
  assert.equal(isRunFresh(null, 60, now), false);
});

test('shouldEnqueueAnnotation：负向与纠错必进，正向约 1% 采样且确定性', () => {
  assert.equal(shouldEnqueueAnnotation('rating', 'down', 'kfb_1'), true);
  assert.equal(shouldEnqueueAnnotation('correction', null, 'kfb_1'), true);
  const hits = Array.from({ length: 2000 }, (_, i) => `kfb_${i}`).filter((id) =>
    shouldEnqueueAnnotation('rating', 'up', id),
  );
  assert.ok(hits.length > 0 && hits.length < 100, `sampled=${hits.length}`);
  assert.equal(shouldEnqueueAnnotation('rating', 'up', 'kfb_42'), shouldEnqueueAnnotation('rating', 'up', 'kfb_42'));
});

test('pseudonymize 稳定且随租户隔离', () => {
  const a = pseudonymize('t-1', 'user-1', 'salt');
  assert.equal(a, pseudonymize('t-1', 'user-1', 'salt'));
  assert.notEqual(a, pseudonymize('t-2', 'user-1', 'salt'));
  assert.equal(a?.length, 16);
  assert.equal(pseudonymize('t-1', null, 'salt'), null);
});

test('evaluateAssertions：规则断言与未配置 judge', () => {
  const output = {
    answer: '退款 1-3 个工作日到账',
    toolCalls: [{ tool: 'expense.query' }],
    citations: [{ ref: 'kb:kb_1:doc_2:chunk_3' }],
  };
  const assertions: EvalAssertion[] = [
    { type: 'contains', value: '工作日' },
    { type: 'not_contains', value: '7 天' },
    { type: 'regex', value: '1-3' },
    { type: 'tool_calls', value: ['expense.query'] },
    { type: 'citation', mode: 'all_valid' },
  ];
  const ok = evaluateAssertions({}, assertions, output);
  assert.equal(ok.verdict, 'pass');
  assert.equal(ok.score, 1);

  const fail = evaluateAssertions({}, [{ type: 'contains', value: '7 天' }], output);
  assert.equal(fail.verdict, 'fail');
  assert.equal(fail.score, 0);

  const judgeOnly = evaluateAssertions({}, [{ type: 'llm_judge', rubric_key: 'x' }], output);
  assert.equal(judgeOnly.verdict, 'pass');
  assert.equal(judgeOnly.results[0].skipped, true);
});

test('evaluateAssertions：expected 中的 must_contain 会自动派生断言', () => {
  const result = evaluateAssertions(
    { must_contain: ['工作日'], must_not_contain: ['无法退款'] },
    [],
    { answer: '1-3 个工作日到账' },
  );
  assert.equal(result.verdict, 'pass');
  const failed = evaluateAssertions(
    { must_contain: ['7 天'] },
    [],
    { answer: '1-3 个工作日到账' },
  );
  assert.equal(failed.verdict, 'fail');
});

test('默认执行器覆盖 agent / scenario / proposal', () => {
  assert.deepEqual(Object.keys(DEFAULT_EVAL_EXECUTORS).sort(), ['agent', 'proposal', 'scenario']);
});

test('judge：未配置模型时不判 pass；断言 model 优先于环境变量', () => {
  const original = process.env[JUDGE_MODEL_ENV];
  delete process.env[JUDGE_MODEL_ENV];
  try {
    assert.equal(resolveJudgeModel({ type: 'llm_judge' }), null);
    assert.equal(resolveJudgeModel({ type: 'llm_judge', model: 'judge-a' }), 'judge-a');
    process.env[JUDGE_MODEL_ENV] = 'judge-env';
    assert.equal(resolveJudgeModel({ type: 'llm_judge' }), 'judge-env');
  } finally {
    if (original === undefined) delete process.env[JUDGE_MODEL_ENV];
    else process.env[JUDGE_MODEL_ENV] = original;
  }
});

test('evaluateAssertionsWithJudge：judge 结论参与加权，未配置仍 skipped', async () => {
  const output = { answer: '1-3 个工作日到账' };
  const assertions: EvalAssertion[] = [
    { type: 'contains', value: '工作日', weight: 1 },
    { type: 'llm_judge', rubric_key: 'correctness', weight: 3 },
  ];

  const unjudged = await evaluateAssertionsWithJudge({}, assertions, output, null);
  assert.equal(unjudged.verdict, 'pass');
  assert.equal(unjudged.score, 1);
  assert.equal(unjudged.results[1].skipped, true);

  const judgedPass = await evaluateAssertionsWithJudge({}, assertions, output, async () => ({
    ok: true,
    detail: 'judge: ok',
  }));
  assert.equal(judgedPass.verdict, 'pass');
  assert.equal(judgedPass.results[1].skipped, false);

  const judgedFail = await evaluateAssertionsWithJudge({}, assertions, output, async () => ({
    ok: false,
    detail: 'judge: wrong',
  }));
  assert.equal(judgedFail.verdict, 'fail');
  assert.equal(judgedFail.score, 0.25);
});

test('导出分片：拼接后的内容与单份 body 完全一致', () => {
  const records = [
    { type: 'badcase', id: 'b1', summary: '第一条' },
    { type: 'badcase', id: 'b2', summary: '第二条' },
    { type: 'feedback', id: 'f1', summary: '第三条' },
  ];
  const full = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  const shards = [buildShardContent(records.slice(0, 1)), buildShardContent(records.slice(1, 3))];

  assert.equal(shards.join(''), full);
  assert.equal(hashShardContents(shards), hashShardContents([full]));
  assert.equal(buildShardContent([]), '');
});

test('导出分片：header 契约与拼接 sha256 可复核', () => {
  const records = Array.from({ length: 5 }, (_, i) => ({ type: 'badcase', id: `b${i}` }));
  const shards = [buildShardContent(records.slice(0, 2)), buildShardContent(records.slice(2))];
  const contentSha256 = hashShardContents(shards);
  const header = buildQualityExportHeader({
    tenantId: 't-default',
    exportId: 'kqx_test',
    generatedAt: '2026-01-01T00:00:00.000Z',
    selector: { sources: ['badcase'] },
    purpose: 'audit',
    rowCount: records.length,
    contentSha256,
    redactionUnresolved: 0,
    redactionRules: ['email'],
  });
  const redaction = header.redaction as {
    policy_version: string;
    rules: string[];
    mode: string;
    unresolved: number;
  };

  assert.equal(header.schema, QUALITY_EXPORT_SCHEMA);
  assert.equal(header.version, QUALITY_EXPORT_SCHEMA_VERSION);
  assert.equal(header.row_count, records.length);
  assert.equal(header.content_sha256, contentSha256);
  assert.equal(redaction.policy_version, REDACTION_POLICY_VERSION);
  assert.deepEqual(redaction.rules, ['email']);

  assert.deepEqual(verifyShardContents(shards, contentSha256), {
    consistent: true,
    actualSha256: contentSha256,
  });

  const tampered = [shards[0], `${shards[1]} `];
  const checked = verifyShardContents(tampered, contentSha256);
  assert.equal(checked.consistent, false);
  assert.notEqual(checked.actualSha256, contentSha256);
});
