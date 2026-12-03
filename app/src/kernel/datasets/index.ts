import type {
  AuditApi,
  CapabilityName,
  DatasetApi,
  DatasetDescriptor,
  DatasetQueryInput,
  DatasetQueryResult,
  KernelActor,
  ManifestDatasetBinding,
  MeterApi,
  QuotaApi,
  Role,
} from '../contracts';
import { KernelError, isKernelError } from '../errors';
import { orgSubtreeIds } from '@/lib/org-units';
import { listMaskingRules, maskValue, type MaskType } from '../masking';
import { newId, sha256, stableStringify } from '../util';
import { appendQueryAudit, anchorQueryAudit } from './audit';
import { estimateQueryBytes } from './budget';
import { getDatasetPool } from './connection';
import { runSelect } from './execution';
import { loadDatasetDefinition } from './registry';
import type {
  DatasetColumnDefinition,
  DatasetDefinition,
  DatasetScopeContext,
  ProjectionColumn,
  ValidatedQuery,
} from './types';
import { validateAndRewrite } from './validate';

export interface DatasetApiInput {
  tenantId: string;
  scenarioKey: string;
  actor: KernelActor;
  capabilities: readonly CapabilityName[];
  bindings: ManifestDatasetBinding[];
  audit: AuditApi;
  quota: QuotaApi;
  meter: MeterApi;
  getInstanceId: () => string | null;
  getRunId: () => string | null;
  getOrgUnits: () => Promise<string[]>;
}

const MAX_RESULT_BYTES = 256 * 1024;

function roleAllowed(column: DatasetColumnDefinition, role: Role): boolean {
  if (column.deniedRoles.includes(role)) return false;
  return column.allowedRoles.length === 0 || column.allowedRoles.includes(role);
}

function bindingOf(input: DatasetApiInput, key: string): ManifestDatasetBinding {
  const binding = input.bindings.find((item) => item.key === key);
  if (!binding) {
    throw new KernelError('DATASET_NOT_BOUND', '场景未绑定该数据集');
  }
  return binding;
}

function effectiveDefinition(
  definition: DatasetDefinition,
  binding: ManifestDatasetBinding,
  query: DatasetQueryInput,
): DatasetDefinition {
  const maxRows = Math.min(
    definition.maxRows,
    binding.max_rows ?? Number.POSITIVE_INFINITY,
    query.maxRows ?? Number.POSITIVE_INFINITY,
  );
  const timeoutMs = Math.min(
    definition.queryTimeoutMs,
    query.timeoutMs ?? Number.POSITIVE_INFINITY,
  );
  return {
    ...definition,
    maxRows: Math.max(1, Math.floor(maxRows)),
    queryTimeoutMs: Math.max(100, Math.floor(timeoutMs)),
  };
}

function maskedTypeFor(
  column: DatasetColumnDefinition,
  rules: Map<string, { mask_type: MaskType; enabled: boolean }>,
): MaskType | null {
  // 数据集策略是最低保护，租户规则只能追加/覆盖算法，不能关掉。
  if (column.maskType) return column.maskType;
  const key = (column.maskFieldKey ?? column.name).toLowerCase();
  const rule = rules.get(key);
  return rule?.enabled ? rule.mask_type : null;
}

async function applyMasking(input: {
  tenantId: string;
  rows: Array<Record<string, unknown>>;
  projection: ProjectionColumn[];
}): Promise<{ rows: Array<Record<string, unknown>>; fields: string[] }> {
  const rulesList = await listMaskingRules(input.tenantId);
  const rules = new Map(
    rulesList.map((rule) => [
      rule.field_key.toLowerCase(),
      { mask_type: rule.mask_type, enabled: rule.enabled },
    ]),
  );
  const fields = new Set<string>();
  const rows = input.rows.map((row) => {
    const next = { ...row };
    for (const column of input.projection) {
      if (!column.sourceColumn) continue;
      const maskType = maskedTypeFor(column.sourceColumn, rules);
      if (!maskType) continue;
      const key = Object.keys(next).find(
        (candidate) => candidate.toLowerCase() === column.outputName.toLowerCase(),
      );
      if (!key) continue;
      next[key] = maskValue(maskType, next[key]);
      fields.add(column.outputName);
    }
    return next;
  });
  return { rows, fields: Array.from(fields) };
}

function capRows(input: {
  rows: Array<Record<string, unknown>>;
  maxRows: number;
}): { rows: Array<Record<string, unknown>>; truncated: boolean } {
  let truncated = false;
  let rows = input.rows;
  if (rows.length > input.maxRows) {
    rows = rows.slice(0, input.maxRows);
    truncated = true;
  }
  let bytes = Buffer.byteLength(JSON.stringify(rows), 'utf8');
  while (rows.length > 0 && bytes > MAX_RESULT_BYTES) {
    rows = rows.slice(0, -1);
    truncated = true;
    bytes = Buffer.byteLength(JSON.stringify(rows), 'utf8');
  }
  return { rows, truncated };
}

function errorCode(err: unknown): string {
  return isKernelError(err) ? err.code : 'DATASET_QUERY_FAILED';
}

function mapBudgetError(err: unknown): never {
  if (isKernelError(err) && err.code === 'QUOTA_EXCEEDED') {
    throw new KernelError('DATASET_BUDGET_EXCEEDED', '扫描预算不足', { cause: err });
  }
  if (isKernelError(err)) throw err;
  throw new KernelError('DATASET_BUDGET_UNAVAILABLE', '扫描预算不可用', { cause: err });
}

export function createDatasetApi(input: DatasetApiInput): DatasetApi {
  async function scope(definition: DatasetDefinition): Promise<DatasetScopeContext> {
    const needsOrg =
      definition.rowScope === 'org' ||
      definition.rowPolicies.some((policy) => policy.source === 'org_subtree');
    // 数据可见范围只由「执行人主组织」决定：上级看下级，平级/上级不可见。
    // 实例归属组织是数据属性，不能用来放大执行人的可见范围。
    const orgUnits = needsOrg
      ? input.actor.teamId
        ? await orgSubtreeIds(input.actor.teamId)
        : await input.getOrgUnits()
      : [];
    return {
      tenantId: input.tenantId,
      actorId: input.actor.id,
      actorRole: input.actor.role,
      orgUnits,
    };
  }

  async function describe(args: { datasetKey: string }): Promise<DatasetDescriptor> {
    const binding = bindingOf(input, args.datasetKey);
    const definition = await loadDatasetDefinition({
      tenantId: input.tenantId,
      datasetKey: args.datasetKey,
      version: binding.version,
    });
    return {
      key: definition.key,
      version: definition.version,
      relation: {
        schema: definition.schemaName,
        name: definition.relationName,
        kind: definition.relationKind,
      },
      columns: definition.columns
        .filter((column) => !column.hidden && roleAllowed(column, input.actor.role))
        .map((column) => ({
          name: column.name,
          type: column.dataType,
          sensitivity: column.sensitivity,
          masked: column.maskType !== null,
          usage: column.usage,
        })),
      limits: {
        maxRows: Math.min(definition.maxRows, binding.max_rows ?? definition.maxRows),
        maxScanBytes: Math.min(
          definition.maxScanBytes,
          binding.max_scan_bytes ?? definition.maxScanBytes,
        ),
        timeoutMs: definition.queryTimeoutMs,
      },
    };
  }

  async function query(args: DatasetQueryInput): Promise<DatasetQueryResult> {
    const queryId = newId('dq');
    const binding = bindingOf(input, args.datasetKey);
    const loaded = await loadDatasetDefinition({
      tenantId: input.tenantId,
      datasetKey: args.datasetKey,
      version: binding.version,
    });
    const definition = effectiveDefinition(loaded, binding, args);
    const scopeContext = await scope(definition);

    let validated: ValidatedQuery;
    try {
      validated = await validateAndRewrite({
        sql: args.sql,
        definition,
        scope: scopeContext,
      });
    } catch (err) {
      await denyAudit({
        queryId,
        definition,
        args,
        scope: scopeContext,
        error: err,
      });
      throw err;
    }

    const sqlDigest = sha256(validated.sql);
    const paramsDigest = sha256(stableStringify(validated.params));
    const pool = await getDatasetPool({
      tenantId: input.tenantId,
      connectionRef: definition.connectionRef,
    });

    let estimate = 0;
    try {
      estimate = await estimateQueryBytes({
        pool,
        definition,
        sql: validated.sql,
        params: validated.params,
        timeoutMs: definition.queryTimeoutMs,
      });
    } catch (err) {
      mapBudgetError(err);
    }

    let quota: Awaited<ReturnType<typeof safeQuotaCheck>> = null;
    try {
      quota = input.capabilities.includes('quota') ? await safeQuotaCheck(input.quota) : null;
    } catch (err) {
      await denyAudit({
        queryId,
        definition,
        args,
        scope: scopeContext,
        error: err,
        sqlDigest,
        paramsDigest,
        estimate,
      });
      throw err;
    }
    const remaining =
      quota === null || quota.limit === null ? null : quota.limit - quota.used;
    if (estimate > definition.maxScanBytes || (remaining !== null && estimate > remaining)) {
      const err = new KernelError('DATASET_BUDGET_EXCEEDED', '扫描预算不足', {
        details: { estimate, limit: definition.maxScanBytes, remaining },
      });
      await denyAudit({
        queryId,
        definition,
        args,
        scope: scopeContext,
        error: err,
        sqlDigest,
        paramsDigest,
        estimate,
      });
      throw err;
    }

    let quotaReservation: Awaited<ReturnType<QuotaApi['reserve']>> | null = null;
    let meterReservation: Awaited<ReturnType<MeterApi['reserve']>> | null = null;
    if (estimate > 0) {
      try {
        if (quota) {
          quotaReservation = await input.quota.reserve({
            metric: 'scan_bytes',
            amount: estimate,
          });
        }
        meterReservation = await input.meter.reserve('scan_bytes', estimate);
      } catch (err) {
        await releaseReservations(input, quotaReservation, meterReservation);
        mapBudgetError(err);
      }
    }

    let started;
    try {
      started = await appendQueryAudit({
        tenantId: input.tenantId,
        queryId,
        phase: 'started',
        scenarioKey: input.scenarioKey,
        instanceId: input.getInstanceId(),
        runId: input.getRunId(),
        datasetKey: definition.key,
        datasetVersion: definition.version,
        actorId: input.actor.id,
        actorRole: input.actor.role,
        orgScope: scopeContext.orgUnits,
        sqlText: validated.sql,
        sqlDigest,
        paramsDigest,
        planDigest: null,
        estScanBytes: estimate,
        actualScanBytes: null,
        scanActualSource: null,
        rowCount: null,
        truncated: false,
        decision: 'allowed',
        errorCode: null,
        maskedFields: [],
      });
    } catch (err) {
      await releaseReservations(input, quotaReservation, meterReservation);
      throw new KernelError('DATASET_AUDIT_UNAVAILABLE', '查询审计不可用', { cause: err });
    }

    let raw;
    try {
      raw = await runSelect({
        pool,
        sql: validated.sql,
        params: validated.params,
        timeoutMs: definition.queryTimeoutMs,
      });
    } catch (err) {
      await settleReservations(input, quotaReservation, meterReservation, estimate);
      const finished = await finishAudit({
        queryId,
        definition,
        scope: scopeContext,
        sql: validated.sql,
        sqlDigest,
        paramsDigest,
        estimate,
        actual: estimate,
        rowCount: null,
        truncated: false,
        maskedFields: [],
        decision: 'failed',
        error: err,
      });
      await anchorSafely(input, {
        queryId,
        definition,
        scope: scopeContext,
        firstSeq: started.seq,
        lastSeq: finished.seq,
        headHash: finished.hash,
        count: finished.seq - started.seq + 1,
        decision: 'failed',
      });
      throw err;
    }

    await settleReservations(input, quotaReservation, meterReservation, estimate);

    let masked: Awaited<ReturnType<typeof applyMasking>>;
    let capped: ReturnType<typeof capRows>;
    try {
      masked = await applyMasking({
        tenantId: input.tenantId,
        rows: raw.rows,
        projection: validated.projection,
      });
      capped = capRows({ rows: masked.rows, maxRows: definition.maxRows });
    } catch (err) {
      const finished = await finishAudit({
        queryId,
        definition,
        scope: scopeContext,
        sql: validated.sql,
        sqlDigest,
        paramsDigest,
        estimate,
        actual: estimate,
        rowCount: null,
        truncated: false,
        maskedFields: [],
        decision: 'failed',
        error: err,
      });
      await anchorSafely(input, {
        queryId,
        definition,
        scope: scopeContext,
        firstSeq: started.seq,
        lastSeq: finished.seq,
        headHash: finished.hash,
        count: finished.seq - started.seq + 1,
        decision: 'failed',
      });
      throw err;
    }
    const finished = await finishAudit({
      queryId,
      definition,
      scope: scopeContext,
      sql: validated.sql,
      sqlDigest,
      paramsDigest,
      estimate,
      actual: estimate,
      rowCount: capped.rows.length,
      truncated: capped.truncated,
      maskedFields: masked.fields,
      decision: 'allowed',
      error: null,
    });
    await anchorSafely(input, {
      queryId,
      definition,
      scope: scopeContext,
      firstSeq: started.seq,
      lastSeq: finished.seq,
      headHash: finished.hash,
      count: finished.seq - started.seq + 1,
      decision: 'allowed',
    });

    return {
      queryId,
      dataset: { key: definition.key, version: definition.version },
      columns: validated.projection.map((column) => ({
        name: column.outputName,
        type: column.type,
        masked: column.masked,
      })),
      rows: capped.rows,
      rowCount: capped.rows.length,
      truncated: capped.truncated,
      scan: {
        estimatedBytes: estimate,
        chargedBytes: estimate,
        source: 'estimate',
      },
      budget: {
        overBudget: false,
        remainingBytes: remaining === null ? null : Math.max(0, remaining - estimate),
      },
    };

    async function finishAudit(args2: {
      queryId: string;
      definition: DatasetDefinition;
      scope: DatasetScopeContext;
      sql: string;
      sqlDigest: string;
      paramsDigest: string;
      estimate: number;
      actual: number;
      rowCount: number | null;
      truncated: boolean;
      maskedFields: string[];
      decision: 'allowed' | 'failed';
      error: unknown;
    }) {
      try {
        return await appendQueryAudit({
          tenantId: input.tenantId,
          queryId: args2.queryId,
          phase: 'finished',
          scenarioKey: input.scenarioKey,
          instanceId: input.getInstanceId(),
          runId: input.getRunId(),
          datasetKey: args2.definition.key,
          datasetVersion: args2.definition.version,
          actorId: input.actor.id,
          actorRole: input.actor.role,
          orgScope: args2.scope.orgUnits,
          sqlText: args2.sql,
          sqlDigest: args2.sqlDigest,
          paramsDigest: args2.paramsDigest,
          planDigest: null,
          estScanBytes: args2.estimate,
          actualScanBytes: args2.actual,
          scanActualSource: 'estimate',
          rowCount: args2.rowCount,
          truncated: args2.truncated,
          decision: args2.decision,
          errorCode: args2.error ? errorCode(args2.error) : null,
          maskedFields: args2.maskedFields,
        });
      } catch (err) {
        throw new KernelError('DATASET_AUDIT_UNAVAILABLE', '查询审计不可用', {
          cause: err,
        });
      }
    }

    async function denyAudit(args2: {
      queryId: string;
      definition: DatasetDefinition;
      args: DatasetQueryInput;
      scope: DatasetScopeContext;
      error: unknown;
      sqlDigest?: string;
      paramsDigest?: string;
      estimate?: number;
    }): Promise<void> {
      try {
        const denied = await appendQueryAudit({
          tenantId: input.tenantId,
          queryId: args2.queryId,
          phase: 'denied',
          scenarioKey: input.scenarioKey,
          instanceId: input.getInstanceId(),
          runId: input.getRunId(),
          datasetKey: args2.definition.key,
          datasetVersion: args2.definition.version,
          actorId: input.actor.id,
          actorRole: input.actor.role,
          orgScope: args2.scope.orgUnits,
          sqlText: args2.args.sql,
          sqlDigest: args2.sqlDigest ?? sha256(args2.args.sql),
          paramsDigest: args2.paramsDigest ?? null,
          planDigest: null,
          estScanBytes: args2.estimate ?? null,
          actualScanBytes: null,
          scanActualSource: null,
          rowCount: null,
          truncated: false,
          decision: 'denied',
          errorCode: errorCode(args2.error),
          maskedFields: [],
        });
        await anchorQueryAudit({
          audit: input.audit,
          tenantId: input.tenantId,
          scenarioKey: input.scenarioKey,
          instanceId: input.getInstanceId(),
          runId: input.getRunId(),
          mode: 'query',
          firstSeq: denied.seq,
          lastSeq: denied.seq,
          headHash: denied.hash,
          count: 1,
          decision: 'denied',
          datasetKey: args2.definition.key,
          queryId: args2.queryId,
          actorId: input.actor.id,
          actorRole: input.actor.role,
        });
      } catch (err) {
        throw new KernelError('DATASET_AUDIT_UNAVAILABLE', '查询审计不可用', {
          cause: err,
        });
      }
    }
  }

  return { describe, query };
}

async function safeQuotaCheck(quota: QuotaApi): Promise<{
  limit: number | null;
  used: number;
} | null> {
  try {
    const result = await quota.check('scan_bytes');
    return { limit: result.limit, used: result.used };
  } catch (err) {
    if (isKernelError(err) && err.code === 'QUOTA_POLICY_NOT_FOUND') return null;
    throw err;
  }
}

async function releaseReservations(
  input: DatasetApiInput,
  quota: Awaited<ReturnType<QuotaApi['reserve']>> | null,
  meter: Awaited<ReturnType<MeterApi['reserve']>> | null,
): Promise<void> {
  await Promise.all([
    quota ? input.quota.release(quota).catch(() => undefined) : Promise.resolve(),
    meter ? input.meter.release(meter).catch(() => undefined) : Promise.resolve(),
  ]);
}

async function settleReservations(
  input: DatasetApiInput,
  quota: Awaited<ReturnType<QuotaApi['reserve']>> | null,
  meter: Awaited<ReturnType<MeterApi['reserve']>> | null,
  actual: number,
): Promise<void> {
  await Promise.all([
    quota ? input.quota.settle(quota, actual).catch(() => undefined) : Promise.resolve(),
    meter ? input.meter.settle(meter, actual).catch(() => undefined) : Promise.resolve(),
  ]);
}

async function anchorSafely(
  input: DatasetApiInput,
  args: {
    queryId: string;
    definition: DatasetDefinition;
    scope: DatasetScopeContext;
    firstSeq: number;
    lastSeq: number;
    headHash: string;
    count: number;
    decision: 'allowed' | 'denied' | 'failed';
  },
): Promise<void> {
  try {
    await anchorQueryAudit({
      audit: input.audit,
      tenantId: input.tenantId,
      scenarioKey: input.scenarioKey,
      instanceId: input.getInstanceId(),
      runId: input.getRunId(),
      mode: 'batch',
      firstSeq: args.firstSeq,
      lastSeq: args.lastSeq,
      headHash: args.headHash,
      count: args.count,
      decision: args.decision,
      datasetKey: args.definition.key,
      queryId: args.queryId,
      actorId: input.actor.id,
      actorRole: input.actor.role,
    });
  } catch (err) {
    throw new KernelError('DATASET_AUDIT_UNAVAILABLE', '查询审计不可用', {
      cause: err,
    });
  }
}
