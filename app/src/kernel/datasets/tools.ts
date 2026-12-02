import type { ManifestTool, ScenarioToolHandler } from '../contracts';
import type { DatasetApi } from '../contracts';

export const DATASET_QUERY_TOOL = 'kernel.dataset.query';
export const DATASET_DESCRIBE_TOOL = 'kernel.dataset.describe';

export const DATASET_BUILTIN_TOOLS: ManifestTool[] = [
  {
    name: DATASET_QUERY_TOOL,
    description: '在场景绑定的数据集上执行单条只读 PostgreSQL SELECT；行/列权限与脱敏由内核处理。',
    mode: 'read',
    side_effect: 'read',
    risk_level: 'medium',
    cost: 1,
    timeout_ms: 60_000,
    max_result_bytes: 262_144,
    input_schema: {
      type: 'object',
      required: ['dataset_key', 'sql'],
      additionalProperties: false,
      properties: {
        dataset_key: { type: 'string', description: 'manifest.datasets 中绑定的数据集 key' },
        sql: { type: 'string', maxLength: 32768, description: '单条 SELECT；不要写 tenant/org 条件' },
        max_rows: { type: 'integer', minimum: 1, maximum: 5000 },
        timeout_ms: { type: 'integer', minimum: 100, maximum: 120000 },
      },
    },
  },
  {
    name: DATASET_DESCRIBE_TOOL,
    description: '查看当前角色可见的数据集关系、列目录与限制。',
    mode: 'read',
    side_effect: 'read',
    risk_level: 'low',
    cost: 1,
    timeout_ms: 10_000,
    max_result_bytes: 64 * 1024,
    input_schema: {
      type: 'object',
      required: ['dataset_key'],
      additionalProperties: false,
      properties: {
        dataset_key: { type: 'string' },
      },
    },
  },
];

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === 'string' ? value : '';
}

function positiveIntArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

export function createDatasetToolHandlers(): Record<string, ScenarioToolHandler> {
  return {
    [DATASET_QUERY_TOOL]: async ({ ctx, args }) => {
      const datasets: DatasetApi = ctx.datasets;
      return datasets.query({
        datasetKey: stringArg(args, 'dataset_key'),
        sql: stringArg(args, 'sql'),
        maxRows: positiveIntArg(args, 'max_rows'),
        timeoutMs: positiveIntArg(args, 'timeout_ms'),
      });
    },
    [DATASET_DESCRIBE_TOOL]: async ({ ctx, args }) => {
      const datasets: DatasetApi = ctx.datasets;
      return datasets.describe({ datasetKey: stringArg(args, 'dataset_key') });
    },
  };
}
