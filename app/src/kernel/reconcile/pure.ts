import { sha256, stableStringify } from '../util';
import {
  RECONCILE_DIFF_KINDS,
  type ComputedDiff,
  type ConvergencePlan,
  type ExistingDiffState,
  type ReconcileComputeResult,
  type ReconcileDiffKind,
  type ReconcileDiffStats,
  type ReconcileExternalSource,
  type ReconcileFieldMapping,
  type ReconcileInternalSource,
  type ReconcileKeySpec,
  type ReconcileTaskInput,
} from './types';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const DEFAULT_LIMIT = 5000;
const MAX_LIMIT = 50000;

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function asStringArray(value: unknown, label: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(`${label} 必须是非空字符串数组`);
  }
  const out = value.map((item) => String(item).trim());
  if (out.some((item) => !item)) throw new Error(`${label} 不能包含空值`);
  return out;
}

function assertIdentifier(value: string, label: string): string {
  if (!IDENTIFIER.test(value)) {
    throw new Error(`${label} 不是合法标识符：${value}`);
  }
  return value;
}

function assertTableName(value: string): string {
  const parts = value.split('.');
  if (parts.length > 2) throw new Error(`内部数据表名不合法：${value}`);
  for (const part of parts) assertIdentifier(part, '内部数据表名');
  return value;
}

function clampLimit(value: unknown, label: string): number {
  const n = Number(value ?? DEFAULT_LIMIT);
  if (!Number.isFinite(n)) throw new Error(`${label} 必须是数字`);
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(n)));
}

export function validateInternalSource(value: unknown): ReconcileInternalSource {
  const input = asObject(value, 'internal_source');
  const table = String(input.table ?? '').trim();
  if (!table) throw new Error('internal_source.table 必填');
  assertTableName(table);
  const columns = asStringArray(input.columns, 'internal_source.columns');
  for (const column of columns) assertIdentifier(column, 'internal_source.columns');
  const tenantColumn =
    input.tenant_column === null
      ? null
      : input.tenant_column === undefined
        ? 'tenant_id'
        : assertIdentifier(String(input.tenant_column).trim(), 'internal_source.tenant_column');
  const filters: Record<string, string | number | boolean | null> = {};
  if (input.filters !== undefined && input.filters !== null) {
    for (const [key, raw] of Object.entries(asObject(input.filters, 'internal_source.filters'))) {
      assertIdentifier(key, 'internal_source.filters');
      if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' || raw === null) {
        filters[key] = raw;
      } else {
        throw new Error(`internal_source.filters.${key} 只允许标量值`);
      }
    }
  }
  return {
    table,
    columns,
    tenant_column: tenantColumn,
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
    limit: clampLimit(input.limit, 'internal_source.limit'),
  };
}

export function validateExternalSource(value: unknown): ReconcileExternalSource {
  const input = asObject(value, 'external_source');
  const connectionRef = String(input.connection_ref ?? '').trim();
  if (!connectionRef) throw new Error('external_source.connection_ref 必填');
  let request: Record<string, unknown> | undefined;
  if (input.request !== undefined && input.request !== null) {
    request = asObject(input.request, 'external_source.request');
  }
  const recordsPath =
    input.records_path === undefined || input.records_path === null
      ? null
      : String(input.records_path).trim() || null;
  const timeoutRaw = Number(input.timeout_ms ?? 10000);
  if (!Number.isFinite(timeoutRaw)) throw new Error('external_source.timeout_ms 必须是数字');
  return {
    connection_ref: connectionRef,
    ...(request ? { request } : {}),
    records_path: recordsPath,
    timeout_ms: Math.max(500, Math.min(60000, Math.trunc(timeoutRaw))),
  };
}

export function validateKeySpec(value: unknown): ReconcileKeySpec {
  const input = asObject(value, 'key_spec');
  const internal = asStringArray(input.internal, 'key_spec.internal');
  const external = asStringArray(input.external, 'key_spec.external');
  if (internal.length !== external.length) {
    throw new Error('key_spec.internal 与 key_spec.external 数量必须一致');
  }
  return {
    internal,
    external,
    trim: input.trim === undefined ? true : Boolean(input.trim),
    case_sensitive: input.case_sensitive === undefined ? true : Boolean(input.case_sensitive),
  };
}

export function validateFieldMappings(value: unknown): ReconcileFieldMapping[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('field_mappings 必须是非空数组');
  }
  return value.map((raw, index) => {
    const item = asObject(raw, `field_mappings[${index}]`);
    const internal = String(item.internal ?? '').trim();
    const external = String(item.external ?? '').trim();
    if (!internal || !external) {
      throw new Error(`field_mappings[${index}] 需要 internal / external`);
    }
    const type = item.type === undefined ? undefined : String(item.type);
    if (type !== undefined && !['string', 'number', 'decimal', 'boolean'].includes(type)) {
      throw new Error(`field_mappings[${index}].type 不受支持：${type}`);
    }
    const tolerance = item.tolerance === undefined ? undefined : Number(item.tolerance);
    if (tolerance !== undefined && (!Number.isFinite(tolerance) || tolerance < 0)) {
      throw new Error(`field_mappings[${index}].tolerance 必须是非负数字`);
    }
    return {
      internal,
      external,
      ...(type ? { type: type as ReconcileFieldMapping['type'] } : {}),
      ...(tolerance !== undefined ? { tolerance } : {}),
      null_equals_empty: Boolean(item.null_equals_empty),
    };
  });
}

/** 按路径取值：支持 a.b.0.c；空路径返回原值 */
export function pickPath(source: unknown, path: string): unknown {
  if (path === '' || path === '$') return source;
  let current: unknown = source;
  for (const part of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function normalizeKeyPart(value: unknown, opts: ReconcileKeySpec): string | null {
  if (value === null || value === undefined) return null;
  let text: string;
  if (typeof value === 'string') {
    text = opts.trim === false ? value : value.trim();
    if (opts.case_sensitive === false) text = text.toLowerCase();
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    text = String(value);
  } else {
    text = stableStringify(value);
  }
  if (text === '') return null;
  return text;
}

/** 生成复合比对键；任一键字段缺失/为空视为无效行 */
export function buildMatchKey(
  row: unknown,
  paths: string[],
  opts: ReconcileKeySpec,
): { key: string | null; missing: string[] } {
  if (paths.length === 0) return { key: null, missing: [] };
  const parts: string[] = [];
  const missing: string[] = [];
  for (const path of paths) {
    const normalized = normalizeKeyPart(pickPath(row, path), opts);
    if (normalized === null) missing.push(path);
    else parts.push(normalized);
  }
  return { key: missing.length === 0 ? parts.join('\u001f') : null, missing };
}

export interface KeyedRows {
  map: Map<string, unknown>;
  duplicateKeys: number;
  invalidKeys: number;
  duplicateKeyList: string[];
}

/** 按键索引；重复键保留首行并计数，避免静默覆盖 */
export function indexRowsByKey(
  rows: unknown[],
  paths: string[],
  opts: ReconcileKeySpec,
): KeyedRows {
  const map = new Map<string, unknown>();
  const duplicateKeyList: string[] = [];
  let duplicateKeys = 0;
  let invalidKeys = 0;
  for (const row of rows) {
    const { key } = buildMatchKey(row, paths, opts);
    if (key === null) {
      invalidKeys += 1;
      continue;
    }
    if (map.has(key)) {
      duplicateKeys += 1;
      if (duplicateKeyList.length < 20) duplicateKeyList.push(key);
      continue;
    }
    map.set(key, row);
  }
  return { map, duplicateKeys, invalidKeys, duplicateKeyList };
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toBooleanValue(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 0 ? false : value === 1 ? true : null;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true' || text === '1') return true;
    if (text === 'false' || text === '0') return false;
  }
  return null;
}

function canonical(value: unknown): string {
  return stableStringify(value === undefined ? null : value);
}

export function isNullish(value: unknown): boolean {
  return value === null || value === undefined;
}

/** 单字段比较：数值按容差，布尔归一，其余按稳定序列化严格比较 */
export function compareMappedValues(
  internal: unknown,
  external: unknown,
  mapping: ReconcileFieldMapping,
): boolean {
  if (mapping.null_equals_empty) {
    const internalEmpty = isNullish(internal) || internal === '';
    const externalEmpty = isNullish(external) || external === '';
    if (internalEmpty && externalEmpty) return true;
  }
  if (mapping.type === 'number' || mapping.type === 'decimal') {
    const left = toFiniteNumber(internal);
    const right = toFiniteNumber(external);
    if (left !== null && right !== null) {
      return Math.abs(left - right) <= (mapping.tolerance ?? 0);
    }
  }
  if (mapping.type === 'boolean') {
    const left = toBooleanValue(internal);
    const right = toBooleanValue(external);
    if (left !== null && right !== null) return left === right;
  }
  return canonical(internal) === canonical(external);
}

function fieldLabel(mapping: ReconcileFieldMapping): string {
  return mapping.internal === mapping.external
    ? mapping.internal
    : `${mapping.internal}->${mapping.external}`;
}

function diffFingerprint(
  taskId: string,
  kind: ReconcileDiffKind,
  matchKey: string,
  field: string | null,
): string {
  return sha256(`${taskId}|${kind}|${matchKey}|${field ?? ''}`);
}

function jsonValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString('base64');
  return value;
}

/**
 * 计算三类差异。
 *
 * 差异清单最多保留 max_diffs 条，超出后 truncated=true；
 * 统计值仍然按全量计算，便于观察真实差异规模。
 */
export function computeReconcileDiffs(
  task: {
    id: string;
    key_spec: ReconcileKeySpec;
    field_mappings: ReconcileFieldMapping[];
    max_diffs?: number;
  },
  internalRows: unknown[],
  externalRows: unknown[],
): ReconcileComputeResult {
  const internal = indexRowsByKey(internalRows, task.key_spec.internal, task.key_spec);
  const external = indexRowsByKey(externalRows, task.key_spec.external, task.key_spec);
  const maxDiffs = Math.max(1, Math.trunc(task.max_diffs ?? DEFAULT_LIMIT));
  const diffs: ComputedDiff[] = [];
  let internalOnly = 0;
  let externalOnly = 0;
  let fieldMismatch = 0;
  let truncated = false;

  const push = (diff: ComputedDiff): void => {
    if (diffs.length >= maxDiffs) {
      truncated = true;
      return;
    }
    diffs.push(diff);
  };

  const keys = Array.from(new Set([...internal.map.keys(), ...external.map.keys()])).sort();
  for (const key of keys) {
    const hasInternal = internal.map.has(key);
    const hasExternal = external.map.has(key);
    if (hasInternal && !hasExternal) {
      internalOnly += 1;
      push({
        kind: 'internal_only',
        match_key: key,
        field: null,
        internal_value: jsonValue(internal.map.get(key)),
        external_value: null,
        fingerprint: diffFingerprint(task.id, 'internal_only', key, null),
      });
      continue;
    }
    if (!hasInternal && hasExternal) {
      externalOnly += 1;
      push({
        kind: 'external_only',
        match_key: key,
        field: null,
        internal_value: null,
        external_value: jsonValue(external.map.get(key)),
        fingerprint: diffFingerprint(task.id, 'external_only', key, null),
      });
      continue;
    }
    const internalRow = internal.map.get(key);
    const externalRow = external.map.get(key);
    for (const mapping of task.field_mappings) {
      const left = pickPath(internalRow, mapping.internal);
      const right = pickPath(externalRow, mapping.external);
      if (compareMappedValues(left, right, mapping)) continue;
      fieldMismatch += 1;
      const field = fieldLabel(mapping);
      push({
        kind: 'field_mismatch',
        match_key: key,
        field,
        internal_value: jsonValue(left),
        external_value: jsonValue(right),
        fingerprint: diffFingerprint(task.id, 'field_mismatch', key, field),
      });
    }
  }

  const stats: ReconcileDiffStats = {
    internal_rows: internalRows.length,
    external_rows: externalRows.length,
    internal_keys: internal.map.size,
    external_keys: external.map.size,
    internal_only: internalOnly,
    external_only: externalOnly,
    field_mismatch: fieldMismatch,
    diff_total: internalOnly + externalOnly + fieldMismatch,
    duplicate_internal_keys: internal.duplicateKeys,
    duplicate_external_keys: external.duplicateKeys,
    invalid_internal_keys: internal.invalidKeys,
    invalid_external_keys: external.invalidKeys,
  };

  return { diffs, stats, truncated };
}

/**
 * 收敛计划：
 *   - 新指纹 → insert；
 *   - 已 resolved 又出现 → reopen；
 *   - 其它状态 → update（值可能变化）；
 *   - 本轮未出现且仍是 open / acknowledged → autoResolve。
 * accepted_* / ignored 是人工结论，不因单轮未出现而改写。
 */
export function planConvergence(
  existing: ExistingDiffState[],
  computed: ComputedDiff[],
): ConvergencePlan {
  const byFingerprint = new Map(existing.map((item) => [item.fingerprint, item]));
  const seen = new Set(computed.map((item) => item.fingerprint));
  const plan: ConvergencePlan = { insert: [], reopen: [], update: [], autoResolve: [] };
  for (const diff of computed) {
    const previous = byFingerprint.get(diff.fingerprint);
    if (!previous) plan.insert.push(diff);
    else if (previous.status === 'resolved') plan.reopen.push(diff);
    else plan.update.push(diff);
  }
  for (const item of existing) {
    if (seen.has(item.fingerprint)) continue;
    if (item.status === 'open' || item.status === 'acknowledged') {
      plan.autoResolve.push(item.fingerprint);
    }
  }
  return plan;
}

function unwrapHttpBody(body: unknown): unknown {
  if (Array.isArray(body)) return body;
  if (body && typeof body === 'object') {
    for (const key of ['items', 'records', 'list', 'data']) {
      const candidate = (body as Record<string, unknown>)[key];
      if (Array.isArray(candidate)) return candidate;
    }
    return [body];
  }
  return body === null || body === undefined ? [] : [body];
}

/**
 * 从适配器结果提取记录数组。
 *
 * 缺省推导：
 *   - postgres → data.rows
 *   - modbus-tcp → { address, value }[]（寄存器地址 + 值）
 *   - http → body 数组，或 body.items / records / list / data 数组，否则单个 body 作为一条
 */
export function extractRecords(input: {
  protocol: string;
  data: Record<string, unknown>;
  recordsPath?: string | null;
}): unknown[] {
  let extracted: unknown;
  if (input.recordsPath) {
    extracted = pickPath(input.data, input.recordsPath);
  } else if (input.protocol === 'postgres') {
    extracted = input.data.rows;
  } else if (input.protocol === 'modbus-tcp') {
    const registers = input.data.registers;
    if (Array.isArray(registers)) {
      const base = Number(input.data.address ?? 0);
      extracted = registers.map((value, index) => ({ address: base + index, value }));
    }
  } else {
    extracted = unwrapHttpBody(input.data.body);
  }
  if (extracted === null || extracted === undefined) return [];
  return Array.isArray(extracted) ? extracted : [extracted];
}

function quoteIdentifier(value: string): string {
  return `"${value}"`;
}

/** 由声明生成参数化只读查询；表名/列名/过滤键全部按标识符校验 */
export function buildInternalQuery(
  source: ReconcileInternalSource,
  tenantId: string,
): { text: string; params: unknown[] } {
  const table = assertTableName(source.table);
  const parts = table.split('.').map(quoteIdentifier).join('.');
  const columns = source.columns.map((column) => quoteIdentifier(assertIdentifier(column, '内部数据列名')));
  if (columns.length === 0) throw new Error('internal_source.columns 不能为空');
  const params: unknown[] = [];
  const conditions: string[] = [];
  const tenantColumn =
    source.tenant_column === undefined ? 'tenant_id' : source.tenant_column;
  if (tenantColumn !== null) {
    assertIdentifier(tenantColumn, 'internal_source.tenant_column');
    params.push(tenantId);
    conditions.push(`${quoteIdentifier(tenantColumn)} = $${params.length}`);
  }
  for (const [key, value] of Object.entries(source.filters ?? {})) {
    assertIdentifier(key, 'internal_source.filters');
    if (value === null) {
      conditions.push(`${quoteIdentifier(key)} IS NULL`);
      continue;
    }
    params.push(value);
    conditions.push(`${quoteIdentifier(key)} = $${params.length}`);
  }
  const limit = clampLimit(source.limit, 'internal_source.limit');
  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  return {
    text: `SELECT ${columns.join(', ')} FROM ${parts}${where} LIMIT ${limit}`,
    params,
  };
}

/** 任务字段的最小形态校验（不触库），供创建/更新与单测共用 */
export function validateTaskInputFields(input: ReconcileTaskInput): {
  internal_source: ReconcileInternalSource;
  external_source: ReconcileExternalSource;
  key_spec: ReconcileKeySpec;
  field_mappings: ReconcileFieldMapping[];
} {
  return {
    internal_source: validateInternalSource(input.internal_source),
    external_source: validateExternalSource(input.external_source),
    key_spec: validateKeySpec(input.key_spec),
    field_mappings: validateFieldMappings(input.field_mappings),
  };
}

export function isReconcileDiffKind(value: unknown): value is ReconcileDiffKind {
  return typeof value === 'string' && (RECONCILE_DIFF_KINDS as readonly string[]).includes(value);
}
