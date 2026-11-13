import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ScenarioManifest } from '../contracts';
import {
  scenarioInputContract,
  validateProposalInput,
} from './input-contract';
import { validateManifestPolicyBindings } from '../policy';

function manifestWith(tools: ScenarioManifest['tools']): ScenarioManifest {
  return {
    key: 'demo.contract',
    version: '1.0.0',
    kernel_api: '1.0',
    primary_shape: 'B',
    entry: 'start',
    shapes: [],
    capabilities: ['tools'],
    permissions: { resource_types: [], actions: [], org_scope: false },
    policies: [],
    quotas: [],
    audit_events: [],
    states: ['done'],
    initial_state: 'done',
    terminal_states: ['done'],
    tables: [],
    tools,
  } as unknown as ScenarioManifest;
}

const writeA = {
  name: 'a.write',
  mode: 'write' as const,
  input_schema: {
    type: 'object' as const,
    required: ['amount', 'category'],
    properties: {
      amount: { type: 'integer' as const },
      category: { type: 'string' as const, enum: ['travel', 'meal'] },
    },
  },
};

const writeB = {
  name: 'b.write',
  mode: 'write' as const,
  input_schema: {
    type: 'object' as const,
    required: ['invoice_no'],
    properties: {
      invoice_no: { type: 'string' as const },
      amount: { type: 'number' as const },
    },
  },
};

test('提议入参：指定工具时按该工具 schema 拒绝缺必填/类型/枚举', () => {
  const manifest = manifestWith([writeA, writeB]);
  assert.deepEqual(validateProposalInput(manifest, 'a.write', { amount: 10, category: 'travel' }), []);
  const errors = validateProposalInput(manifest, 'a.write', { amount: 'x', category: 'other' });
  assert.ok(errors.some((item) => item.includes('$.amount')));
  assert.ok(errors.some((item) => item.includes('$.category') && item.includes('枚举')));
  const missing = validateProposalInput(manifest, 'a.write', {});
  assert.ok(missing.some((item) => item.includes('$.amount') && item.includes('缺失')));
});

test('提议入参：未指定工具时覆盖所有写工具的必填并集', () => {
  const manifest = manifestWith([writeA, writeB]);
  const contract = scenarioInputContract(manifest);
  assert.deepEqual(contract.required.sort(), ['amount', 'category', 'invoice_no']);
  const errors = validateProposalInput(manifest, null, {
    amount: 1,
    category: 'travel',
  });
  assert.ok(errors.some((item) => item.includes('$.invoice_no') && item.includes('b.write')));
  assert.deepEqual(
    validateProposalInput(manifest, null, { amount: 1, category: 'travel', invoice_no: 'INV-1' }),
    [],
  );
});

test('策略字段一致性：引用未声明字段在准入期拒绝', () => {
  const manifest = manifestWith([writeA]);
  manifest.gate = { policy: 'demo.gate', version: 1 };
  manifest.policies = [
    {
      key: 'demo.gate',
      version: 1,
      default: 'reject',
      rules: [{ field: 'amount_typo', op: 'gt', value: 0 }],
    },
  ];
  const bodies = new Map(manifest.policies.map((policy) => [`${policy.key}@${policy.version}`, policy]));
  const issues = validateManifestPolicyBindings(manifest, new Set(['demo.gate@1']), bodies);
  assert.ok(
    issues.some(
      (issue) => issue.code === 'POLICY_FIELD_UNKNOWN' && issue.message.includes('amount_typo'),
    ),
  );
});
