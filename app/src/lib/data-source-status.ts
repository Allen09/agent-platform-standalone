/**
 * 数据源健康状态（`mechanism_data_sources.status`，text 列、无 CHECK 约束）。
 *
 * 约定：
 * - healthy：最近一次真实拉取成功；
 * - unhealthy：最近一次真实拉取失败（唯一的“故障”状态，参与故障统计/筛选）；
 * - not_applicable：provider 本身不发起网络请求（manual / workflow），不做连通性判定；
 * - unknown：尚未测试或历史数据。
 *
 * 该模块为纯函数/常量，前后端均可引用（不依赖数据库）。
 */
export type DataSourceHealthStatus = 'unknown' | 'healthy' | 'unhealthy' | 'not_applicable';

export const DATA_SOURCE_HEALTH_STATUSES: readonly DataSourceHealthStatus[] = [
  'unknown',
  'healthy',
  'unhealthy',
  'not_applicable',
];

export const DATA_SOURCE_STATUS_META: Record<
  DataSourceHealthStatus,
  { label: string; tone: 'success' | 'danger' | 'neutral' | 'muted' }
> = {
  healthy: { label: '正常', tone: 'success' },
  unhealthy: { label: '异常', tone: 'danger' },
  not_applicable: { label: '不适用', tone: 'neutral' },
  unknown: { label: '未知', tone: 'muted' },
};

export function normalizeDataSourceHealthStatus(value: unknown): DataSourceHealthStatus {
  const v = String(value ?? '');
  return (DATA_SOURCE_HEALTH_STATUSES as readonly string[]).includes(v)
    ? (v as DataSourceHealthStatus)
    : 'unknown';
}

/** 只有 unhealthy 视为故障；not_applicable 不参与故障统计/筛选 */
export function isDataSourceUnhealthy(value: unknown): boolean {
  return normalizeDataSourceHealthStatus(value) === 'unhealthy';
}
