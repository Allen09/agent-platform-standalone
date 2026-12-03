import { queryDb } from '@/lib/db';
import { orgSubtreeIds } from '@/lib/org-units';
import type { IdentityApi, KernelUser, Role } from '../contracts';

/**
 * 身份与组织。
 *
 * 数据来源是 users / teams（teams 即组织单元，org_units 视图同源）：
 * - 用户主组织 = users.team_id
 * - 组织负责人 = teams.config->>'manager_user_id'，回退 teams.owner_id
 * - 组织子树 = parent_id + 物化路径（orgUnitId 及其全部后代）
 *
 * 上级组织默认能看到下级数据；平级与上级不在子树内，仍按默认拒绝。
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
      return orgSubtreeIds(orgUnitId);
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
