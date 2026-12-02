import type { Pool } from 'pg';
import { KernelError } from '../errors';
import type { DatasetDefinition } from './types';
import { runExplain } from './execution';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  return null;
}

function collectPlanNodes(plan: unknown, out: Record<string, unknown>[]): void {
  const record = asRecord(plan);
  if (!record) {
    for (const item of asArray(plan)) collectPlanNodes(item, out);
    return;
  }
  const node = asRecord(record.Plan) ?? record;
  if (node) {
    out.push(node);
    for (const child of asArray(node.Plans)) collectPlanNodes(child, out);
  }
}

/**
 * 纯函数：按 EXPLAIN 计划的行数估算扫描字节。
 * 没有统计信息时用 64 字节/行兜底；结果乘 1.3 安全系数。
 */
export function estimateScanBytesFromPlan(input: {
  plan: unknown;
  avgWidths: Record<string, number>;
  fallbackWidth?: number;
}): number {
  const nodes: Record<string, unknown>[] = [];
  collectPlanNodes(input.plan, nodes);
  const fallback = input.fallbackWidth ?? 64;
  let bytes = 0;
  for (const node of nodes) {
    if (!node['Relation Name']) continue;
    const rows = numberValue(node['Plan Rows']) ?? 0;
    const relation = String(node['Relation Name']);
    const width = input.avgWidths[relation] ?? fallback;
    bytes += Math.max(0, rows) * Math.max(1, width);
  }
  return Math.ceil(bytes * 1.3);
}

export async function fetchAvgWidths(input: {
  pool: Pool;
  schemaName: string;
  relationName: string;
}): Promise<Record<string, number>> {
  try {
    const result = await input.pool.query<{ attname: string; avg_width: number | string }>(
      `SELECT attname, avg_width FROM pg_stats
       WHERE schemaname = $1 AND tablename = $2`,
      [input.schemaName, input.relationName],
    );
    const widths: Record<string, number> = {};
    for (const row of result.rows) {
      const width = Number(row.avg_width);
      if (Number.isFinite(width) && width > 0) widths[row.attname] = width;
    }
    return widths;
  } catch {
    return {};
  }
}

export async function estimateQueryBytes(input: {
  pool: Pool;
  definition: DatasetDefinition;
  sql: string;
  params: unknown[];
  timeoutMs: number;
}): Promise<number> {
  const plan = await runExplain({
    pool: input.pool,
    sql: input.sql,
    params: input.params,
    timeoutMs: Math.min(input.timeoutMs, 5000),
  });
  const widths = await fetchAvgWidths({
    pool: input.pool,
    schemaName: input.definition.schemaName,
    relationName: input.definition.relationName,
  });
  const estimate = estimateScanBytesFromPlan({ plan, avgWidths: widths });
  if (!Number.isFinite(estimate) || estimate < 0) {
    throw new KernelError('DATASET_BUDGET_UNAVAILABLE', '无法估算扫描预算');
  }
  return estimate;
}
