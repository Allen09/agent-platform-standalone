import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import {
  isKernelError,
  listDatasets,
  publishDataset,
  toErrorResponse,
  type DatasetColumnDefinition,
  type DatasetRowPolicy,
} from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/datasets — 租户数据集目录（每个 key 的最新版本） */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  try {
    const items = await listDatasets(tenantOf(actor));
    return apiSuccess({ items, tenant_id: tenantOf(actor) });
  } catch (err) {
    if (err instanceof Error && !isKernelError(err)) {
      return apiError(err.message);
    }
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

interface DatasetBody {
  key?: unknown;
  name?: unknown;
  description?: unknown;
  connection_ref?: unknown;
  schema_name?: unknown;
  relation_name?: unknown;
  relation_kind?: unknown;
  row_scope?: unknown;
  tenant_column?: unknown;
  org_column?: unknown;
  owner_column?: unknown;
  max_rows?: unknown;
  max_scan_bytes?: unknown;
  query_timeout_ms?: unknown;
  columns?: unknown;
  row_policies?: unknown;
}

function requiredString(body: DatasetBody, key: keyof DatasetBody): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${String(key)} 必须是非空字符串`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function parseColumns(value: unknown): DatasetColumnDefinition[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('columns 必须是非空数组');
  }
  return value.map((item, index) => {
    const column = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const usage = column.usage;
    if (usage !== undefined && !['select', 'select_filter', 'free'].includes(String(usage))) {
      throw new Error(`columns[${index}].usage 非法`);
    }
    const sensitivity = column.sensitivity;
    if (
      sensitivity !== undefined &&
      !['public', 'internal', 'confidential', 'pii'].includes(String(sensitivity))
    ) {
      throw new Error(`columns[${index}].sensitivity 非法`);
    }
    return {
      name: String(column.name ?? '').trim(),
      dataType: String(column.data_type ?? 'text').trim(),
      sensitivity: (sensitivity ?? 'internal') as DatasetColumnDefinition['sensitivity'],
      maskType: (optionalString(column.mask_type) ?? null) as DatasetColumnDefinition['maskType'],
      maskFieldKey: optionalString(column.mask_field_key),
      usage: (usage ?? 'select') as DatasetColumnDefinition['usage'],
      hidden: column.hidden === true,
      allowedRoles: Array.isArray(column.allowed_roles)
        ? (column.allowed_roles.map(String) as DatasetColumnDefinition['allowedRoles'])
        : ['admin', 'member', 'viewer'],
      deniedRoles: Array.isArray(column.denied_roles)
        ? (column.denied_roles.map(String) as DatasetColumnDefinition['deniedRoles'])
        : [],
    };
  });
}

function parseRowPolicies(value: unknown): DatasetRowPolicy[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('row_policies 必须是数组');
  return value.map((item, index) => {
    const policy = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const source = String(policy.source ?? '');
    if (!['tenant', 'actor', 'org_subtree'].includes(source)) {
      throw new Error(`row_policies[${index}].source 非法`);
    }
    const operator = String(policy.operator ?? '=');
    if (!['=', 'IN'].includes(operator)) {
      throw new Error(`row_policies[${index}].operator 非法`);
    }
    return {
      columnName: String(policy.column_name ?? '').trim(),
      source: source as DatasetRowPolicy['source'],
      operator: operator as DatasetRowPolicy['operator'],
      required: policy.required !== false,
    };
  });
}

/** POST /api/v1/kernel/datasets — 管理员发布新版本数据集 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以发布数据集', 403, 403);

  let body: DatasetBody;
  try {
    body = (await request.json()) as DatasetBody;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  try {
    const relationKind = String(body.relation_kind ?? 'table');
    if (!['table', 'view'].includes(relationKind)) {
      return apiError('relation_kind 必须是 table 或 view');
    }
    const rowScope = String(body.row_scope ?? 'tenant');
    if (!['tenant', 'org', 'user', 'global'].includes(rowScope)) {
      return apiError('row_scope 非法');
    }
    const result = await publishDataset({
      tenantId: tenantOf(actor),
      actorId: actor.id,
      key: requiredString(body, 'key'),
      name: requiredString(body, 'name'),
      description: optionalString(body.description),
      connectionRef: requiredString(body, 'connection_ref'),
      schemaName: requiredString(body, 'schema_name'),
      relationName: requiredString(body, 'relation_name'),
      relationKind: relationKind as 'table' | 'view',
      rowScope: rowScope as 'tenant' | 'org' | 'user' | 'global',
      tenantColumn: optionalString(body.tenant_column),
      orgColumn: optionalString(body.org_column),
      ownerColumn: optionalString(body.owner_column),
      maxRows: positiveInt(body.max_rows, 1000),
      maxScanBytes: positiveInt(body.max_scan_bytes, 64 * 1024 * 1024),
      queryTimeoutMs: positiveInt(body.query_timeout_ms, 10_000),
      columns: parseColumns(body.columns),
      rowPolicies: parseRowPolicies(body.row_policies),
    });
    return apiSuccess({ dataset: result });
  } catch (err) {
    if (err instanceof Error && !isKernelError(err)) {
      return apiError(err.message);
    }
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
