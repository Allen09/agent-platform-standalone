import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScenarioManifest } from '../contracts';
import {
  mergeProposalContract,
  validateScenarioOutputContract,
} from './contract';

function manifest(extra: Partial<ScenarioManifest> = {}): ScenarioManifest {
  return {
    key: 'demo.contract',
    version: '1.0.0',
    kernel_api: '^1.0.0',
    primary_shape: 'E',
    entry: 'declarative.entry',
    shapes: [{ id: 'approval', type: 'E' }],
    capabilities: ['approval', 'identity', 'authz', 'audit', 'jobs', 'trace'],
    permissions: { resource_types: ['demo.item'], actions: [{ name: 'demo.write', mode: 'write' }], org_scope: false },
    policies: [],
    quotas: [],
    audit_events: [],
    states: ['awaiting_approval'],
    initial_state: 'awaiting_approval',
    terminal_states: ['awaiting_approval'],
    tables: [],
    ...extra,
  };
}

test('未配置场景契约时回退全局契约', () => {
  const merged = mergeProposalContract(manifest());
  assert.equal(merged.source, 'global');
  assert.deepEqual(merged.extraFields, []);
  assert.deepEqual(merged.schema.required, ['intent', 'tool', 'params', 'reasoning', 'confidence']);
  assert.equal(validateScenarioOutputContract(manifest()).length, 0);
});

test('新增必填字段进入 required 与 properties', () => {
  const merged = mergeProposalContract(
    manifest({
      model_output: {
        proposal: {
          properties: { reimbursement_type: { type: 'string', enum: ['travel', 'meal'] } },
          required: ['reimbursement_type'],
        },
      },
    }),
  );
  assert.equal(merged.source, 'scenario');
  assert.deepEqual(merged.extraFields, ['reimbursement_type']);
  assert.ok((merged.schema.required as string[]).includes('reimbursement_type'));
  const props = merged.schema.properties as Record<string, unknown>;
  assert.deepEqual(props.reimbursement_type, { type: 'string', enum: ['travel', 'meal'] });
});

test('不能放宽全局字段的类型/边界', () => {
  const widenType = validateScenarioOutputContract(
    manifest({ model_output: { proposal: { properties: { confidence: { type: 'string' } } } } }),
  );
  assert.ok(
    widenType.some((error) => error.includes('confidence') && error.includes('放宽类型')),
    widenType.join(';'),
  );

  const lowerConfidence = validateScenarioOutputContract(
    manifest({ model_output: { proposal: { properties: { confidence: { minimum: -1 } } } } }),
  );
  assert.ok(
    lowerConfidence.some((error) => error.includes('minimum') && error.includes('不能放宽')),
    lowerConfidence.join(';'),
  );
});

test('params 内部结构锁定', () => {
  const errors = validateScenarioOutputContract(
    manifest({
      model_output: {
        proposal: {
          properties: {
            params: { properties: { x: { type: 'string' } } },
          },
        },
      },
    }),
  );
  assert.ok(errors.some((error) => error.includes('params')), errors.join(';'));
});

test('新增字段与工具 input_schema 同名被拒绝并给出工具名', () => {
  const errors = validateScenarioOutputContract(
    manifest({
      tools: [
        {
          name: 'forward',
          mode: 'write',
          side_effect: 'write',
          input_schema: { type: 'object', properties: { item_id: { type: 'string' } } },
        },
      ],
      model_output: { proposal: { properties: { item_id: { type: 'string' } } } },
    }),
  );
  assert.ok(errors.some((error) => error.includes('item_id') && error.includes('forward')), errors.join(';'));
});

test('strict / additionalProperties 不可放宽', () => {
  const strictFalse = validateScenarioOutputContract(
    manifest({ model_output: { proposal: { strict: false as unknown as true } } }),
  );
  assert.ok(strictFalse.some((error) => error.includes('strict')), strictFalse.join(';'));

  const additionalTrue = validateScenarioOutputContract(
    manifest({ model_output: { proposal: { additionalProperties: true as unknown as false } } }),
  );
  assert.ok(
    additionalTrue.some((error) => error.includes('additionalProperties')),
    additionalTrue.join(';'),
  );
});

test('required 引用未声明字段被拒绝', () => {
  const errors = validateScenarioOutputContract(
    manifest({ model_output: { proposal: { required: ['not_declared'] } } }),
  );
  assert.ok(errors.some((error) => error.includes('not_declared')), errors.join(';'));
});
