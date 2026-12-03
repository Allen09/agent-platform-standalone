/**
 * 组织树纯函数（无数据库依赖，便于单测）。
 *
 * 采用「parent_id + 物化路径」：
 *   - 根节点 path = `/<id>/`
 *   - 子节点 path = `<父 path><id>/`，因此子树过滤是 path 前缀匹配；
 *   - 前缀带分隔符，`/a/` 不会误匹配 `/ab/`。
 */

export const ORG_PATH_SEPARATOR = '/';

/** 根节点路径 */
export function orgRootPath(id: string): string {
  return `${ORG_PATH_SEPARATOR}${id}${ORG_PATH_SEPARATOR}`;
}

/** 子节点路径；父路径缺失时按根节点处理父组织 */
export function orgChildPath(parentPath: string | null | undefined, id: string): string {
  const parent = normalizeOrgPath(parentPath, '');
  return parent ? `${parent}${id}${ORG_PATH_SEPARATOR}` : orgRootPath(id);
}

/**
 * 归一化历史路径：
 *   - null / 空 / 不以 `/` 开头或结尾 → 视为缺失；
 *   - 缺失时按根节点 `/<id>/` 处理（id 为空字符串时返回 `''`，供父路径缺省使用）。
 */
export function normalizeOrgPath(path: string | null | undefined, id: string): string {
  const text = typeof path === 'string' ? path.trim() : '';
  if (text) {
    const withLeading = text.startsWith(ORG_PATH_SEPARATOR)
      ? text
      : `${ORG_PATH_SEPARATOR}${text}`;
    return withLeading.endsWith(ORG_PATH_SEPARATOR)
      ? withLeading
      : `${withLeading}${ORG_PATH_SEPARATOR}`;
  }
  return id ? orgRootPath(id) : '';
}

/** candidate 是否等于 ancestor 或位于其子树内（按路径前缀） */
export function isSelfOrDescendantPath(
  candidatePath: string | null | undefined,
  ancestorPath: string | null | undefined,
): boolean {
  const candidate = normalizeOrgPath(candidatePath, '');
  const ancestor = normalizeOrgPath(ancestorPath, '');
  if (!candidate || !ancestor) return false;
  return candidate === ancestor || candidate.startsWith(ancestor);
}

/**
 * 把 nodeId 挂到 newParentId 下是否会形成环。
 *
 * 环的两种来源：
 *   1) 自己挂到自己；
 *   2) 挂到自己的后代（新父路径以自身路径为前缀）。
 * 返回 true 表示应当拒绝。
 */
export function wouldCreateOrgCycle(input: {
  nodeId: string;
  newParentId: string | null | undefined;
  pathOf: (id: string) => string | null | undefined;
}): boolean {
  const parentId = input.newParentId ?? null;
  if (!parentId) return false;
  if (parentId === input.nodeId) return true;
  const selfPath = normalizeOrgPath(input.pathOf(input.nodeId), input.nodeId);
  const parentPath = normalizeOrgPath(input.pathOf(parentId), parentId);
  return isSelfOrDescendantPath(parentPath, selfPath);
}

/** 从扁平行里取出某组织及其全部后代 id（含自身），用于纯函数测试与内存计算 */
export function subtreeIds(
  rows: Array<{ id: string; path?: string | null }>,
  rootId: string,
): string[] {
  const root = rows.find((row) => row.id === rootId);
  const rootPath = normalizeOrgPath(root?.path, rootId);
  if (!rootPath) return [];
  return rows
    .filter((row) => isSelfOrDescendantPath(normalizeOrgPath(row.path, row.id), rootPath))
    .map((row) => row.id);
}
