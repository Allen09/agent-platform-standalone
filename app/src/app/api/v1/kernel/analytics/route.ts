import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import {
  instanceVisibilityClause,
  instanceVisibilityParams,
  tenantOf,
  textParam,
} from '@/lib/kernel-console';

export const runtime = 'nodejs';

function parseTime(value: string | null, fallback: Date): Date {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

/**
 * GET /api/v1/kernel/analytics
 *
 * 按场景 + 时间窗口聚合：吞吐、成功率、死信积压、审批时长、配额/计量消耗。
 *
 * 租户硬隔离：所有子查询都带 tenant_id = $1（admin 也不能跨租户）。
 * 非 admin 额外受实例可见范围限制（发起人 / 同组织），避免聚合接口泄露他人数据。
 *
 * query:
 *   scenario_key, from, to（ISO 时间，默认最近 24 小时）
 *   dead_letter_threshold（默认 1）
 *   format=metric → 只返回死信积压这一个可告警指标（给监控/告警系统抓取）
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const now = new Date();
  const from = parseTime(url.searchParams.get('from'), new Date(now.getTime() - 24 * 3600 * 1000));
  const to = parseTime(url.searchParams.get('to'), now);
  const scenarioKey = textParam(url, 'scenario_key');
  const thresholdRaw = Number(url.searchParams.get('dead_letter_threshold') ?? 1);
  const threshold = Number.isFinite(thresholdRaw) && thresholdRaw >= 0 ? thresholdRaw : 1;
  const format = (url.searchParams.get('format') ?? '').trim();

  const tenantId = tenantOf(actor);
  const visibility = instanceVisibilityClause(1, 'i');
  const baseParams: unknown[] = [...instanceVisibilityParams(actor), from.toISOString(), to.toISOString(), scenarioKey];
  // 死信积压不按时间窗口截断（积压就是「现在还没清掉」的量），单独给参数集
  const deadParams: unknown[] = [...instanceVisibilityParams(actor), scenarioKey];

  const instanceWhere = `WHERE i.tenant_id = $1
      AND i.created_at >= $5 AND i.created_at < $6
      AND ( $7::text IS NULL OR i.scenario_key = $7 )
      AND ${visibility}`;

  const [instances, approvals, deadEvents, deadJobs, quota, meter, rollbacks, recoveries, stuckCheckpoints, changeLatency] =
    await Promise.all([
    queryDb<{ total: string; succeeded: string; failed: string; closed: string }>(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE i.outcome = 'succeeded') AS succeeded,
              COUNT(*) FILTER (WHERE i.outcome = 'failed') AS failed,
              COUNT(*) FILTER (WHERE i.closed_at IS NOT NULL) AS closed
       FROM kernel_instances_all i ${instanceWhere}`,
      baseParams,
    ),
    queryDb<{ decided: string; avg_seconds: string | null }>(
      `SELECT COUNT(*) AS decided,
              AVG(EXTRACT(EPOCH FROM (a.decided_at - a.created_at))) AS avg_seconds
       FROM kernel_approvals a
       JOIN kernel_instances_all i ON i.id = a.instance_id AND i.tenant_id = a.tenant_id
       WHERE a.tenant_id = $1
         AND a.decided_at >= $5 AND a.decided_at < $6
         AND ( $7::text IS NULL OR a.scenario_key = $7 )
         AND ${visibility}`,
      baseParams,
    ),
    queryDb<{ backlog: string }>(
      `SELECT COUNT(*) AS backlog
       FROM kernel_events e
       LEFT JOIN kernel_instances_all i
         ON i.id = COALESCE(e.instance_id, e.consumed_by_instance_id) AND i.tenant_id = e.tenant_id
       WHERE e.tenant_id = $1
         AND e.status = 'dead'
         AND ( $5::text IS NULL OR e.scenario_key = $5 )
         AND ( $2 = 'admin' OR ( i.id IS NOT NULL AND ( i.initiator_user_id = $3 OR ( i.org_unit_id IS NOT NULL AND i.org_unit_id = $4 ) ) ) )`,
      deadParams,
    ),
    queryDb<{ backlog: string }>(
      `SELECT COUNT(*) AS backlog
       FROM kernel_jobs j
       LEFT JOIN kernel_instances_all i ON i.id = j.instance_id AND i.tenant_id = j.tenant_id
       WHERE j.tenant_id = $1
         AND j.status = 'dead'
         AND ( $5::text IS NULL OR j.payload->>'scenario_key' = $5 )
         AND ( $2 = 'admin' OR ( i.id IS NOT NULL AND ( i.initiator_user_id = $3 OR ( i.org_unit_id IS NOT NULL AND i.org_unit_id = $4 ) ) ) )`,
      deadParams,
    ),
    queryDb<{ metric: string; consumed: string; reserved: string }>(
      `SELECT metric, SUM(consumed) AS consumed, SUM(reserved) AS reserved
       FROM kernel_quota_usage
       WHERE tenant_id = $1 AND updated_at >= $2 AND updated_at < $3
         AND ( $5 = 'admin' OR scope_key = $6 OR scope_key = $4 )
       GROUP BY metric ORDER BY metric ASC`,
      [tenantId, from.toISOString(), to.toISOString(), actor.team_id, actor.role, actor.id],
    ),
    queryDb<{ metric: string; consumed: string; reserved: string }>(
      `SELECT l.metric, SUM(l.consumed) AS consumed, SUM(l.reserved) AS reserved
       FROM kernel_usage_ledger l
       LEFT JOIN kernel_instances_all i ON i.id = l.instance_id AND i.tenant_id = l.tenant_id
       WHERE l.tenant_id = $1 AND l.updated_at >= $5 AND l.updated_at < $6
         AND ( $7::text IS NULL OR l.scenario_key = $7 )
         AND ( $2 = 'admin' OR ( i.id IS NOT NULL AND ( i.initiator_user_id = $3 OR ( i.org_unit_id IS NOT NULL AND i.org_unit_id = $4 ) ) ) )
       GROUP BY l.metric ORDER BY l.metric ASC`,
      baseParams,
    ),
    // 回退率：窗口内「安全回退次数 / 失败实例数」，口径与 success_rate 同一窗口与可见范围
    queryDb<{ total: string; succeeded: string; failed: string }>(
      `SELECT COUNT(*) AS total,
              COUNT(*) FILTER (WHERE r.status = 'succeeded') AS succeeded,
              COUNT(*) FILTER (WHERE r.status = 'failed') AS failed
       FROM kernel_safe_reverts r
       WHERE r.tenant_id = $1
         AND r.created_at >= $5 AND r.created_at < $6
         AND ( $7::text IS NULL OR r.scenario_key = $7 )
         AND ( $2 = 'admin' OR EXISTS (
               SELECT 1 FROM kernel_instances_all i
                WHERE i.id = r.instance_id
                  AND ( i.initiator_user_id = $3 OR ( i.org_unit_id IS NOT NULL AND i.org_unit_id = $4 ) )
             ) )`,
      baseParams,
    ),
    // 长任务恢复率：窗口内已恢复断点数 / (已恢复 + 仍未收敛的断点数)
    queryDb<{ resumed: string }>(
      `SELECT COUNT(*) AS resumed
       FROM kernel_audit_events a
       WHERE a.tenant_id = $1
         AND a.action = 'checkpoint.resumed'
         AND a.created_at >= $5 AND a.created_at < $6
         AND ( $7::text IS NULL OR a.scenario_key = $7 )
         AND ( $2 = 'admin' OR a.actor_id = $3 OR EXISTS (
               SELECT 1 FROM kernel_instances_all i
                WHERE i.id = a.instance_id
                  AND ( i.initiator_user_id = $3 OR ( i.org_unit_id IS NOT NULL AND i.org_unit_id = $4 ) )
             ) )`,
      baseParams,
    ),
    queryDb<{ stuck: string }>(
      `SELECT COUNT(*) AS stuck
       FROM kernel_checkpoints c
       JOIN kernel_instances_all i ON i.id = c.instance_id AND i.tenant_id = c.tenant_id
       WHERE c.tenant_id = $1
         AND c.status = 'running'
         AND i.closed_at IS NULL
         AND ( $5::text IS NULL OR c.scenario_key = $5 )
         AND ( $2 = 'admin' OR i.initiator_user_id = $3 OR ( i.org_unit_id IS NOT NULL AND i.org_unit_id = $4 ) )`,
      deadParams,
    ),
    // 策略变更耗时：以 policy_change_log 的 requested_at → activated_at 为准（平台级，无租户维度）
    queryDb<{ changes: string; avg_ms: string | null; p95_ms: string | null; max_ms: string | null }>(
      `SELECT COUNT(*) AS changes,
              AVG(duration_ms) AS avg_ms,
              PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms,
              MAX(duration_ms) AS max_ms
       FROM policy_change_log
       WHERE created_at >= $1 AND created_at < $2`,
      [from.toISOString(), to.toISOString()],
    ),
  ]);

  const succeeded = Number(instances.rows[0]?.succeeded ?? 0);
  const failed = Number(instances.rows[0]?.failed ?? 0);
  const deadEventCount = Number(deadEvents.rows[0]?.backlog ?? 0);
  const deadJobCount = Number(deadJobs.rows[0]?.backlog ?? 0);
  const deadLetterBacklog = deadEventCount + deadJobCount;

  if (format === 'metric') {
    return apiSuccess({
      metric: 'dead_letter_backlog',
      value: deadLetterBacklog,
      threshold,
      breached: deadLetterBacklog >= threshold,
      scenario_key: scenarioKey,
      tenant_id: tenantId,
      measured_at: now.toISOString(),
    });
  }

  return apiSuccess({
    tenant_id: tenantId,
    scenario_key: scenarioKey,
    window: { from: from.toISOString(), to: to.toISOString() },
    throughput: {
      instances: Number(instances.rows[0]?.total ?? 0),
      closed: Number(instances.rows[0]?.closed ?? 0),
    },
    success_rate: {
      succeeded,
      failed,
      rate: succeeded + failed === 0 ? null : Number((succeeded / (succeeded + failed)).toFixed(4)),
    },
    dead_letter: {
      events: deadEventCount,
      jobs: deadJobCount,
      backlog: deadLetterBacklog,
      alert: {
        metric: 'dead_letter_backlog',
        threshold,
        breached: deadLetterBacklog >= threshold,
      },
    },
    approvals: {
      decided: Number(approvals.rows[0]?.decided ?? 0),
      avg_duration_seconds:
        approvals.rows[0]?.avg_seconds === null || approvals.rows[0]?.avg_seconds === undefined
          ? null
          : Number(Number(approvals.rows[0].avg_seconds).toFixed(2)),
    },
    // 回退率：分母与 success_rate.failed 完全一致，便于交叉核对
    rollback: {
      total: Number(rollbacks.rows[0]?.total ?? 0),
      succeeded: Number(rollbacks.rows[0]?.succeeded ?? 0),
      failed: Number(rollbacks.rows[0]?.failed ?? 0),
      denominator: 'failed_instances',
      rate: failed === 0 ? null : Number((Number(rollbacks.rows[0]?.total ?? 0) / failed).toFixed(4)),
    },
    // 长任务恢复率：resumed 为窗口内断点恢复次数；stuck 为当前仍未收敛的断点
    long_task_recovery: {
      resumed: Number(recoveries.rows[0]?.resumed ?? 0),
      stuck: Number(stuckCheckpoints.rows[0]?.stuck ?? 0),
      rate:
        Number(recoveries.rows[0]?.resumed ?? 0) + Number(stuckCheckpoints.rows[0]?.stuck ?? 0) === 0
          ? null
          : Number(
              (
                Number(recoveries.rows[0]?.resumed ?? 0) /
                (Number(recoveries.rows[0]?.resumed ?? 0) + Number(stuckCheckpoints.rows[0]?.stuck ?? 0))
              ).toFixed(4),
            ),
    },
    // 策略变更耗时：平台级（策略库无租户维度），不放租户过滤
    policy_change_latency: {
      changes: Number(changeLatency.rows[0]?.changes ?? 0),
      avg_ms:
        changeLatency.rows[0]?.avg_ms === null || changeLatency.rows[0]?.avg_ms === undefined
          ? null
          : Number(Number(changeLatency.rows[0].avg_ms).toFixed(2)),
      p95_ms:
        changeLatency.rows[0]?.p95_ms === null || changeLatency.rows[0]?.p95_ms === undefined
          ? null
          : Number(Number(changeLatency.rows[0].p95_ms).toFixed(2)),
      max_ms:
        changeLatency.rows[0]?.max_ms === null || changeLatency.rows[0]?.max_ms === undefined
          ? null
          : Number(changeLatency.rows[0].max_ms),
    },
    quota: quota.rows.map((row) => ({
      metric: row.metric,
      consumed: Number(row.consumed ?? 0),
      reserved: Number(row.reserved ?? 0),
    })),
    metering: meter.rows.map((row) => ({
      metric: row.metric,
      consumed: Number(row.consumed ?? 0),
      reserved: Number(row.reserved ?? 0),
    })),
  });
}
