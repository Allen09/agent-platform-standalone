import test from 'node:test';
import assert from 'node:assert/strict';
import { computeVersionDiff } from './mechanism-diff';

const baseVersion = {
  id: 'v1',
  version: 1,
  execution_mode: 'formula',
  runtime_id: null,
  runtime_config: {},
};

test('结构化 diff：变量增删改（量纲/默认值/上下限）', () => {
  const result = computeVersionDiff(
    {
      version: { ...baseVersion, id: 'v2', version: 2 },
      variables: [
        { direction: 'input', code: 'T_in', name: '入口温度', unit: '℃', dimension: 'temperature', min_value: 1000, max_value: 1600 },
        { direction: 'parameter', code: 'k', name: '系数', unit: '', default_value: 1.2, min_value: 0.5, max_value: 2 },
        { direction: 'output', code: 'T_out', name: '出口温度', unit: '℃', dimension: 'temperature' },
      ],
      formulas: [
        { output_code: 'T_out', expression: 'T_in - 20', unit: '℃' },
        { output_code: 'new_out', expression: 'k * 2', unit: '' },
      ],
    },
    {
      version: baseVersion,
      variables: [
        { direction: 'input', code: 'T_in', name: '入口温度', unit: 'K', dimension: 'temperature', min_value: 900, max_value: 1600 },
        { direction: 'parameter', code: 'k', name: '系数', unit: '', default_value: 1.0, min_value: 0.5, max_value: 2 },
        { direction: 'output', code: 'old_out', name: '旧输出', unit: '℃', dimension: 'temperature' },
      ],
      formulas: [
        { output_code: 'T_out', expression: 'T_in - 30', unit: '℃' },
        { output_code: 'old_out', expression: 'T_in', unit: '℃' },
      ],
    },
  );

  const variables = result.variables as {
    added: Array<Record<string, unknown>>;
    removed: Array<Record<string, unknown>>;
    modified: Array<{ key: string; changes: Array<{ field: string; from: unknown; to: unknown }> }>;
  };
  assert.equal(variables.added.length, 1);
  assert.equal(variables.added[0].code, 'T_out');
  assert.equal(variables.removed.length, 1);
  assert.equal(variables.removed[0].code, 'old_out');
  assert.equal(variables.modified.length, 2);
  const tInChange = variables.modified.find((v) => v.key === 'input:T_in');
  assert.ok(tInChange);
  const modifiedFields = tInChange.changes.map((c) => c.field);
  assert.deepEqual(modifiedFields.sort(), ['min_value', 'unit'].sort());

  const parameters = result.parameters as {
    modified: Array<{ code: string; changes: Array<{ field: string; from: unknown; to: unknown }> }>;
  };
  assert.equal(parameters.modified.length, 1);
  assert.equal(parameters.modified[0].code, 'k');
  assert.deepEqual(parameters.modified[0].changes.map((c) => c.field), ['default_value']);

  const formulas = result.formulas as {
    added: Array<Record<string, unknown>>;
    removed: Array<Record<string, unknown>>;
    modified: Array<{ output_code: string; changes: Array<{ field: string }> }>;
  };
  assert.equal(formulas.added.length, 1);
  assert.equal(formulas.removed.length, 1);
  assert.equal(formulas.modified.length, 1);
  assert.equal(formulas.modified[0].output_code, 'T_out');
  assert.deepEqual(formulas.modified[0].changes.map((c) => c.field), ['expression']);

  const summary = result.summary as Record<string, number>;
  assert.equal(summary.variables_added, 1);
  assert.equal(summary.parameters_modified, 1);
  assert.equal(summary.formulas_modified, 1);
});

test('结构化 diff：执行方式（公式 → 外部 runtime）', () => {
  const result = computeVersionDiff(
    {
      version: {
        ...baseVersion,
        id: 'v2',
        version: 2,
        execution_mode: 'runtime',
        runtime_id: 'rt_1',
        runtime_config: { path: '/predict', retries: 1 },
      },
      variables: [],
      formulas: [],
    },
    { version: baseVersion, variables: [], formulas: [] },
  );
  const execution = result.execution as { changes: Array<{ field: string; from: unknown; to: unknown }> };
  assert.equal(execution.changes.length, 3);
  assert.deepEqual(execution.changes.map((c) => c.field), ['execution_mode', 'runtime_id', 'runtime_config']);
  const summary = result.summary as Record<string, number>;
  assert.equal(summary.execution_changed, 3);
});

test('结构化 diff：无变化时 summary 全为 0', () => {
  const empty = computeVersionDiff(
    { version: baseVersion, variables: [], formulas: [] },
    { version: { ...baseVersion, id: 'v1b' }, variables: [], formulas: [] },
  );
  const summary = empty.summary as Record<string, number>;
  assert.equal(summary.total_changes, 0);
});
