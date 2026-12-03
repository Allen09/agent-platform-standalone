import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildInternalQuery,
  buildMatchKey,
  compareMappedValues,
  computeReconcileDiffs,
  extractRecords,
  pickPath,
  planConvergence,
  validateExternalSource,
  validateFieldMappings,
  validateInternalSource,
  validateKeySpec,
} from './pure';
import type {
  ComputedDiff,
  ExistingDiffState,
  ReconcileFieldMapping,
  ReconcileKeySpec,
} from './types';

function keySpec(overrides: Partial<ReconcileKeySpec> = {}): ReconcileKeySpec {
  return {
    internal: ['id'],
    external: ['id'],
    trim: true,
    case_sensitive: true,
    ...overrides,
  };
}

function mapping(overrides: Partial<ReconcileFieldMapping> = {}): ReconcileFieldMapping {
  return {
    internal: 'amount',
    external: 'total',
    type: 'number',
    tolerance: 0,
    null_equals_empty: false,
    ...overrides,
  };
}

function diff(overrides: Partial<ComputedDiff> = {}): ComputedDiff {
  return {
    kind: 'internal_only',
    match_key: 'A',
    field: null,
    internal_value: { id: 'A' },
    external_value: null,
    fingerprint: 'fp-a',
    ...overrides,
  };
}

test('reconcile: 内部查询只接受标识符并参数化租户与过滤条件', () => {
  const query = buildInternalQuery(
    {
      table: 'scn_demo',
      columns: ['id', 'amount'],
      tenant_column: 'tenant_id',
      filters: { status: 'open' },
      limit: 10,
    },
    't-1',
  );
  assert.match(query.text, /SELECT "id", "amount" FROM "scn_demo"/);
  assert.match(query.text, /"tenant_id" = \$1/);
  assert.match(query.text, /"status" = \$2/);
  assert.match(query.text, /LIMIT 10$/);
  assert.deepEqual(query.params, ['t-1', 'open']);

  const withNull = buildInternalQuery(
    { table: 'scn_demo', columns: ['id'], filters: { deleted_at: null } },
    't-1',
  );
  assert.match(withNull.text, /"deleted_at" IS NULL/);
  assert.deepEqual(withNull.params, ['t-1']);

  assert.throws(
    () => buildInternalQuery({ table: 'scn_demo; DROP TABLE x', columns: ['id'] }, 't-1'),
    /表名/,
  );
  assert.throws(
    () => buildInternalQuery({ table: 'scn_demo', columns: ['id;--'] }, 't-1'),
    /列名/,
  );
  assert.throws(
    () => buildInternalQuery({ table: 'scn_demo', columns: ['id'], filters: { 'x=1': 1 } }, 't-1'),
    /filters/,
  );
});

test('reconcile: 复合键支持 trim 与大小写归一，缺字段判为无效行', () => {
  const opts = keySpec({ internal: ['id', 'line'], external: ['id', 'line'], case_sensitive: false });
  const ok = buildMatchKey({ id: ' A ', line: 'L1' }, ['id', 'line'], opts);
  assert.equal(ok.key, 'a\u001fl1');
  assert.deepEqual(ok.missing, []);

  const missing = buildMatchKey({ id: 'A' }, ['id', 'line'], opts);
  assert.equal(missing.key, null);
  assert.deepEqual(missing.missing, ['line']);
});

test('reconcile: 三类差异、数值容差与 null/空串等价', () => {
  const task = {
    id: 'rct_1',
    key_spec: keySpec(),
    field_mappings: [
      mapping({ tolerance: 0.01 }),
      mapping({ internal: 'memo', external: 'note', type: 'string', tolerance: undefined, null_equals_empty: true }),
    ],
    max_diffs: 100,
  };
  const internal = [
    { id: 'A', amount: 100, memo: null },
    { id: 'B', amount: 5, memo: 'x' },
    { id: 'C', amount: 1, memo: 'y' },
  ];
  const external = [
    { id: 'A', total: '100.005', note: '' },
    { id: 'B', total: 6, note: 'x' },
    { id: 'D', total: 3, note: 'z' },
  ];
  const result = computeReconcileDiffs(task, internal, external);
  assert.equal(result.stats.internal_only, 1);
  assert.equal(result.stats.external_only, 1);
  assert.equal(result.stats.field_mismatch, 1);
  assert.equal(result.stats.diff_total, 3);
  assert.equal(result.stats.internal_keys, 3);
  assert.equal(result.stats.external_keys, 3);
  assert.equal(result.truncated, false);

  const kinds = result.diffs.map((item) => item.kind).sort();
  assert.deepEqual(kinds, ['external_only', 'field_mismatch', 'internal_only']);
  const mismatch = result.diffs.find((item) => item.kind === 'field_mismatch');
  assert.equal(mismatch?.match_key, 'B');
  assert.equal(mismatch?.field, 'amount->total');
});

test('reconcile: 差异指纹只由任务/类别/键/字段决定，值变化不产生新指纹', () => {
  const task = { id: 'rct_1', key_spec: keySpec(), field_mappings: [mapping()], max_diffs: 100 };
  const first = computeReconcileDiffs(task, [{ id: 'A', amount: 1 }], [{ id: 'A', total: 2 }]);
  const second = computeReconcileDiffs(task, [{ id: 'A', amount: 9 }], [{ id: 'A', total: 2 }]);
  assert.equal(first.diffs[0].fingerprint, second.diffs[0].fingerprint);
  assert.notDeepEqual(first.diffs[0].internal_value, second.diffs[0].internal_value);
});

test('reconcile: 重复键保留首行并计数，无效键不参与比对', () => {
  const task = { id: 'rct_1', key_spec: keySpec(), field_mappings: [mapping()], max_diffs: 100 };
  const internal = [
    { id: 'A', amount: 1 },
    { id: 'A', amount: 2 },
    { id: '', amount: 3 },
    { id: 'B', amount: 4 },
  ];
  const result = computeReconcileDiffs(task, internal, []);
  assert.equal(result.stats.internal_keys, 2);
  assert.equal(result.stats.duplicate_internal_keys, 1);
  assert.equal(result.stats.invalid_internal_keys, 1);
  assert.equal(result.stats.internal_only, 2);
  assert.equal(result.diffs.length, 2);
});

test('reconcile: 结果超过 max_diffs 时截断但仍保留全量统计', () => {
  const task = { id: 'rct_1', key_spec: keySpec(), field_mappings: [mapping()], max_diffs: 1 };
  const internal = [
    { id: 'A', amount: 1 },
    { id: 'B', amount: 2 },
    { id: 'C', amount: 3 },
  ];
  const result = computeReconcileDiffs(task, internal, []);
  assert.equal(result.diffs.length, 1);
  assert.equal(result.truncated, true);
  assert.equal(result.stats.internal_only, 3);
});

test('reconcile: 收敛计划区分新增/重开/更新/自动解决', () => {
  const existing: ExistingDiffState[] = [
    { fingerprint: 'fp-a', status: 'open' },
    { fingerprint: 'fp-b', status: 'resolved' },
    { fingerprint: 'fp-c', status: 'ignored' },
    { fingerprint: 'fp-d', status: 'acknowledged' },
  ];
  const computed = [
    diff({ fingerprint: 'fp-a' }),
    diff({ fingerprint: 'fp-b' }),
    diff({ fingerprint: 'fp-e' }),
  ];
  const plan = planConvergence(existing, computed);
  assert.deepEqual(plan.insert.map((item) => item.fingerprint), ['fp-e']);
  assert.deepEqual(plan.reopen.map((item) => item.fingerprint), ['fp-b']);
  assert.deepEqual(plan.update.map((item) => item.fingerprint), ['fp-a']);
  // ignored 是人工结论，不自动改写；acknowledged 未再出现则收敛
  assert.deepEqual(plan.autoResolve, ['fp-d']);
});

test('reconcile: 字段比较支持数值容差、布尔归一与稳定对象比较', () => {
  assert.equal(compareMappedValues('1.005', 1, mapping({ tolerance: 0.01 })), true);
  assert.equal(compareMappedValues('1.02', 1, mapping({ tolerance: 0.01 })), false);
  assert.equal(
    compareMappedValues('1', true, mapping({ internal: 'a', external: 'b', type: 'boolean' })),
    true,
  );
  assert.equal(
    compareMappedValues({ a: 1, b: 2 }, { b: 2, a: 1 }, mapping({ internal: 'x', external: 'y', type: 'string' })),
    true,
  );
  assert.equal(
    compareMappedValues(null, '', mapping({ internal: 'x', external: 'y', type: 'string', null_equals_empty: true })),
    true,
  );
});

test('reconcile: 外部适配器结果按协议提取记录', () => {
  assert.deepEqual(
    extractRecords({ protocol: 'postgres', data: { rows: [{ id: 1 }] } }),
    [{ id: 1 }],
  );
  assert.deepEqual(
    extractRecords({ protocol: 'http', data: { body: { items: [{ id: 2 }] } } }),
    [{ id: 2 }],
  );
  assert.deepEqual(
    extractRecords({ protocol: 'http', data: { body: { id: 3 } } }),
    [{ id: 3 }],
  );
  assert.deepEqual(
    extractRecords({
      protocol: 'modbus-tcp',
      data: { address: 10, registers: [11, 22] },
    }),
    [
      { address: 10, value: 11 },
      { address: 11, value: 22 },
    ],
  );
  assert.deepEqual(
    extractRecords({
      protocol: 'http',
      data: { body: { payload: [{ id: 4 }] } },
      recordsPath: 'body.payload',
    }),
    [{ id: 4 }],
  );
});

test('reconcile: 任务声明校验拒绝不安全或缺失的结构', () => {
  assert.throws(() => validateInternalSource({ table: 'x; drop', columns: ['id'] }), /表名/);
  assert.throws(() => validateKeySpec({ internal: ['a'], external: ['b', 'c'] }), /数量/);
  assert.throws(() => validateFieldMappings([]), /非空数组/);
  assert.throws(() => validateFieldMappings([{ internal: 'a' }]), /internal/);
  assert.throws(() => validateExternalSource({ request: {} }), /connection_ref/);
  assert.equal(pickPath({ a: [{ b: 1 }] }, 'a.0.b'), 1);
});
