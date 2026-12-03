import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PolicyArbitration } from '../contracts';
import {
  applyInterlockTriggers,
  evaluateSignalCondition,
  mapBindingInputs,
  summarizeInterlockStats,
  validateInterlockCondition,
} from './index';
import type { InterlockDefinition, InterlockEvaluationRow, InterlockTrigger } from './types';

function definition(overrides: Partial<InterlockDefinition> = {}): InterlockDefinition {
  return {
    id: 'sil_def_1',
    tenant_id: 't-default',
    interlock_key: 'BF_TAP_OVERHEAT',
    name: '高炉铁水超温',
    description: null,
    scenario_key: null,
    policy_key: null,
    policy_version: 0,
    line_id: null,
    severity: 'critical',
    action: 'shutdown',
    requires_approval: true,
    approver_role: 'admin',
    condition: {
      type: 'rule',
      field: 'mechanism.BF1.T_tap',
      op: 'gt',
      value: 1550,
    },
    signal_keys: [],
    enabled: true,
    version: 1,
    created_by: null,
    ...overrides,
  };
}

function trigger(overrides: Partial<InterlockTrigger> = {}): InterlockTrigger {
  return {
    key: 'BF_TAP_OVERHEAT',
    name: '高炉铁水超温',
    severity: 'critical',
    action: 'shutdown',
    requiresApproval: true,
    approverRole: 'admin',
    matchedPaths: ['condition'],
    message: '高炉铁水超温（BF_TAP_OVERHEAT）触发',
    ...overrides,
  };
}

function arbitration(overrides: Partial<PolicyArbitration> = {}): PolicyArbitration {
  return {
    decision: 'allow',
    policyKey: 'steel.gate',
    version: 1,
    hits: [],
    inputDigest: 'digest',
    constraintNote: null,
    approvalRequiredBy: null,
    safetyLevel: 'low',
    softBlocked: false,
    applicable: true,
    ...overrides,
  };
}

test('联锁条件：允许 rule/all/any/not，禁止 aggregate 与脚本', () => {
  assert.deepEqual(
    validateInterlockCondition({
      type: 'all',
      of: [
        { type: 'rule', field: 'signal.temp.value', op: 'gt', value: 1500 },
        { type: 'rule', field: 'mechanism.BF1.T_tap', op: 'gt', value: 1550 },
      ],
    }),
    [],
  );

  const aggregate = validateInterlockCondition({
    type: 'aggregate',
    source: 'instances',
    window_seconds: 3600,
    metric: 'count',
    op: 'gt',
    value: 3,
  });
  assert.ok(aggregate.some((issue) => /不支持 aggregate/.test(issue.message)));

  const script = validateInterlockCondition({ type: 'script', code: 'return true' });
  assert.ok(script.some((issue) => /不支持的条件类型/.test(issue.message)));
});

test('联锁求值：规则越限触发，缺失按 fail-closed 触发', () => {
  const hit = evaluateSignalCondition(
    { type: 'rule', field: 'mechanism.BF1.T_tap', op: 'gt', value: 1550 },
    { mechanism: { BF1: { T_tap: 1568 } } },
  );
  assert.equal(hit.matched, true);
  assert.deepEqual(hit.matchedPaths, ['mechanism.BF1.T_tap']);

  const missing = evaluateSignalCondition(
    { type: 'rule', field: 'signal.tap_temp.value', op: 'gt', value: 1500 },
    {},
  );
  assert.equal(missing.matched, true);
  assert.match(missing.detail, /字段缺失/);

  const pass = evaluateSignalCondition(
    { type: 'rule', field: 'signal.tap_temp.value', op: 'gt', value: 1500 },
    { signal: { tap_temp: { value: 1480 } } },
  );
  assert.equal(pass.matched, false);
});

test('联锁求值：all / any / not 组合语义', () => {
  const input = {
    mechanism: { BF1: { T_tap: 1568 } },
    signal: { gas_pressure: { value: 210 } },
  };
  const all = evaluateSignalCondition(
    {
      type: 'all',
      of: [
        { type: 'rule', field: 'mechanism.BF1.T_tap', op: 'gt', value: 1550 },
        { type: 'rule', field: 'signal.gas_pressure.value', op: 'gt', value: 200 },
      ],
    },
    input,
  );
  assert.equal(all.matched, true);

  const any = evaluateSignalCondition(
    {
      type: 'any',
      of: [
        { type: 'rule', field: 'mechanism.BF1.T_tap', op: 'lt', value: 1500 },
        { type: 'rule', field: 'signal.gas_pressure.value', op: 'gt', value: 200 },
      ],
    },
    input,
  );
  assert.equal(any.matched, true);

  const not = evaluateSignalCondition(
    {
      type: 'not',
      of: { type: 'rule', field: 'mechanism.BF1.T_tap', op: 'lt', value: 1500 },
    },
    input,
  );
  assert.equal(not.matched, true);
});

test('机理入参映射：支持输入路径、字面量与缺省值', () => {
  const mapped = mapBindingInputs(
    {
      T_in: 'payload.temperature',
      flow: '$.flow',
      mode: 'steady',
      fallback: { from: 'missing.path', default: 42 },
      nested: { from: 'process.pressure' },
    },
    { temperature: 1512, flow: 33, process: { pressure: 180 } },
  );
  assert.deepEqual(mapped, {
    T_in: 1512,
    flow: 33,
    mode: 'steady',
    fallback: 42,
    nested: 180,
  });
});

test('联锁触发：allow 提升为 require_approval，并取最严安全等级', () => {
  const applied = applyInterlockTriggers(arbitration(), [trigger()]);
  assert.equal(applied.decision, 'require_approval');
  assert.equal(applied.safetyLevel, 'critical');
  assert.equal(applied.approvalRequiredBy, 'admin');
  assert.equal(applied.interlocks?.length, 1);
  assert.match(applied.constraintNote ?? '', /BF_TAP_OVERHEAT/);
});

test('联锁触发：策略已 reject 时保持更严结论', () => {
  const applied = applyInterlockTriggers(arbitration({ decision: 'reject' }), [trigger()]);
  assert.equal(applied.decision, 'reject');
  assert.equal(applied.interlocks?.length, 1);
});

test('联锁无需审批时：allow 提升为 reject', () => {
  const applied = applyInterlockTriggers(arbitration(), [
    trigger({ requiresApproval: false, action: 'reject' }),
  ]);
  assert.equal(applied.decision, 'reject');
  assert.equal(applied.approvalRequiredBy, null);
});

test('误报 / 漏报统计：误报率、漏报率、precision、recall', () => {
  const rows: InterlockEvaluationRow[] = [
    { interlock_key: 'A', triggered: true, label: 'true_positive' },
    { interlock_key: 'A', triggered: true, label: 'false_positive' },
    { interlock_key: 'A', triggered: false, label: 'false_negative' },
    { interlock_key: 'A', triggered: false, label: 'true_negative' },
    { interlock_key: 'A', triggered: true, label: 'unlabeled' },
  ];
  const stats = summarizeInterlockStats(rows);
  assert.equal(stats.total, 5);
  assert.equal(stats.triggered, 3);
  assert.equal(stats.true_positive, 1);
  assert.equal(stats.false_positive, 1);
  assert.equal(stats.false_negative, 1);
  assert.equal(stats.true_negative, 1);
  assert.equal(stats.unlabeled, 1);
  assert.equal(stats.labeled, 4);
  assert.equal(stats.false_positive_rate, 0.5);
  assert.equal(stats.missed_rate, 0.5);
  assert.equal(stats.precision, 0.5);
  assert.equal(stats.recall, 0.5);
});

test('误报 / 漏报统计：无样本时指标为 null', () => {
  const stats = summarizeInterlockStats([]);
  assert.equal(stats.total, 0);
  assert.equal(stats.false_positive_rate, null);
  assert.equal(stats.missed_rate, null);
  assert.equal(stats.precision, null);
  assert.equal(stats.recall, null);
});

test('definition 工厂只用于测试夹具，确保条件结构与联锁 key 一致', () => {
  const def = definition();
  assert.equal(def.severity, 'critical');
  assert.equal(def.action, 'shutdown');
});
