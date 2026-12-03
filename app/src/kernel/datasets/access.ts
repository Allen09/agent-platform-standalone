/**
 * 数据集拒绝错误码 → HTTP 状态。
 *
 * 数据集目录按租户隔离：跨租户加载会得到 DATASET_NOT_FOUND，应与其它资源一致
 * 返回 404；同租户内的行/列/关系越权返回 403。其余错误仍按业务失败处理。
 */
const NOT_FOUND_CODES = new Set(['DATASET_NOT_FOUND', 'RESOURCE_NOT_FOUND']);

const FORBIDDEN_CODES = new Set([
  'AUTHZ_DENIED',
  'DATASET_NOT_BOUND',
  'DATASET_SCOPE_DENIED',
  'DATASET_SQL_FORBIDDEN',
  'DATASET_RELATION_DENIED',
  'DATASET_COLUMN_DENIED',
  'DATASET_COLUMN_USAGE_DENIED',
  'DATASET_FUNCTION_DENIED',
  'DATASET_ROW_SCOPE_OVERRIDE',
]);

export function datasetDenialStatus(code: string | null | undefined): 403 | 404 | null {
  if (!code) return null;
  if (NOT_FOUND_CODES.has(code)) return 404;
  if (FORBIDDEN_CODES.has(code)) return 403;
  return null;
}
