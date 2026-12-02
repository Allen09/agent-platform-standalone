import type {
  DatasetColumnUsage,
  DatasetRowScope,
  DatasetSensitivity,
  Role,
} from '../contracts';
import type { MaskType } from '../masking';

export interface DatasetColumnDefinition {
  name: string;
  dataType: string;
  sensitivity: DatasetSensitivity;
  maskType: MaskType | null;
  maskFieldKey: string | null;
  usage: DatasetColumnUsage;
  hidden: boolean;
  allowedRoles: Role[];
  deniedRoles: Role[];
}

export interface DatasetRowPolicy {
  columnName: string;
  source: 'tenant' | 'actor' | 'org_subtree';
  operator: '=' | 'IN';
  required: boolean;
}

export interface DatasetDefinition {
  id: string;
  key: string;
  version: number;
  connectionRef: string;
  schemaName: string;
  relationName: string;
  relationKind: 'table' | 'view';
  rowScope: DatasetRowScope;
  tenantColumn: string | null;
  orgColumn: string | null;
  ownerColumn: string | null;
  maxRows: number;
  maxScanBytes: number;
  queryTimeoutMs: number;
  columns: DatasetColumnDefinition[];
  rowPolicies: DatasetRowPolicy[];
}

export interface ProjectionColumn {
  outputName: string;
  sourceColumn: DatasetColumnDefinition | null;
  type: string;
  masked: boolean;
}

export interface ValidatedQuery {
  sql: string;
  params: unknown[];
  projection: ProjectionColumn[];
  omittedColumns: string[];
  referencedColumns: string[];
}

export interface DatasetScopeContext {
  tenantId: string;
  actorId: string;
  actorRole: Role;
  orgUnits: string[];
}
