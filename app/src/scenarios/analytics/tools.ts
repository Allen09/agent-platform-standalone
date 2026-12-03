import { queryDb } from '@/lib/db';
import type { ScenarioToolHandler } from '@/kernel/contracts';
import type { DatasetColumnDefinition, DatasetRowPolicy } from '@/kernel/datasets/types';
import { isKernelError } from '@/kernel/errors';
import { publishDataset } from '@/kernel/datasets/registry';

/** 工具名与 manifest.tools 一一对应 */
export const ANALYTICS_TOOL = {
  salesQuery: 'analytics.sales_query',
  scanProbe: 'analytics.scan_probe',
} as const;

export const ANALYTICS_DATASET = {
  sales: 'analytics.sales',
  scanProbe: 'analytics.scan_probe',
} as const;

/** 平台默认租户：数据集目录按租户发布，运行期由内核按 ctx.tenantId 校验 */
const DEFAULT_TENANT = 't-default';

const SALES_SQL = `SELECT region, SUM(amount_cents) AS total_cents, COUNT(*) AS order_count
FROM public.scn_analytics_insight_orders
WHERE order_status = 'paid'
GROUP BY region
ORDER BY region`;

const PROBE_SQL = 'SELECT payload FROM public.scn_analytics_insight_probe';

interface SalesRow {
  region: string;
  total_cents: string | number;
  order_count: string | number;
}

function column(
  name: string,
  dataType: string,
  usage: DatasetColumnDefinition['usage'],
  hidden = false,
): DatasetColumnDefinition {
  return {
    name,
    dataType,
    sensitivity: 'internal',
    maskType: null,
    maskFieldKey: null,
    usage,
    hidden,
    allowedRoles: [],
    deniedRoles: [],
  };
}

const TENANT_POLICY: DatasetRowPolicy = {
  columnName: 'tenant_id',
  source: 'tenant',
  operator: '=',
  required: true,
};

/**
 * 幂等发布两个数据集：
 *   - analytics.sales：经营事实，租户行策略强制注入 WHERE；
 *   - analytics.scan_probe：宽表，扫描预算上限 64 字节，用来说明预算闸门真的生效。
 *
 * 已存在（同租户同 key）时不再发新版，保证 manifest 绑定的 version=1 稳定。
 */
export async function ensureAnalyticsDefinitions(): Promise<void> {
  await seedAnalyticsFacts();
  await ensureDataset({
    key: ANALYTICS_DATASET.sales,
    name: '经营销售事实（场景验证）',
    relationName: 'scn_analytics_insight_orders',
    maxRows: 200,
    maxScanBytes: 2_000_000,
    columns: [
      column('tenant_id', 'text', 'free', true),
      column('region', 'text', 'free'),
      column('amount_cents', 'bigint', 'free'),
      column('order_status', 'text', 'free'),
      column('ordered_at', 'timestamptz', 'free'),
    ],
  });
  await ensureDataset({
    key: ANALYTICS_DATASET.scanProbe,
    name: '扫描预算探针（场景验证）',
    relationName: 'scn_analytics_insight_probe',
    maxRows: 50,
    maxScanBytes: 64,
    columns: [column('tenant_id', 'text', 'free', true), column('payload', 'text', 'free')],
  });
}

async function ensureDataset(input: {
  key: string;
  name: string;
  relationName: string;
  maxRows: number;
  maxScanBytes: number;
  columns: DatasetColumnDefinition[];
}): Promise<void> {
  const { rows } = await queryDb<{ version: number | string | null }>(
    `SELECT MAX(version) AS version FROM kernel_datasets
     WHERE tenant_id = $1 AND dataset_key = $2`,
    [DEFAULT_TENANT, input.key],
  );
  if (rows[0]?.version !== null && rows[0]?.version !== undefined) return;

  await publishDataset({
    tenantId: DEFAULT_TENANT,
    actorId: 'system:analytics-insight',
    key: input.key,
    name: input.name,
    description: '由场景包 analytics.insight 自动维护，请勿手工改列策略',
    connectionRef: 'env:DATABASE_URL',
    schemaName: 'public',
    relationName: input.relationName,
    relationKind: 'table',
    rowScope: 'tenant',
    tenantColumn: 'tenant_id',
    maxRows: input.maxRows,
    maxScanBytes: input.maxScanBytes,
    queryTimeoutMs: 5000,
    columns: input.columns,
    rowPolicies: [TENANT_POLICY],
  });
}

/**
 * 种子数据包含两个租户：t-default 与 t-other。
 * 查询只应看到 t-default，t-other 的 999999 分是行过滤的反例。
 */
async function seedAnalyticsFacts(): Promise<void> {
  await queryDb(
    `INSERT INTO public.scn_analytics_insight_orders
       (id, tenant_id, region, amount_cents, order_status, ordered_at)
     SELECT * FROM UNNEST(
       $1::text[], $2::text[], $3::text[], $4::bigint[], $5::text[], $6::timestamptz[]
     )
     ON CONFLICT (id) DO NOTHING`,
    [
      ['an-q1', 'an-q2', 'an-q3', 'an-q4', 'an-q5', 'an-q6'],
      ['t-default', 't-default', 't-default', 't-default', 't-default', 't-other'],
      ['east', 'east', 'west', 'north', 'east', 'east'],
      [100000, 50000, 70000, 30000, 900000, 999999],
      ['paid', 'paid', 'paid', 'paid', 'refunded', 'paid'],
      [
        '2026-01-05T00:00:00Z',
        '2026-01-18T00:00:00Z',
        '2026-02-02T00:00:00Z',
        '2026-02-20T00:00:00Z',
        '2026-03-01T00:00:00Z',
        '2026-03-02T00:00:00Z',
      ],
    ],
  );

  await queryDb(
    `INSERT INTO public.scn_analytics_insight_probe (id, tenant_id, payload)
     SELECT 'an-probe-' || g, 't-default', repeat('probe-payload-', 32)
     FROM generate_series(1, 12) AS g
     ON CONFLICT (id) DO NOTHING`,
  );
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

export const analyticsTools: Record<string, ScenarioToolHandler> = {
  /** 走数据集治理查数：SQL 里不写租户条件，由内核注入；返回可直接作答的聚合结果 */
  [ANALYTICS_TOOL.salesQuery]: async ({ ctx, args }) => {
    try {
      const result = await ctx.datasets.query({
        datasetKey: ANALYTICS_DATASET.sales,
        sql: SALES_SQL,
        maxRows: 100,
        timeoutMs: 5000,
      });
      const rows = result.rows as unknown as SalesRow[];
      const normalized = rows.map((row) => ({
        region: String(row.region),
        total_cents: num(row.total_cents),
        order_count: num(row.order_count),
      }));
      const totalCents = normalized.reduce((sum, row) => sum + row.total_cents, 0);
      const summary = normalized
        .map((row) => `${row.region}=${row.total_cents}`)
        .join('，');
      return {
        ok: true,
        dataset: result.dataset,
        question: String(args.question ?? ''),
        rows: normalized,
        row_count: result.rowCount,
        scan_bytes: result.scan.estimatedBytes,
        budget_remaining_bytes: result.budget.remainingBytes,
        total_cents: totalCents,
        region_count: normalized.length,
        answer: `按租户隔离后共 ${normalized.length} 个区域，销售额合计 ${totalCents} 分（${summary}）`,
      };
    } catch (err) {
      return {
        ok: false,
        dataset: ANALYTICS_DATASET.sales,
        error_code: isKernelError(err) ? err.code : 'DATASET_QUERY_FAILED',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  },

  /**
   * 扫描预算探针：不把异常抛给形态 B（工具异常会让整个 loop failed），
   * 而是把「被预算拦截」作为可断言的结果返回。
   */
  [ANALYTICS_TOOL.scanProbe]: async ({ ctx, args }) => {
    try {
      const result = await ctx.datasets.query({
        datasetKey: ANALYTICS_DATASET.scanProbe,
        sql: PROBE_SQL,
        maxRows: 10,
        timeoutMs: 3000,
      });
      return {
        ok: true,
        dataset: result.dataset,
        budget_blocked: false,
        row_count: result.rowCount,
        scan_bytes: result.scan.estimatedBytes,
        note: String(args.note ?? ''),
      };
    } catch (err) {
      const code =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? String((err as { code: string }).code)
          : 'DATASET_QUERY_FAILED';
      return {
        ok: true,
        dataset: ANALYTICS_DATASET.scanProbe,
        budget_blocked: code === 'DATASET_BUDGET_EXCEEDED',
        error_code: code,
        message: err instanceof Error ? err.message : String(err),
        note: String(args.note ?? ''),
      };
    }
  },
};
