import type { Pool, PoolClient, QueryResult } from 'pg';
import { KernelError } from '../errors';

export interface QueryPlanRow {
  'QUERY PLAN'?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function errorCode(err: unknown): string | null {
  const obj = asRecord(err);
  return typeof obj?.code === 'string' ? obj.code : null;
}

export async function withReadOnlyClient<T>(
  pool: Pool,
  timeoutMs: number,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  const safeTimeout = Math.max(100, Math.min(120_000, Math.floor(timeoutMs)));
  try {
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`);
    await client.query('SET LOCAL lock_timeout = 1000');
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 5000');
    await client.query("SET LOCAL search_path = pg_catalog");
    await client.query("SET LOCAL work_mem = '64MB'");
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (errorCode(err) === '57014') {
      throw new KernelError('DATASET_QUERY_TIMEOUT', '查询超时', { cause: err });
    }
    if (err instanceof KernelError) throw err;
    throw new KernelError('DATASET_QUERY_FAILED', '查询执行失败', { cause: err });
  } finally {
    client.release();
  }
}

export async function runExplain(input: {
  pool: Pool;
  sql: string;
  params: unknown[];
  timeoutMs: number;
}): Promise<unknown> {
  const result = await withReadOnlyClient<QueryResult<QueryPlanRow>>(
    input.pool,
    input.timeoutMs,
    (client) =>
      client.query<QueryPlanRow>({
        text: `EXPLAIN (COSTS, VERBOSE, FORMAT JSON) ${input.sql}`,
        values: input.params,
      }),
  );
  const raw = result.rows[0]?.['QUERY PLAN'];
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      throw new KernelError('DATASET_BUDGET_UNAVAILABLE', '无法解析查询计划');
    }
  }
  if (raw === undefined) {
    throw new KernelError('DATASET_BUDGET_UNAVAILABLE', '查询计划为空');
  }
  return raw;
}

export async function runSelect(input: {
  pool: Pool;
  sql: string;
  params: unknown[];
  timeoutMs: number;
}): Promise<QueryResult<Record<string, unknown>>> {
  return withReadOnlyClient(input.pool, input.timeoutMs, (client) =>
    client.query<Record<string, unknown>>({
      text: input.sql,
      values: input.params,
    }),
  );
}
