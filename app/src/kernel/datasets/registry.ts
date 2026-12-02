import { createHash, randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import { KernelError } from '../errors';
import type { Role } from '../contracts';
import type { MaskType } from '../masking';
import type {
  DatasetColumnDefinition,
  DatasetDefinition,
  DatasetRowPolicy,
} from './types';

interface DatasetSnapshot {
  dataset: {
    id: string;
    key: string;
    version: number;
    connectionRef: string;
    schemaName: string;
    relationName: string;
    relationKind: 'table' | 'view';
    rowScope: DatasetDefinition['rowScope'];
    tenantColumn: string | null;
    orgColumn: string | null;
    ownerColumn: string | null;
    maxRows: number;
    maxScanBytes: number;
    queryTimeoutMs: number;
  };
  columns: Array<{
    name: string;
    dataType: string;
    sensitivity: DatasetColumnDefinition['sensitivity'];
    maskType: MaskType | null;
    maskFieldKey: string | null;
    usage: DatasetColumnDefinition['usage'];
    hidden: boolean;
    allowedRoles: Role[];
    deniedRoles: Role[];
  }>;
  rowPolicies: DatasetRowPolicy[];
}

interface DatasetRow {
  id: string;
  dataset_key: string;
  version: number;
  name: string;
  connection_ref: string;
  schema_name: string;
  relation_name: string;
  relation_kind: 'table' | 'view';
  row_scope: DatasetDefinition['rowScope'];
  tenant_column: string | null;
  org_column: string | null;
  owner_column: string | null;
  max_rows: number;
  max_scan_bytes: number | string;
  query_timeout_ms: number;
  status: string;
  catalog_hash: string;
}

interface VersionRow {
  snapshot: DatasetSnapshot;
  status: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function datasetCatalogHash(snapshot: DatasetSnapshot): string {
  return createHash('sha256').update(stableStringify(snapshot)).digest('hex');
}

function toDefinition(row: DatasetRow, snapshot: DatasetSnapshot): DatasetDefinition {
  return {
    id: row.id,
    key: row.dataset_key,
    version: row.version,
    connectionRef: row.connection_ref,
    schemaName: row.schema_name,
    relationName: row.relation_name,
    relationKind: row.relation_kind,
    rowScope: row.row_scope,
    tenantColumn: row.tenant_column,
    orgColumn: row.org_column,
    ownerColumn: row.owner_column,
    maxRows: Number(row.max_rows),
    maxScanBytes: Number(row.max_scan_bytes),
    queryTimeoutMs: Number(row.query_timeout_ms),
    columns: snapshot.columns ?? [],
    rowPolicies: snapshot.rowPolicies ?? [],
  };
}

export async function loadDatasetDefinition(input: {
  tenantId: string;
  datasetKey: string;
  version: number;
}): Promise<DatasetDefinition> {
  const { rows } = await queryDb<DatasetRow & { version_status: string }>(
    `SELECT d.*, v.status AS version_status
     FROM kernel_datasets d
     JOIN kernel_dataset_versions v
       ON v.dataset_id = d.id AND v.version = d.version
     WHERE d.tenant_id = $1 AND d.dataset_key = $2 AND d.version = $3
     LIMIT 1`,
    [input.tenantId, input.datasetKey, input.version],
  );
  const row = rows[0];
  if (!row) {
    throw new KernelError('DATASET_NOT_FOUND', '数据集不存在');
  }
  if (row.status !== 'active' || row.version_status !== 'active') {
    throw new KernelError('DATASET_DISABLED', '数据集未启用');
  }
  const versionRows = await queryDb<VersionRow>(
    `SELECT snapshot, status FROM kernel_dataset_versions
     WHERE dataset_id = $1 AND version = $2 LIMIT 1`,
    [row.id, row.version],
  );
  const version = versionRows.rows[0];
  if (!version) {
    throw new KernelError('DATASET_VERSION_UNPINNED', '数据集版本不存在');
  }
  return toDefinition(row, version.snapshot);
}

export async function listDatasets(tenantId: string): Promise<Array<{
  id: string;
  key: string;
  version: number;
  name: string;
  status: string;
  rowScope: string;
  relation: { schema: string; name: string; kind: string };
  maxRows: number;
  maxScanBytes: number;
  updatedAt: string;
}>> {
  const { rows } = await queryDb<{
    id: string;
    dataset_key: string;
    version: number;
    name: string;
    status: string;
    row_scope: string;
    schema_name: string;
    relation_name: string;
    relation_kind: string;
    max_rows: number;
    max_scan_bytes: number | string;
    updated_at: Date | string;
  }>(
    `SELECT DISTINCT ON (dataset_key)
       id, dataset_key, version, name, status, row_scope, schema_name,
       relation_name, relation_kind, max_rows, max_scan_bytes, updated_at
     FROM kernel_datasets
     WHERE tenant_id = $1
     ORDER BY dataset_key, version DESC`,
    [tenantId],
  );
  return rows.map((row) => ({
    id: row.id,
    key: row.dataset_key,
    version: Number(row.version),
    name: row.name,
    status: row.status,
    rowScope: row.row_scope,
    relation: {
      schema: row.schema_name,
      name: row.relation_name,
      kind: row.relation_kind,
    },
    maxRows: Number(row.max_rows),
    maxScanBytes: Number(row.max_scan_bytes),
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : row.updated_at.toISOString(),
  }));
}

export interface PublishDatasetInput {
  tenantId: string;
  actorId: string;
  key: string;
  name: string;
  description?: string | null;
  connectionRef: string;
  schemaName: string;
  relationName: string;
  relationKind: 'table' | 'view';
  rowScope: DatasetDefinition['rowScope'];
  tenantColumn?: string | null;
  orgColumn?: string | null;
  ownerColumn?: string | null;
  maxRows: number;
  maxScanBytes: number;
  queryTimeoutMs: number;
  columns: DatasetColumnDefinition[];
  rowPolicies: DatasetRowPolicy[];
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function assertIdent(value: string, label: string): void {
  if (!IDENT.test(value)) {
    throw new KernelError('MANIFEST_INVALID', `${label} 不是合法标识符`, {
      details: { value },
    });
  }
}

export async function publishDataset(input: PublishDatasetInput): Promise<{
  key: string;
  version: number;
  id: string;
}> {
  if (!/^[a-z][a-z0-9_.-]{1,127}$/.test(input.key)) {
    throw new KernelError('MANIFEST_INVALID', '数据集 key 必须是小写字母开头的点分标识');
  }
  assertIdent(input.key.replace(/\./g, '_'), 'key');
  assertIdent(input.schemaName, 'schema');
  assertIdent(input.relationName, 'relation');
  if (!Number.isFinite(input.maxScanBytes) || input.maxScanBytes <= 0) {
    throw new KernelError('MANIFEST_INVALID', 'maxScanBytes 必须为正数');
  }
  if (!Number.isFinite(input.maxRows) || input.maxRows <= 0) {
    throw new KernelError('MANIFEST_INVALID', 'maxRows 必须为正数');
  }
  if (input.columns.length === 0) {
    throw new KernelError('MANIFEST_INVALID', '数据集至少需要一个列');
  }
  const columnNames = new Set<string>();
  for (const column of input.columns) {
    assertIdent(column.name, 'column');
    if (columnNames.has(column.name)) {
      throw new KernelError('MANIFEST_INVALID', `列重复：${column.name}`);
    }
    columnNames.add(column.name);
  }
  for (const policy of input.rowPolicies) {
    assertIdent(policy.columnName, 'row policy column');
    if (!columnNames.has(policy.columnName)) {
      throw new KernelError('MANIFEST_INVALID', `行策略列不在列目录：${policy.columnName}`);
    }
  }
  if (input.rowScope !== 'global' && input.rowPolicies.length === 0) {
    throw new KernelError('MANIFEST_INVALID', '非全局数据集必须声明行策略');
  }

  const id = `kds_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const versionRows = await queryDb<{ next_version: number | string }>(
    `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
     FROM kernel_datasets WHERE tenant_id = $1 AND dataset_key = $2`,
    [input.tenantId, input.key],
  );
  const version = Number(versionRows.rows[0]?.next_version ?? 1);

  const snapshot: DatasetSnapshot = {
    dataset: {
      id,
      key: input.key,
      version,
      connectionRef: input.connectionRef,
      schemaName: input.schemaName,
      relationName: input.relationName,
      relationKind: input.relationKind,
      rowScope: input.rowScope,
      tenantColumn: input.tenantColumn ?? null,
      orgColumn: input.orgColumn ?? null,
      ownerColumn: input.ownerColumn ?? null,
      maxRows: input.maxRows,
      maxScanBytes: input.maxScanBytes,
      queryTimeoutMs: input.queryTimeoutMs,
    },
    columns: input.columns.map((column) => ({
      name: column.name,
      dataType: column.dataType,
      sensitivity: column.sensitivity,
      maskType: column.maskType,
      maskFieldKey: column.maskFieldKey,
      usage: column.usage,
      hidden: column.hidden,
      allowedRoles: column.allowedRoles,
      deniedRoles: column.deniedRoles,
    })),
    rowPolicies: input.rowPolicies,
  };
  const catalogHash = datasetCatalogHash(snapshot);

  await queryDb(
    `INSERT INTO kernel_datasets
       (id, tenant_id, dataset_key, version, name, description, connection_ref,
        schema_name, relation_name, relation_kind, row_scope, tenant_column,
        org_column, owner_column, max_rows, max_scan_bytes, query_timeout_ms,
        status, catalog_hash, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
             'active',$18,$19)`,
    [
      id,
      input.tenantId,
      input.key,
      version,
      input.name,
      input.description ?? null,
      input.connectionRef,
      input.schemaName,
      input.relationName,
      input.relationKind,
      input.rowScope,
      input.tenantColumn ?? null,
      input.orgColumn ?? null,
      input.ownerColumn ?? null,
      input.maxRows,
      input.maxScanBytes,
      input.queryTimeoutMs,
      catalogHash,
      input.actorId,
    ],
  );

  for (let index = 0; index < input.columns.length; index += 1) {
    const column = input.columns[index];
    assertIdent(column.name, 'column');
    await queryDb(
      `INSERT INTO kernel_dataset_columns
         (id, tenant_id, dataset_id, ordinal, column_name, data_type, nullable,
          sensitivity, mask_type, mask_field_key, usage, hidden, allowed_roles, denied_roles)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        `kdc_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        input.tenantId,
        id,
        index + 1,
        column.name,
        column.dataType,
        true,
        column.sensitivity,
        column.maskType,
        column.maskFieldKey,
        column.usage,
        column.hidden,
        column.allowedRoles,
        column.deniedRoles,
      ],
    );
  }

  for (const policy of input.rowPolicies) {
    assertIdent(policy.columnName, 'row policy column');
    await queryDb(
      `INSERT INTO kernel_dataset_row_policies
         (id, tenant_id, dataset_id, column_name, source, operator, required)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        `kdr_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        input.tenantId,
        id,
        policy.columnName,
        policy.source,
        policy.operator,
        policy.required,
      ],
    );
  }

  await queryDb(
    `INSERT INTO kernel_dataset_versions
       (dataset_id, version, tenant_id, snapshot, catalog_hash, status, created_by)
     VALUES ($1,$2,$3,$4,$5,'active',$6)`,
    [id, version, input.tenantId, snapshot, catalogHash, input.actorId],
  );

  return { key: input.key, version, id };
}
