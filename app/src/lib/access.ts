/**
 * 统一权限判断层（服务端）。
 *
 * 角色能力（服务端与前端共用同一套语义，纯逻辑见 lib/roles.ts）：
 *  - admin：所有资源的读写；
 *  - member：可读写自己创建的资源；owner 为空的历史资源仅 admin 可写；
 *  - viewer：只读，所有写操作在中间件层就被拒绝。
 *
 * 资源归属约定：
 *  - workflows / teams / models 使用 owner_id；
 *  - mechanism_runtimes / mechanism_data_sources 使用 created_by；
 *  - mechanism_models 使用 owner_id（见 lib/mechanism.ts 的 assertWriteAccess）。
 */
import { apiError, queryDb } from './db';
import type { AuthUser } from './auth';
import { canWrite } from './roles';

export {
  ROLE_VALUES,
  PERMISSIONS,
  PERMISSION_CATALOG,
  isRole,
  canWrite,
  canWriteResource,
  canManageQuality,
  hasPermission,
  permissionsForRole,
  permissionDefinition,
  isReadOnlyRole,
  invocationDetailAccess,
  maskInvocationRecord,
  MASKED_PAYLOAD,
} from './roles';
export type { PermissionDefinition } from './roles';
export type { InvocationDetailAccess } from './roles';

/** 资源归属列：这些表统一用 owner_id / created_by 记录创建者 */
const RESOURCE_OWNER_COLUMNS = {
  workflows: 'owner_id',
  teams: 'owner_id',
  models: 'owner_id',
  mechanism_runtimes: 'created_by',
  mechanism_data_sources: 'created_by',
} as const;

export type OwnedResourceTable = keyof typeof RESOURCE_OWNER_COLUMNS;

/**
 * 校验“创建者或管理员”写权限。
 * 返回 null 表示放行；否则返回可直接 return 的 Response（403/404）。
 */
export async function requireResourceWrite(
  user: Pick<AuthUser, 'id' | 'role'>,
  table: OwnedResourceTable,
  id: string,
): Promise<Response | null> {
  if (user.role === 'admin') return null;
  if (!canWrite(user)) return apiError('当前角色无写入权限（需要 member 及以上）', 403, 403);

  const column = RESOURCE_OWNER_COLUMNS[table];
  const { rows } = await queryDb<{ owner: string | null }>(
    `SELECT ${column} AS owner FROM public.${table} WHERE id = $1`,
    [id],
  );
  if (rows.length === 0) return apiError('资源不存在', 404, 404);
  if (!rows[0].owner) {
    return apiError('该历史资源未记录创建者，仅管理员可修改', 403, 403);
  }
  if (rows[0].owner !== user.id) {
    return apiError('无权修改他人创建的资源（仅创建者或管理员可操作）', 403, 403);
  }
  return null;
}
