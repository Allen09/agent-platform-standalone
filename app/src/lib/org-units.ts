/**
 * 组织树读写（teams 即组织单元，org_units 视图与 teams 同源）。
 *
 * - parent_id + 物化路径 path：子树查询为 path 前缀匹配；
 * - 创建/移动节点时统一走本模块，保证 path 与 parent_id 一致；
 * - 移动前做环检测（不能挂到自己或自己的后代下）。
 */
import { queryDb } from '@/lib/db';
import {
  isSelfOrDescendantPath,
  normalizeOrgPath,
  orgChildPath,
  orgRootPath,
} from '@/kernel/identity/org-tree';

export interface OrgUnitRecord {
  id: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  path: string | null;
  manager_user_id: string | null;
  owner_id: string | null;
  created_at: string;
  updated_at: string;
}

interface OrgUnitRow {
  id: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  path: string | null;
  manager_user_id: string | null;
  owner_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export type OrgUnitErrorCode =
  | 'ORG_UNIT_NOT_FOUND'
  | 'ORG_UNIT_PARENT_NOT_FOUND'
  | 'ORG_UNIT_CYCLE'
  | 'ORG_UNIT_HAS_CHILDREN';

export class OrgUnitError extends Error {
  code: OrgUnitErrorCode;

  constructor(code: OrgUnitErrorCode, message: string) {
    super(message);
    this.name = 'OrgUnitError';
    this.code = code;
  }
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toRecord(row: OrgUnitRow): OrgUnitRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    parent_id: row.parent_id ?? null,
    path: row.path ?? null,
    manager_user_id: row.manager_user_id ?? null,
    owner_id: row.owner_id ?? null,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

const SELECT_COLUMNS = `t.id, t.name, t.description, t.parent_id, t.path,
  COALESCE(NULLIF(t.config->>'manager_user_id', ''), t.owner_id) AS manager_user_id,
  t.owner_id, t.created_at, t.updated_at`;

export async function listOrgUnits(): Promise<OrgUnitRecord[]> {
  const { rows } = await queryDb<OrgUnitRow>(
    `SELECT ${SELECT_COLUMNS}
       FROM public.teams t
      ORDER BY COALESCE(t.path, '/' || t.id || '/') ASC, t.name ASC`,
  );
  return rows.map(toRecord);
}

export async function getOrgUnit(id: string): Promise<OrgUnitRecord | null> {
  const { rows } = await queryDb<OrgUnitRow>(
    `SELECT ${SELECT_COLUMNS} FROM public.teams t WHERE t.id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

/** 组织子树（含自身）；组织不存在时按旧口径返回自身 id，保持 fail-closed 的作用域 */
export async function orgSubtreeIds(orgUnitId: string): Promise<string[]> {
  if (!orgUnitId) return [];
  const root = await getOrgUnit(orgUnitId);
  const rootPath = normalizeOrgPath(root?.path, orgUnitId);
  if (!root) return [orgUnitId];
  const { rows } = await queryDb<{ id: string }>(
    `SELECT t.id
       FROM public.teams t
      WHERE COALESCE(NULLIF(t.path, ''), '/' || t.id || '/') = $1
         OR LEFT(COALESCE(NULLIF(t.path, ''), '/' || t.id || '/'), char_length($1)) = $1
      ORDER BY COALESCE(t.path, '/' || t.id || '/') ASC`,
    [rootPath],
  );
  return rows.map((row) => row.id);
}

export async function createOrgUnit(input: {
  id: string;
  name: string;
  description?: string | null;
  parentId?: string | null;
  ownerId?: string | null;
}): Promise<OrgUnitRecord> {
  const parentId = input.parentId ?? null;
  let parentPath = '';
  if (parentId) {
    const parent = await getOrgUnit(parentId);
    if (!parent) {
      throw new OrgUnitError('ORG_UNIT_PARENT_NOT_FOUND', '父组织不存在');
    }
    parentPath = normalizeOrgPath(parent.path, parentId);
  }
  const path = parentId ? orgChildPath(parentPath, input.id) : orgRootPath(input.id);
  await queryDb(
    `INSERT INTO public.teams (id, name, description, parent_id, path, config, owner_id)
     VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, $6)`,
    [input.id, input.name, input.description ?? null, parentId, path, input.ownerId ?? null],
  );
  const created = await getOrgUnit(input.id);
  if (!created) throw new OrgUnitError('ORG_UNIT_NOT_FOUND', '组织创建失败');
  return created;
}

/**
 * 移动组织（parentId=null 表示升为根）。
 * 单条 UPDATE 同步节点与全部后代的 path；父级只改被移动节点本身。
 */
export async function moveOrgUnit(
  id: string,
  parentId: string | null,
): Promise<OrgUnitRecord> {
  const target = await getOrgUnit(id);
  if (!target) throw new OrgUnitError('ORG_UNIT_NOT_FOUND', '组织不存在');

  const targetPath = normalizeOrgPath(target.path, id);
  let newPath = orgRootPath(id);
  if (parentId) {
    if (parentId === id) {
      throw new OrgUnitError('ORG_UNIT_CYCLE', '不能把组织挂到自己下面');
    }
    const parent = await getOrgUnit(parentId);
    if (!parent) throw new OrgUnitError('ORG_UNIT_PARENT_NOT_FOUND', '父组织不存在');
    const parentPath = normalizeOrgPath(parent.path, parentId);
    if (isSelfOrDescendantPath(parentPath, targetPath)) {
      throw new OrgUnitError('ORG_UNIT_CYCLE', '不能把组织挂到自己的后代下面');
    }
    newPath = orgChildPath(parentPath, id);
  }
  if (newPath === targetPath && target.parent_id === parentId) return target;

  await queryDb(
    `UPDATE public.teams
        SET path = $1 || substring(path FROM char_length($2) + 1),
            parent_id = CASE WHEN id = $3 THEN $4 ELSE parent_id END,
            updated_at = NOW()
      WHERE id = $3
         OR (path IS NOT NULL AND LEFT(path, char_length($2)) = $2)`,
    [newPath, targetPath, id, parentId],
  );
  const moved = await getOrgUnit(id);
  if (!moved) throw new OrgUnitError('ORG_UNIT_NOT_FOUND', '组织不存在');
  return moved;
}

export async function orgUnitHasChildren(id: string): Promise<boolean> {
  const { rows } = await queryDb<{ n: number }>(
    `SELECT 1 AS n FROM public.teams WHERE parent_id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0;
}
