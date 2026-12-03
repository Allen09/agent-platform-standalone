import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDeniedAudit } from '../audit';
import { datasetDenialStatus } from '../datasets/access';
import { decideSessionReadAccess, decideTenantResourceAccess } from './access';

const member = { id: 'u-member', role: 'member', tenantId: 't-1' };
const admin = { id: 'u-admin', role: 'admin', tenantId: 't-1' };

test('租户/主体访问判定：跨租户与不存在统一 not_found', () => {
  assert.equal(
    decideTenantResourceAccess({
      actor: member,
      resource: { tenantId: 't-2', ownerUserIds: ['u-member'] },
    }),
    'not_found',
  );
  assert.equal(
    decideTenantResourceAccess({ actor: member, resource: null }),
    'not_found',
  );
});

test('租户/主体访问判定：同租户所有者放行，普通成员看他人资源 forbidden', () => {
  assert.equal(
    decideTenantResourceAccess({
      actor: member,
      resource: { tenantId: 't-1', ownerUserIds: ['u-member', null] },
    }),
    'allow',
  );
  assert.equal(
    decideTenantResourceAccess({
      actor: member,
      resource: { tenantId: 't-1', ownerUserIds: ['u-other'] },
    }),
    'forbidden',
  );
});

test('租户/主体访问判定：显式角色（admin）可放行', () => {
  assert.equal(
    decideTenantResourceAccess({
      actor: admin,
      resource: { tenantId: 't-1', ownerUserIds: ['u-member'] },
      allowRoles: ['admin'],
    }),
    'allow',
  );
  assert.equal(
    decideTenantResourceAccess({
      actor: member,
      resource: { tenantId: 't-1', ownerUserIds: ['u-other'] },
      allowRoles: ['admin'],
    }),
    'forbidden',
  );
});

test('拒绝审计口径：category/result 固定 denied，reason 保留', () => {
  const event = buildDeniedAudit({
    action: 'proposal.view_denied',
    actor: { id: 'u-member', role: 'member' },
    resourceType: 'kernel_proposal',
    resourceId: 'prp-1',
    reason: 'not_owner',
    payload: { owner: 'u-other' },
  });
  assert.equal(event.category, 'denied');
  assert.equal(event.result, 'denied');
  assert.equal(event.action, 'proposal.view_denied');
  assert.deepEqual(event.payload, { reason: 'not_owner', owner: 'u-other' });
});

test('会话读取：有 view_any 可读同租户他人，无权限 forbidden', () => {
  const resource = { tenantId: 't-1', ownerUserIds: ['u-other'] };
  assert.equal(
    decideSessionReadAccess({ actor: member, resource, canViewAny: true }),
    'view_any',
  );
  assert.equal(
    decideSessionReadAccess({ actor: member, resource, canViewAny: false }),
    'forbidden',
  );
  assert.equal(
    decideSessionReadAccess({
      actor: member,
      resource: { tenantId: 't-1', ownerUserIds: ['u-member'] },
      canViewAny: false,
    }),
    'owner',
  );
});

test('会话读取：跨租户即便有 view_any 也返回 not_found', () => {
  assert.equal(
    decideSessionReadAccess({
      actor: { id: 'u-support', role: 'support', tenantId: 't-1' },
      resource: { tenantId: 't-2', ownerUserIds: ['u-other'] },
      canViewAny: true,
    }),
    'not_found',
  );
  assert.equal(
    decideSessionReadAccess({
      actor: { id: 'u-support', role: 'support', tenantId: 't-1' },
      resource: null,
      canViewAny: true,
    }),
    'not_found',
  );
});

test('数据集拒绝码：跨租户 404、行/列越权 403、业务失败保持 null', () => {
  assert.equal(datasetDenialStatus('DATASET_NOT_FOUND'), 404);
  assert.equal(datasetDenialStatus('DATASET_SCOPE_DENIED'), 403);
  assert.equal(datasetDenialStatus('DATASET_COLUMN_DENIED'), 403);
  assert.equal(datasetDenialStatus('DATASET_QUERY_FAILED'), null);
  assert.equal(datasetDenialStatus(null), null);
});
