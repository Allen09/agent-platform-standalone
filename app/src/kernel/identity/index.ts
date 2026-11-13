import { queryDb } from '@/lib/db';
import type { IdentityApi, KernelUser, Role } from '../contracts';

/**
 * 身份与组织（K1 最小实现）。
 *
 * 数据来源是现有 users / teams，不新建组织表：
 * - 用户主组织 = users.team_id
 * - 组织负责人 = teams.config->>'manager_user_id'，回退 teams.owner_id
 * - 组织子树 = 单层 [orgUnitId]（层级树是后续扩展位，接口语义不变）
 *
 * 扩展位（明确写清何时接）：
 * - 接入真实部门树时，只改 orgSubtree / managerOf 的实现，契约不变；
 * - 接入外部 IdP 时，改 resolve 的数据来源，不改调用方。
 */
export function createIdentityApi(): IdentityApi {
  return {
    async resolve(userId: string): Promise<KernelUser | null> {
      const { rows } = await queryDb<{
        id: string;
        email: string;
        display_name: string;
        role: Role;
        team_id: string | null;
        status: string;
      }>(
        `SELECT id, email, display_name, role, team_id, status
         FROM users WHERE id = $1 LIMIT 1`,
        [userId],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        role: row.role,
        teamId: row.team_id,
        status: row.status,
      };
    },

    async primaryOrgOf(userId: string): Promise<string | null> {
      const { rows } = await queryDb<{ team_id: string | null }>(
        `SELECT team_id FROM users WHERE id = $1 LIMIT 1`,
        [userId],
      );
      return rows[0]?.team_id ?? null;
    },

    async orgSubtree(orgUnitId: string): Promise<string[]> {
      // K1：单层组织。层级组织接入后在此扩展（如递归查询 org_units）。
      return orgUnitId ? [orgUnitId] : [];
    },

    async managerOf(
      orgUnitId: string | null,
      opts?: { excludeUserId?: string | null; tenantId?: string | null },
    ): Promise<string | null> {
      const exclude = opts?.excludeUserId ?? null;
      const tenantId = opts?.tenantId ?? null;
      if (orgUnitId) {
        const { rows } = await queryDb<{ manager: string | null }>(
          `SELECT COALESCE(NULLIF(config->>'manager_user_id', ''), owner_id) AS manager
           FROM teams WHERE id = $1 LIMIT 1`,
          [orgUnitId],
        );
        const manager = rows[0]?.manager ?? null;
        if (manager && manager !== exclude) return manager;
      }
      // 组织无负责人（或负责人就是当前处理人）时的兜底：
      // 同租户内最早创建的启用管理员，保证升级一定换人、且不跨租户。
      const { rows } = tenantId
        ? await queryDb<{ id: string }>(
            `SELECT id FROM users
             WHERE role = 'admin' AND status = 'active' AND tenant_id = $1
               AND ($2::text IS NULL OR id <> $2)
             ORDER BY created_at ASC LIMIT 1`,
            [tenantId, exclude],
          )
        : await queryDb<{ id: string }>(
            `SELECT id FROM users
             WHERE role = 'admin' AND status = 'active'
               AND ($1::text IS NULL OR id <> $1)
             ORDER BY created_at ASC LIMIT 1`,
            [exclude],
          );
      return rows[0]?.id ?? null;
    },
  };
}
