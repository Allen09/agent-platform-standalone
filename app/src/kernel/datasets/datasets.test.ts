import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import type { DatasetColumnDefinition, DatasetDefinition } from './types';
import { ensureParser } from './parser';
import { estimateScanBytesFromPlan } from './budget';
import { validateAndRewrite } from './validate';

function column(
  name: string,
  extra: Partial<DatasetColumnDefinition> = {},
): DatasetColumnDefinition {
  return {
    name,
    dataType: 'text',
    sensitivity: 'internal',
    maskType: null,
    maskFieldKey: null,
    usage: 'select',
    hidden: false,
    allowedRoles: ['admin', 'member', 'viewer'],
    deniedRoles: [],
    ...extra,
  };
}

const definition: DatasetDefinition = {
  id: 'kds_test',
  key: 'sales.orders',
  version: 1,
  connectionRef: 'env:DATASET_TEST_URL',
  schemaName: 'public',
  relationName: 'orders',
  relationKind: 'table',
  rowScope: 'tenant',
  tenantColumn: 'tenant_id',
  orgColumn: 'org_id',
  ownerColumn: 'owner_id',
  maxRows: 100,
  maxScanBytes: 10 * 1024 * 1024,
  queryTimeoutMs: 1000,
  columns: [
    column('tenant_id', { hidden: true }),
    column('id', { dataType: 'int4' }),
    column('amount', { dataType: 'numeric', sensitivity: 'confidential' }),
    column('phone', { maskType: 'phone', maskFieldKey: 'phone', sensitivity: 'pii' }),
  ],
  rowPolicies: [
    { columnName: 'tenant_id', source: 'tenant', operator: '=', required: true },
  ],
};

const scope = {
  tenantId: 't-1',
  actorId: 'u-1',
  actorRole: 'member' as const,
  orgUnits: ['org-1'],
};

before(async () => {
  await ensureParser();
});

describe('dataset SQL AST validation', () => {
  it('injects tenant predicate and caps limit', async () => {
    const result = await validateAndRewrite({
      sql: 'SELECT id, amount FROM public.orders',
      definition,
      scope,
    });
    assert.match(result.sql, /tenant_id/);
    assert.match(result.sql, /\$1/);
    assert.match(result.sql, /LIMIT 101/);
    assert.deepEqual(result.params, ['t-1']);
    assert.deepEqual(result.projection.map((item) => item.outputName), ['id', 'amount']);
  });

  it('expands select star without hidden scope columns', async () => {
    const result = await validateAndRewrite({
      sql: 'SELECT * FROM public.orders',
      definition,
      scope,
    });
    assert.match(result.sql, /\bid\b/);
    assert.match(result.sql, /\bphone\b/);
    assert.doesNotMatch(result.sql, /tenant_id AS/);
    assert.deepEqual(result.omittedColumns, ['tenant_id']);
  });

  it('rejects user supplied row scope columns', async () => {
    await assert.rejects(
      () =>
        validateAndRewrite({
          sql: "SELECT id FROM public.orders WHERE tenant_id = 'other'",
          definition,
          scope,
        }),
      /DATASET_ROW_SCOPE_OVERRIDE|行范围/,
    );
  });

  it('rejects masked columns used in filters', async () => {
    await assert.rejects(
      () =>
        validateAndRewrite({
          sql: "SELECT phone FROM public.orders WHERE phone = '13800000000'",
          definition,
          scope,
        }),
      /DATASET_COLUMN_USAGE_DENIED|只能直接投影|脱敏列/,
    );
  });

  it('rejects DML and multiple statements', async () => {
    await assert.rejects(
      () =>
        validateAndRewrite({
          sql: 'UPDATE public.orders SET amount = 0',
          definition,
          scope,
        }),
      /DATASET_SQL_FORBIDDEN|只允许 SELECT/,
    );
    await assert.rejects(
      () =>
        validateAndRewrite({
          sql: 'SELECT id FROM public.orders; SELECT id FROM public.orders',
          definition,
          scope,
        }),
      /DATASET_SQL_FORBIDDEN|单条/,
    );
  });

  it('rejects foreign relations and unknown columns', async () => {
    await assert.rejects(
      () =>
        validateAndRewrite({
          sql: 'SELECT tablename FROM pg_catalog.pg_tables',
          definition,
          scope,
        }),
      /DATASET_RELATION_DENIED|绑定/,
    );
    await assert.rejects(
      () =>
        validateAndRewrite({
          sql: 'SELECT nope FROM public.orders',
          definition,
          scope,
        }),
      /DATASET_COLUMN_UNKNOWN|未知列/,
    );
  });

  it('rejects subqueries and CTEs to avoid derived-column lineage bypass', async () => {
    await assert.rejects(
      () =>
        validateAndRewrite({
          sql: 'SELECT id FROM (SELECT phone AS id FROM public.orders) x',
          definition,
          scope,
        }),
      /DATASET_SQL_FORBIDDEN|禁止/,
    );
    await assert.rejects(
      () =>
        validateAndRewrite({
          sql: 'WITH x AS (SELECT phone AS id FROM public.orders) SELECT id FROM x',
          definition,
          scope,
        }),
      /DATASET_SQL_FORBIDDEN|禁止/,
    );
  });

  it('allows count(*) and injects row filter', async () => {
    const result = await validateAndRewrite({
      sql: 'SELECT count(*) FROM public.orders',
      definition,
      scope,
    });
    assert.match(result.sql, /count/);
    assert.match(result.sql, /tenant_id/);
  });

  it('injects org ANY predicate when row policy is org scoped', async () => {
    const orgDefinition: DatasetDefinition = {
      ...definition,
      rowScope: 'org',
      rowPolicies: [
        { columnName: 'org_id', source: 'org_subtree', operator: 'IN', required: true },
      ],
    };
    const result = await validateAndRewrite({
      sql: 'SELECT id FROM public.orders',
      definition: orgDefinition,
      scope: { ...scope, orgUnits: ['org-1', 'org-2'] },
    });
    assert.match(result.sql, /ANY \(\$1\)/);
    assert.deepEqual(result.params, [['org-1', 'org-2']]);
  });
});

describe('scan budget estimation', () => {
  it('uses plan rows and avg width with a safety factor', () => {
    const bytes = estimateScanBytesFromPlan({
      plan: [
        {
          Plan: {
            'Node Type': 'Seq Scan',
            'Relation Name': 'orders',
            'Plan Rows': 1000,
            Plans: [],
          },
        },
      ],
      avgWidths: { orders: 10 },
    });
    assert.equal(bytes, Math.ceil(1000 * 10 * 1.3));
  });
});
