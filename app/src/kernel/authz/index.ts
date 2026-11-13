import { queryDb } from '@/lib/db';
import type {
  AuthZApi,
  AuthzDecision,
  KernelActor,
  ManifestPermission,
  ScenarioManifest,
} from '../contracts';
import { KernelError } from '../errors';

interface ResourceRow {
  resource_type: string;
  resource_id: string;
  scenario_key: string;
  owner_user_id: string | null;
  org_unit_id: string | null;
}

/**
 * 权限判定（场景无关）。
 *
 * 判定顺序固定，不允许场景插入自定义分支：
 *   声明校验 → 角色闸门 → 资源解析 → owner → 组织可见范围 → 默认拒绝
 *
 * 场景不关心的细节：谁是不是经理、审批单归谁、跨部门可见性。
 * 场景必须做的：写入业务数据后调用 registerResource 登记归属。
 */
export function createAuthzApi(input: {
  scenarioKey: string;
  manifest: ScenarioManifest;
  actor: KernelActor;
  tenantId: string;
  identity: { primaryOrgOf(userId: string): Promise<string | null>; orgSubtree(orgUnitId: string): Promise<string[]> };
}): AuthZApi {
  const { scenarioKey, manifest, actor, tenantId, identity } = input;

  function declaredAction(action: string): ManifestPermission | null {
    return manifest.permissions.actions.find((a) => a.name === action) ?? null;
  }

  async function visibleOrgUnits(): Promise<string[]> {
    if (!manifest.permissions.org_scope) return [];
    const primary = await identity.primaryOrgOf(actor.id);
    if (!primary) return [];
    return identity.orgSubtree(primary);
  }

  async function check(
    action: string,
    resource: { type: string; id: string },
  ): Promise<AuthzDecision> {
    if (!actor?.id) {
      return { decision: 'deny', reason: 'unauthenticated' };
    }

    const perm = declaredAction(action);
    if (!perm) {
      // 场景没有声明这个动作：视为不存在，避免通过错误差异探测能力
      return { decision: 'deny', reason: 'action_not_declared' };
    }
    if (!manifest.permissions.resource_types.includes(resource.type)) {
      return { decision: 'not_found', reason: 'resource_type_not_declared' };
    }

    const { rows } = await queryDb<ResourceRow>(
      `SELECT resource_type, resource_id, scenario_key, owner_user_id, org_unit_id
       FROM kernel_resources
       WHERE resource_type = $1 AND resource_id = $2 AND tenant_id = $3 LIMIT 1`,
      [resource.type, resource.id, tenantId],
    );
    const row = rows[0];
    if (!row || row.scenario_key !== scenarioKey) {
      return { decision: 'not_found', reason: 'resource_not_registered' };
    }

    const resolved = {
      type: row.resource_type,
      id: row.resource_id,
      ownerUserId: row.owner_user_id,
      orgUnitId: row.org_unit_id,
    };

    if (actor.role === 'admin') {
      return { decision: 'allow', reason: 'admin', resource: resolved };
    }

    if (actor.role === 'viewer' && perm.mode === 'write') {
      return { decision: 'deny', reason: 'role_read_only', resource: resolved };
    }

    if (row.owner_user_id && row.owner_user_id === actor.id) {
      return { decision: 'allow', reason: 'owner', resource: resolved };
    }

    if (row.org_unit_id) {
      const units = await visibleOrgUnits();
      if (units.includes(row.org_unit_id)) {
        if (perm.mode === 'read') {
          return { decision: 'allow', reason: 'org_read_scope', resource: resolved };
        }
        return { decision: 'deny', reason: 'org_write_requires_ownership', resource: resolved };
      }
    }

    return { decision: 'deny', reason: 'default_deny', resource: resolved };
  }

  return {
    check,

    async assert(action, resource) {
      const decision = await check(action, resource);
      if (decision.decision === 'not_found') {
        throw new KernelError('RESOURCE_NOT_FOUND', '资源不存在或不可见', {
          details: { action, resource },
        });
      }
      if (decision.decision === 'deny') {
        throw new KernelError('AUTHZ_DENIED', `权限不足：${decision.reason}`, {
          details: { action, resource, reason: decision.reason },
        });
      }
      return decision;
    },

    async registerResource(res) {
      if (!manifest.permissions.resource_types.includes(res.type)) {
        throw new KernelError('SCOPE_VIOLATION', `场景未声明资源类型：${res.type}`, {
          details: { scenarioKey, resourceType: res.type },
        });
      }
      await queryDb(
        `INSERT INTO kernel_resources (resource_type, resource_id, scenario_key, owner_user_id, org_unit_id, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (resource_type, resource_id)
         DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id, org_unit_id = EXCLUDED.org_unit_id`,
        [res.type, res.id, scenarioKey, res.ownerUserId ?? null, res.orgUnitId ?? null, tenantId],
      );
    },
  };
}
