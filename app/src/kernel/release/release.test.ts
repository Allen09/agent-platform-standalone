import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReleaseGate, KILL_SWITCH_SCOPES, type KillSwitchScope } from './index';

const manifest = {
  key: 'demo.sample',
  primary_shape: 'B',
  metrics: ['runs', 'llm_tokens'],
};

function switchOf(
  scope: KillSwitchScope,
  scopeKey: string,
  enabled: boolean,
  reason: string | null = null,
) {
  return { scope_type: scope, scope_key: scopeKey, enabled, reason };
}

test('无任何开关时放行', () => {
  assert.equal(evaluateReleaseGate({ manifest, switches: [] }), null);
});

test('三作用域常量齐全', () => {
  assert.deepEqual([...KILL_SWITCH_SCOPES].sort(), ['metric', 'scenario', 'shape']);
});

test('场景 kill switch 停用：拒绝并给出作用域', () => {
  const denial = evaluateReleaseGate({
    manifest,
    switches: [switchOf('scenario', 'demo.sample', false, '故障止血')],
  });
  assert.deepEqual(denial, {
    scope: 'scenario',
    scope_key: 'demo.sample',
    reason: '故障止血',
  });
});

test('形态 kill switch 停用：拒绝', () => {
  const denial = evaluateReleaseGate({
    manifest,
    switches: [switchOf('shape', 'B', false)],
  });
  assert.equal(denial?.scope, 'shape');
  assert.equal(denial?.scope_key, 'B');
});

test('指标 kill switch 停用：拒绝', () => {
  const denial = evaluateReleaseGate({
    manifest,
    switches: [switchOf('metric', 'llm_tokens', false, '成本超标')],
  });
  assert.equal(denial?.scope, 'metric');
  assert.equal(denial?.scope_key, 'llm_tokens');
  assert.equal(denial?.reason, '成本超标');
});

test('enabled=true 的开关不生效', () => {
  const denial = evaluateReleaseGate({
    manifest,
    switches: [
      switchOf('scenario', 'demo.sample', true),
      switchOf('shape', 'B', true),
      switchOf('metric', 'runs', true),
    ],
  });
  assert.equal(denial, null);
});

test('形态开关关闭且组织不在白名单：拒绝', () => {
  const denial = evaluateReleaseGate({
    manifest,
    switches: [],
    shapeFlag: { enabled: false, whitelist_orgs: ['org-a'], reason: '演练关闭 B' },
    orgUnitId: 'org-b',
  });
  assert.deepEqual(denial, {
    scope: 'shape_flag',
    scope_key: 'B',
    reason: '演练关闭 B',
  });
});

test('形态开关关闭但组织在白名单：放行', () => {
  const denial = evaluateReleaseGate({
    manifest,
    switches: [],
    shapeFlag: { enabled: false, whitelist_orgs: ['org-a'] },
    orgUnitId: 'org-a',
  });
  assert.equal(denial, null);
});

test('形态开关缺行视为启用：放行', () => {
  const denial = evaluateReleaseGate({ manifest, switches: [], shapeFlag: null });
  assert.equal(denial, null);
});

test('白名单支持 JSON 字符串存储形态', () => {
  const denial = evaluateReleaseGate({
    manifest,
    switches: [],
    shapeFlag: { enabled: false, whitelist_orgs: JSON.stringify(['org-a']) },
    orgUnitId: 'org-a',
  });
  assert.equal(denial, null);
});
