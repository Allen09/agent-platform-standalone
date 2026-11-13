import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { broadcastEvent } from '../notify';
import {
  getActiveGrayVersion,
  getGrayPolicy,
  recordGrayEvent,
  type GrayPolicy,
} from './versions';

/**
 * 灰度观测与自动暂停。
 *
 * 分工：
 *   - 分流在 `resolveScenarioVersion`（稳定哈希，写死在版本解析里）；
 *   - 观测/熔断在这里：按版本聚合实例结果、错误码与耗时，越过阈值自动暂停并写审计。
 *
 * 租户边界：
 *   - 对外指标查询只统计调用方租户（admin 也不能跨租户）；
 *   - 自动暂停是平台动作，聚合全平台数据但只写聚合值（不暴露任何租户明细）。
 */

export interface VersionErrorCode {
  code: string;
  count: number;
}

export interface VersionMetrics {
  version: string;
  total: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  running: number;
  /** 已结束的样本数（成功率 / 错误率的分母） */
  closed: number;
  success_rate: number;
  error_rate: number;
  avg_latency_ms: number | null;
  p95_latency_ms: number | null;
  error_codes: VersionErrorCode[];
}

export interface GrayObservation {
  scenario_key: string;
  version: string | null;
  status: string | null;
  percent: number;
  started_at: string | null;
  paused_at: string | null;
  pause_reason: string | null;
  policy: GrayPolicy;
  metrics: VersionMetrics[];
}

interface MetricRow {
  scenario_version: string;
  total: string | number;
  succeeded: string | number;
  failed: string | number;
  cancelled: string | number;
  running: string | number;
  avg_latency_ms: string | number | null;
  p95_latency_ms: string | number | null;
}

interface ErrorRow {
  scenario_version: string;
  code: string;
  count: string | number;
}

function num(value: string | number | null | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function round(value: number, digits = 4): number {
  const base = 10 ** digits;
  return Math.round(value * base) / base;
}

/**
 * 按版本聚合指标。
 *
 * `tenantId = null` 表示平台聚合（仅自动熔断使用），否则严格按租户过滤。
 * `since` 缺省取灰度开始时间，避免把灰度前的历史实例算进成功率。
 */
export async function collectVersionMetrics(input: {
  scenarioKey: string;
  tenantId: string | null;
  since?: Date | string | null;
  versions?: string[];
}): Promise<VersionMetrics[]> {
  const since = input.since ? new Date(input.since) : new Date(Date.now() - 7 * 24 * 3600 * 1000);
  const { rows } = await queryDb<MetricRow>(
    `SELECT scenario_version,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE outcome = 'succeeded')::int AS succeeded,
            COUNT(*) FILTER (WHERE outcome IN ('failed','compensation_failed'))::int AS failed,
            COUNT(*) FILTER (WHERE outcome IN ('cancelled','compensated'))::int AS cancelled,
            COUNT(*) FILTER (WHERE outcome IS NULL)::int AS running,
            AVG(CASE WHEN closed_at IS NOT NULL
                     THEN EXTRACT(EPOCH FROM (closed_at - created_at)) * 1000 END) AS avg_latency_ms,
            PERCENTILE_CONT(0.95) WITHIN GROUP (
              ORDER BY EXTRACT(EPOCH FROM (closed_at - created_at)) * 1000
            ) FILTER (WHERE closed_at IS NOT NULL) AS p95_latency_ms
     FROM kernel_instances
     WHERE scenario_key = $1
       AND ($2::text IS NULL OR tenant_id = $2)
       AND created_at >= $3
     GROUP BY scenario_version
     ORDER BY scenario_version ASC`,
    [input.scenarioKey, input.tenantId, since.toISOString()],
  );

  const { rows: errors } = await queryDb<ErrorRow>(
    `SELECT i.scenario_version,
            COALESCE(e.payload->>'error', 'unknown') AS code,
            COUNT(*)::int AS count
     FROM kernel_run_events e
     JOIN kernel_instances i ON i.id = e.instance_id AND i.tenant_id = e.tenant_id
     WHERE e.scenario_key = $1
       AND e.type = 'span_failed'
       AND e.created_at >= $3
       AND ($2::text IS NULL OR e.tenant_id = $2)
     GROUP BY 1, 2
     ORDER BY count DESC`,
    [input.scenarioKey, input.tenantId, since.toISOString()],
  );

  const wanted = input.versions ? new Set(input.versions) : null;
  return rows
    .filter((row) => !wanted || wanted.has(row.scenario_version))
    .map((row) => {
      const total = num(row.total);
      const running = num(row.running);
      const closed = Math.max(0, total - running);
      const succeeded = num(row.succeeded);
      const failed = num(row.failed);
      return {
        version: row.scenario_version,
        total,
        succeeded,
        failed,
        cancelled: num(row.cancelled),
        running,
        closed,
        success_rate: closed > 0 ? round(succeeded / closed) : 0,
        error_rate: closed > 0 ? round(failed / closed) : 0,
        avg_latency_ms: row.avg_latency_ms === null ? null : Math.round(num(row.avg_latency_ms)),
        p95_latency_ms: row.p95_latency_ms === null ? null : Math.round(num(row.p95_latency_ms)),
        error_codes: errors
          .filter((e) => e.scenario_version === row.scenario_version)
          .map((e) => ({ code: e.code, count: num(e.count) })),
      };
    });
}

/** 灰度观测视图（租户作用域，用于 GET 接口） */
export async function observeGray(input: {
  scenarioKey: string;
  tenantId: string;
}): Promise<GrayObservation> {
  const gray = await getActiveGrayVersion(input.scenarioKey);
  const policy = await getGrayPolicy(input.scenarioKey);
  const versions = gray ? [gray.version] : [];
  const metrics = await collectVersionMetrics({
    scenarioKey: input.scenarioKey,
    tenantId: input.tenantId,
    since: gray?.gray_started_at ?? null,
    versions,
  });
  return {
    scenario_key: input.scenarioKey,
    version: gray?.version ?? null,
    status: gray?.gray_status ?? null,
    percent: gray ? Number(gray.gray_percent) : 0,
    started_at: gray?.gray_started_at ? new Date(gray.gray_started_at).toISOString() : null,
    paused_at: gray?.gray_paused_at ? new Date(gray.gray_paused_at).toISOString() : null,
    pause_reason: gray?.gray_pause_reason ?? null,
    policy,
    metrics,
  };
}

export interface GrayEvaluation {
  evaluated: boolean;
  action: 'none' | 'insufficient_samples' | 'auto_paused' | 'skipped';
  reason: string | null;
  version: string | null;
  percent: number;
  metrics: VersionMetrics | null;
  policy: GrayPolicy | null;
}

/**
 * 灰度健康评估（每次实例关闭后触发）。
 *
 * 判定：
 *   1) 没有 running 的灰度版本 → 跳过；
 *   2) auto_pause=false → 只观测不动手；
 *   3) 已结束样本 < min_samples → 样本不足，不误停；
 *   4) error_rate > 阈值 或 p95 > 阈值 → CAS 置 paused + 灰度事件 + 审计。
 *
 * CAS（WHERE gray_status='running'）保证并发关闭多个实例时只会暂停一次、只写一条审计。
 */
export async function evaluateGrayHealth(scenarioKey: string): Promise<GrayEvaluation> {
  const gray = await getActiveGrayVersion(scenarioKey);
  if (!gray || gray.gray_status !== 'running') {
    return {
      evaluated: false,
      action: 'skipped',
      reason: 'no_running_gray',
      version: gray?.version ?? null,
      percent: gray ? Number(gray.gray_percent) : 0,
      metrics: null,
      policy: null,
    };
  }

  const policy = await getGrayPolicy(scenarioKey);
  const since = gray.gray_started_at ?? new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const metrics = (
    await collectVersionMetrics({
      scenarioKey,
      tenantId: null,
      since,
      versions: [gray.version],
    })
  )[0] ?? null;

  if (!policy.auto_pause) {
    return {
      evaluated: true,
      action: 'none',
      reason: 'auto_pause_disabled',
      version: gray.version,
      percent: Number(gray.gray_percent),
      metrics,
      policy,
    };
  }
  if (!metrics || metrics.closed < policy.min_samples) {
    return {
      evaluated: true,
      action: 'insufficient_samples',
      reason: `closed=${metrics?.closed ?? 0} < min_samples=${policy.min_samples}`,
      version: gray.version,
      percent: Number(gray.gray_percent),
      metrics,
      policy,
    };
  }

  const breaches: string[] = [];
  if (metrics.error_rate > policy.max_error_rate) {
    breaches.push(`error_rate=${metrics.error_rate} > ${policy.max_error_rate}`);
  }
  if (metrics.p95_latency_ms !== null && metrics.p95_latency_ms > policy.max_p95_latency_ms) {
    breaches.push(`p95_latency_ms=${metrics.p95_latency_ms} > ${policy.max_p95_latency_ms}`);
  }
  if (breaches.length === 0) {
    return {
      evaluated: true,
      action: 'none',
      reason: null,
      version: gray.version,
      percent: Number(gray.gray_percent),
      metrics,
      policy,
    };
  }

  const reason = `阈值越界自动暂停：${breaches.join('; ')}`;
  const { rowCount } = await queryDb(
    `UPDATE kernel_scenario_versions
     SET gray_status = 'paused', gray_paused_at = NOW(), gray_pause_reason = $3, updated_at = NOW()
     WHERE scenario_key = $1 AND version = $2 AND gray_status = 'running'`,
    [scenarioKey, gray.version, reason],
  );
  if (rowCount === 0) {
    return {
      evaluated: true,
      action: 'skipped',
      reason: 'concurrent_state_change',
      version: gray.version,
      percent: Number(gray.gray_percent),
      metrics,
      policy,
    };
  }

  const auditPayload = {
    scenario_key: scenarioKey,
    version: gray.version,
    percent: Number(gray.gray_percent),
    reason,
    breaches,
    metrics: {
      closed: metrics.closed,
      succeeded: metrics.succeeded,
      failed: metrics.failed,
      success_rate: metrics.success_rate,
      error_rate: metrics.error_rate,
      p95_latency_ms: metrics.p95_latency_ms,
      error_codes: metrics.error_codes.slice(0, 10),
    },
    policy: {
      min_samples: policy.min_samples,
      max_error_rate: policy.max_error_rate,
      max_p95_latency_ms: policy.max_p95_latency_ms,
    },
    scope: 'platform',
  };
  // 平台自动动作用 platform 租户记账，避免把平台事件算进某个业务租户
  await createAuditApi({ scenarioKey, tenantId: 'platform' }).append({
    category: 'manual_intervention',
    action: 'scenario.gray_auto_paused',
    actor: { id: 'system:gray-guard', role: 'admin' },
    resourceType: 'kernel_scenario_version',
    resourceId: `${scenarioKey}@${gray.version}`,
    result: 'failure',
    payload: auditPayload,
  });
  await recordGrayEvent({
    tenantId: 'platform',
    scenarioKey,
    version: gray.version,
    action: 'auto_pause',
    percent: Number(gray.gray_percent),
    actorId: 'system:gray-guard',
    reason,
    metrics: auditPayload.metrics,
  });
  // 触发点：灰度自动暂停 → 广播给主动配置了该事件的租户（只含聚合值，不含租户明细）
  try {
    await broadcastEvent({
      eventKey: 'scenario.gray_auto_paused',
      title: `灰度自动暂停：${scenarioKey}@${gray.version}`,
      body: reason,
      payload: {
        scenario_key: scenarioKey,
        version: gray.version,
        percent: Number(gray.gray_percent),
        metrics: auditPayload.metrics,
        policy: auditPayload.policy,
      },
      resourceType: 'kernel_scenario_version',
      resourceId: `${scenarioKey}@${gray.version}`,
    });
  } catch (err) {
    console.warn(
      '[kernel/gray] notify broadcast failed:',
      err instanceof Error ? err.message : String(err),
    );
  }

  return {
    evaluated: true,
    action: 'auto_paused',
    reason,
    version: gray.version,
    percent: Number(gray.gray_percent),
    metrics,
    policy,
  };
}
