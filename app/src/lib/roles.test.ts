import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ROLE_VALUES,
  PERMISSIONS,
  PERMISSION_CATALOG,
  canManageQuality,
  canWrite,
  canWriteResource,
  hasPermission,
  isReadOnlyRole,
  isRole,
  invocationDetailAccess,
  maskInvocationRecord,
  permissionsForRole,
} from './roles';
import {
  buildQualityDeniedAudit,
  requireQualityAccess,
} from './quality-access';
import type { AuditInput } from './audit';

const admin = { id: 'u-admin', role: 'admin' as const };
const member = { id: 'u-member', role: 'member' as const };
const viewer = { id: 'u-viewer', role: 'viewer' as const };

describe('isRole', () => {
  it('接受 admin / member / viewer / support / compliance / quality_admin', () => {
    for (const role of ROLE_VALUES) assert.equal(isRole(role), true);
  });

  it('拒绝非法角色值（避免脏数据落库导致权限排名为 0）', () => {
    for (const bad of ['editor', 'root', '', 'ADMIN', null, undefined, 1, {}, []]) {
      assert.equal(isRole(bad), false);
    }
  });
});

describe('canWrite', () => {
  it('admin / member 可写，viewer 与未登录不可写', () => {
    assert.equal(canWrite(admin), true);
    assert.equal(canWrite(member), true);
    assert.equal(canWrite(viewer), false);
    assert.equal(canWrite(null), false);
  });
});

describe('chat.session.view_any 权限', () => {
  it('仅绑定客服/合规，管理员不自动获得', () => {
    const definition = PERMISSION_CATALOG.find(
      (p) => p.key === PERMISSIONS.CHAT_SESSION_VIEW_ANY,
    );
    assert.deepEqual(definition?.roles, ['support', 'compliance']);
    assert.equal(hasPermission('support', PERMISSIONS.CHAT_SESSION_VIEW_ANY), true);
    assert.equal(hasPermission('compliance', PERMISSIONS.CHAT_SESSION_VIEW_ANY), true);
    assert.equal(hasPermission('admin', PERMISSIONS.CHAT_SESSION_VIEW_ANY), false);
    assert.equal(hasPermission('member', PERMISSIONS.CHAT_SESSION_VIEW_ANY), false);
    assert.equal(hasPermission('viewer', PERMISSIONS.CHAT_SESSION_VIEW_ANY), false);
  });

  it('权限解析结果与只读角色判定一致', () => {
    assert.deepEqual(permissionsForRole('support'), [PERMISSIONS.CHAT_SESSION_VIEW_ANY]);
    assert.deepEqual(permissionsForRole('compliance'), [PERMISSIONS.CHAT_SESSION_VIEW_ANY]);
    assert.deepEqual(permissionsForRole('admin'), [PERMISSIONS.QUALITY_ADMIN]);
    assert.equal(isReadOnlyRole('support'), true);
    assert.equal(isReadOnlyRole('compliance'), true);
    assert.equal(isReadOnlyRole('quality_admin'), true);
    assert.equal(isReadOnlyRole('viewer'), true);
    assert.equal(isReadOnlyRole('member'), false);
    assert.equal(isReadOnlyRole('admin'), false);
  });
});

describe('quality.admin 质量闭环能力', () => {
  it('能力目录绑定 admin 与 quality_admin', () => {
    const definition = PERMISSION_CATALOG.find((p) => p.key === PERMISSIONS.QUALITY_ADMIN);
    assert.deepEqual(definition?.roles, ['admin', 'quality_admin']);
  });

  it('有角色可访问：quality_admin 与 admin 均通过', () => {
    assert.equal(canManageQuality('quality_admin'), true);
    assert.equal(canManageQuality('admin'), true);
  });

  it('无角色拒绝：member / viewer / support / compliance / 空值均不通过', () => {
    for (const role of ['member', 'viewer', 'support', 'compliance', null, undefined, '']) {
      assert.equal(canManageQuality(role), false);
    }
  });

  it('有角色可访问：quality_admin 守卫放行且不写拒绝审计', async () => {
    const audited: AuditInput[] = [];
    const response = await requireQualityAccess(
      { id: 'u-q', email: 'q@example.com', role: 'viewer', assigned_role: 'quality_admin' },
      new Request('https://platform.local/api/v1/kernel/quality/gates'),
      async (input) => {
        audited.push(input);
      },
    );
    assert.equal(response, null);
    assert.equal(audited.length, 0);
  });

  it('admin 仍可访问：守卫放行且不写拒绝审计', async () => {
    const audited: AuditInput[] = [];
    const response = await requireQualityAccess(
      { id: 'u-admin', email: 'a@example.com', role: 'admin', assigned_role: 'admin' },
      new Request('https://platform.local/api/v1/kernel/quality/gates'),
      async (input) => {
        audited.push(input);
      },
    );
    assert.equal(response, null);
    assert.equal(audited.length, 0);
  });

  it('无角色拒绝并审计：普通成员 403，且写 permission.denied', async () => {
    const request = new Request('https://platform.local/api/v1/kernel/quality/gates', {
      method: 'PUT',
    });
    const audited: AuditInput[] = [];
    const response = await requireQualityAccess(
      { id: 'u-member', email: 'm@example.com', role: 'member', assigned_role: 'member' },
      request,
      async (input) => {
        audited.push(input);
      },
    );
    assert.equal(response?.status, 403);
    assert.equal(audited.length, 1);
    assert.equal(audited[0].action, 'permission.denied');
    assert.equal(audited[0].result, 'failure');
    assert.equal(audited[0].actor?.id, 'u-member');
    assert.equal(audited[0].resourceType, 'api');
    assert.equal(audited[0].resourceId, '/api/v1/kernel/quality/gates');
    assert.deepEqual(audited[0].detail, {
      reason: 'quality_role_required',
      required_permission: PERMISSIONS.QUALITY_ADMIN,
      assigned_role: 'member',
      method: 'PUT',
      path: '/api/v1/kernel/quality/gates',
    });
  });

  it('拒绝审计事件构造器与守卫输出一致', () => {
    const request = new Request('https://platform.local/api/v1/kernel/quality/badcases');
    const event = buildQualityDeniedAudit(
      { id: 'u-viewer', email: 'v@example.com', role: 'viewer', assigned_role: 'viewer' },
      request,
    );
    assert.equal(event.action, 'permission.denied');
    assert.equal(event.resourceId, '/api/v1/kernel/quality/badcases');
  });
});

describe('canWriteResource', () => {
  it('admin 对任何资源（含无归属历史资源）都可写', () => {
    assert.equal(canWriteResource(admin, 'u-member'), true);
    assert.equal(canWriteResource(admin, null), true);
    assert.equal(canWriteResource(admin, undefined), true);
  });

  it('member 仅可写自己创建的资源', () => {
    assert.equal(canWriteResource(member, 'u-member'), true);
    assert.equal(canWriteResource(member, 'u-other'), false);
  });

  it('member 对 owner 为空的历史资源不可写（不回退为全员可写）', () => {
    assert.equal(canWriteResource(member, null), false);
    assert.equal(canWriteResource(member, undefined), false);
    assert.equal(canWriteResource(member, ''), false);
  });

  it('viewer 与未登录用户不可写任何资源', () => {
    assert.equal(canWriteResource(viewer, 'u-viewer'), false);
    assert.equal(canWriteResource(viewer, null), false);
    assert.equal(canWriteResource(null, 'u-viewer'), false);
  });
});

describe('invocationDetailAccess', () => {
  it('admin 始终可看完整明细', () => {
    assert.equal(invocationDetailAccess(admin, 'u-member'), 'full');
    assert.equal(invocationDetailAccess(admin, null), 'full');
  });

  it('创建者本人可看完整明细（无论角色）', () => {
    assert.equal(invocationDetailAccess(member, 'u-member'), 'full');
    assert.equal(invocationDetailAccess(viewer, 'u-viewer'), 'full');
  });

  it('其他 member 只能看脱敏明细', () => {
    assert.equal(invocationDetailAccess(member, 'u-other'), 'masked');
    assert.equal(invocationDetailAccess(member, null), 'masked');
  });

  it('其他 viewer 与未登录用户被拒绝', () => {
    assert.equal(invocationDetailAccess(viewer, 'u-member'), 'denied');
    assert.equal(invocationDetailAccess(viewer, null), 'denied');
    assert.equal(invocationDetailAccess(null, 'u-member'), 'denied');
  });
});

describe('maskInvocationRecord', () => {
  it('遮盖输入/输出/参数快照，保留可观测字段', () => {
    const record = {
      id: 'inv-1',
      inputs: { temperature: 700 },
      params_snapshot: { speed: 3.2 },
      outputs: { quality: 'ok' },
      status: 'success',
      latency_ms: 120,
    };
    const masked = maskInvocationRecord(record);
    assert.deepEqual(masked.inputs, {
      masked: true,
      note: '无权查看他人调用明细，已脱敏',
    });
    assert.deepEqual(masked.params_snapshot, masked.inputs);
    assert.deepEqual(masked.outputs, masked.inputs);
    assert.equal(masked.status, 'success');
    assert.equal(masked.latency_ms, 120);
  });

  it('混合模型 steps 逐条脱敏', () => {
    const masked = maskInvocationRecord({ id: 'inv-2', steps: [{ output: { a: 1 } }, { output: { b: 2 } }] });
    assert.equal(Array.isArray(masked.steps), true);
    assert.equal((masked.steps as unknown[]).length, 2);
    for (const step of masked.steps as Array<Record<string, unknown>>) {
      assert.equal(step.masked, true);
    }
  });
});
