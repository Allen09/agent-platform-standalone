import { getDbPool, queryDb } from '@/lib/db';
import { getAlertThresholds, type AlertKey } from '../alerts/defaults';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { newId } from '../util';

/**
 * 并发闸门（与业务计量配额完全分开）。
 *
 * - 实例并发：按 tenant + scenario 限制同时运行的实例数；超限快速拒绝，不排队。
 * - 工具 QPS：按 tenant + scenario 限制每秒工具调用数；超限快速拒绝。
 * - 配额（QUOTA_EXCEEDED）仍然只由 kernel_quota_* 负责，两者不共用表、不互相抵扣。
 *
 * 默认上限来自环境变量（KERNEL_DEFAULT_MAX_CONCURRENT_INSTANCES / KERNEL_DEFAULT_MAX_TOOL_QPS），
 * 租户可通过 kernel_concurrency_limits 覆盖；scenario_key='*' 为租户默认，具体场景行优先。
 */

export interface ConcurrencyLimits {
  max_instances: number | null;
  max_tool_qps: number | null;
  source: 'tenant' | 'scenario' | 'default';
}

function envNumber(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : fallback;
}

export const DEFAULT_MAX_CONCURRENT_INSTANCES = envNumber(
  'KERNEL_DEFAULT_MAX_CONCURRENT_INSTANCES',
  200,
);
export const DEFAULT_MAX_TOOL_QPS = envNumber('KERNEL_DEFAULT_MAX_TOOL_QPS', 500);

export async function getConcurrencyLimits(
  tenantId: string,
  scenarioKey: string,
): Promise<ConcurrencyLimits> {
  const { rows } = await queryDb<{
    scenario_key: string;
    max_instances: number | null;
    max_tool_qps: number | null;
  }>(
    `SELECT scenario_key, max_instances, max_tool_qps
     FROM kernel_concurrency_limits
     WHERE tenant_id = $1 AND scenario_key IN ($2, '*')
     ORDER BY (scenario_key = $2) DESC
     LIMIT 1`,
    [tenantId, scenarioKey],
  );
  const row = rows[0];
  if (row) {
    return {
      max_instances: row.max_instances ?? DEFAULT_MAX_CONCURRENT_INSTANCES,
      max_tool_qps: row.max_tool_qps ?? DEFAULT_MAX_TOOL_QPS,
      source: row.scenario_key === '*' ? 'tenant' : 'scenario',
    };
  }
  return {
    max_instances: DEFAULT_MAX_CONCURRENT_INSTANCES,
    max_tool_qps: DEFAULT_MAX_TOOL_QPS,
    source: 'default',
  };
}

/**
 * 申请实例并发槽位。超限抛 CONCURRENCY_LIMIT_EXCEEDED（HTTP 429），
 * 不进入队列、不做等待重试（快速失败语义）。
 */
export async function acquireInstanceSlot(input: {
  tenantId: string;
  scenarioKey: string;
  instanceId: string;
  actor: { id: string; role: string };
}): Promise<{ active: number; limit: number }> {
  const limits = await getConcurrencyLimits(input.tenantId, input.scenarioKey);
  const limit = limits.max_instances;

  const client = await getDbPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `kernel_concurrency:${input.tenantId}:${input.scenarioKey}`,
    ]);
    // 回收已关闭实例的槽位（崩溃恢复 / 历史数据兜底）
    await client.query(
      `UPDATE kernel_concurrency_leases l
       SET released_at = NOW()
       WHERE l.tenant_id = $1 AND l.released_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM kernel_instances i WHERE i.id = l.instance_id AND i.closed_at IS NULL
         )`,
      [input.tenantId],
    );
    const active = await client.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM kernel_concurrency_leases
       WHERE tenant_id = $1 AND scenario_key = $2 AND released_at IS NULL`,
      [input.tenantId, input.scenarioKey],
    );
    const count = Number(active.rows[0]?.n ?? 0);
    if (limit !== null && count >= limit) {
      await client.query('ROLLBACK');
      try {
        await createAuditApi({ scenarioKey: input.scenarioKey, tenantId: input.tenantId }).append({
          category: 'denied',
          action: 'concurrency.limit_exceeded',
          actor: input.actor,
          resourceType: 'kernel_instance',
          resourceId: input.instanceId,
          instanceId: input.instanceId,
          result: 'denied',
          payload: {
            scenario_key: input.scenarioKey,
            active: count,
            limit,
            source: limits.source,
          },
        });
      } catch {
        // 审计失败不覆盖拒绝结论
      }
      throw new KernelError(
        'CONCURRENCY_LIMIT_EXCEEDED',
        `并发实例已达上限（${count}/${limit}），请稍后重试`,
        {
          details: {
            scenarioKey: input.scenarioKey,
            tenantId: input.tenantId,
            active: count,
            limit,
            source: limits.source,
          },
        },
      );
    }
    await client.query(
      `INSERT INTO kernel_concurrency_leases (id, tenant_id, scenario_key, instance_id)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (instance_id) DO NOTHING`,
      [newId('kcl'), input.tenantId, input.scenarioKey, input.instanceId],
    );
    await client.query('COMMIT');
    return { active: count + 1, limit: limit ?? -1 };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function releaseInstanceSlot(input: {
  tenantId: string;
  instanceId: string;
}): Promise<void> {
  await queryDb(
    `UPDATE kernel_concurrency_leases
     SET released_at = NOW()
     WHERE tenant_id = $1 AND instance_id = $2 AND released_at IS NULL`,
    [input.tenantId, input.instanceId],
  );
}

/**
 * 工具调用 QPS 闸门：1 秒固定窗口，先计数再判断；
 * 超限立刻拒绝（TOOL_QPS_EXCEEDED / 429），不排队、不延迟执行。
 */
export async function acquireToolQps(input: {
  tenantId: string;
  scenarioKey: string;
  tool?: string;
  actor: { id: string; role: string };
}): Promise<{ count: number; limit: number }> {
  // 无租户上下文（纯单测夹具）不做闸门；闸门不可用时失败开放，避免保护措施拖垮工具链路。
  if (!input.tenantId) return { count: 0, limit: -1 };
  try {
    const limits = await getConcurrencyLimits(input.tenantId, input.scenarioKey);
    const limit = limits.max_tool_qps;
    if (limit === null || limit <= 0) return { count: 0, limit: -1 };

    const { rows } = await queryDb<{ count: number }>(
      `INSERT INTO kernel_tool_qps_windows (tenant_id, scenario_key, window_start, count)
       VALUES ($1, $2, to_timestamp(floor(extract(epoch from now()))), 1)
       ON CONFLICT (tenant_id, scenario_key, window_start)
       DO UPDATE SET count = kernel_tool_qps_windows.count + 1
       RETURNING count`,
      [input.tenantId, input.scenarioKey],
    );
    const count = Number(rows[0]?.count ?? 1);
    if (count <= limit) return { count, limit };

    try {
      await createAuditApi({ scenarioKey: input.scenarioKey, tenantId: input.tenantId }).append({
        category: 'denied',
        action: 'tool.qps_exceeded',
        actor: input.actor,
        resourceType: 'kernel_tool',
        resourceId: input.tool ?? null,
        result: 'denied',
        payload: {
          scenario_key: input.scenarioKey,
          tool: input.tool ?? null,
          count,
          limit,
          window_seconds: 1,
        },
      });
    } catch {
      // 审计失败不覆盖拒绝结论
    }
    throw new KernelError('TOOL_QPS_EXCEEDED', `工具调用 QPS 超限（${count}/${limit}）`, {
      details: { scenarioKey: input.scenarioKey, tool: input.tool ?? null, count, limit, windowSeconds: 1 },
    });
  } catch (err) {
    if (err instanceof KernelError) throw err;
    console.warn(
      '[kernel/concurrency] QPS gate unavailable, fail-open:',
      err instanceof Error ? err.message : String(err),
    );
    return { count: 0, limit: -1 };
  }
}

export interface CapacitySnapshot {
  tenant_id: string;
  generated_at: string;
  queue: { depth: number; by_status: Record<string, number>; dead_letters: number };
  concurrency: {
    active: number;
    by_scenario: Array<{ scenario_key: string; active: number }>;
    limits: Array<{ scenario_key: string; max_instances: number | null; max_tool_qps: number | null }>;
    defaults: { max_instances: number; max_tool_qps: number };
  };
  throughput: {
    instances_5m: number;
    instances_1h: number;
    tool_invocations_5m: number;
    tool_invocations_1h: number;
    audit_events_5m: number;
  };
  rejections: {
    last_1h: number;
    rate: number;
    by_action: Array<{ action: string; count: number }>;
  };
  alerts: Array<{
    name: string;
    metric: string;
    current: number;
    threshold: number;
    window: string;
    breached: boolean;
  }>;
  alert_thresholds: {
    dead_letter_backlog: number;
    rejection_rate: number;
    queue_depth: number;
    probe_failures: number;
    approval_timeout: number;
    compensation_failures: number;
    reconcile_failures: number;
  };
}

export const ALERT_THRESHOLDS: Record<AlertKey, number> = {
  dead_letter_backlog: Number(process.env.KERNEL_ALERT_DEADLETTER_BACKLOG ?? 10),
  rejection_rate: Number(process.env.KERNEL_ALERT_REJECTION_RATE ?? 0.05),
  queue_depth: Number(process.env.KERNEL_ALERT_QUEUE_DEPTH ?? 1000),
  probe_failures: Number(process.env.KERNEL_ALERT_PROBE_FAILURES ?? 1),
  approval_timeout: 1,
  compensation_failures: 1,
  reconcile_failures: Number(process.env.KERNEL_ALERT_RECONCILE_FAILURES ?? 1),
};

/** 容量与告警聚合（严格本租户） */
export async function capacitySnapshot(
  tenantId: string,
  probe?: { failures: number },
): Promise<CapacitySnapshot> {
  const thresholds = await getAlertThresholds(tenantId).catch(() => null);
  const thresholdOf = (key: AlertKey): number => thresholds?.[key].threshold ?? ALERT_THRESHOLDS[key];
  const [statusRows, leaseRows, limitRows, instanceRows, toolRows, auditRows, rejectionRows] =
    await Promise.all([
      queryDb<{ status: string; count: string }>(
        `SELECT status, COUNT(*)::int AS count FROM kernel_jobs
         WHERE tenant_id = $1 GROUP BY status`,
        [tenantId],
      ),
      queryDb<{ scenario_key: string; active: string }>(
        `SELECT scenario_key, COUNT(*)::int AS active FROM kernel_concurrency_leases
         WHERE tenant_id = $1 AND released_at IS NULL
         GROUP BY scenario_key ORDER BY scenario_key`,
        [tenantId],
      ),
      queryDb<{ scenario_key: string; max_instances: number | null; max_tool_qps: number | null }>(
        `SELECT scenario_key, max_instances, max_tool_qps FROM kernel_concurrency_limits
         WHERE tenant_id = $1 ORDER BY scenario_key`,
        [tenantId],
      ),
      queryDb<{ n5: string; n60: string }>(
        `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '5 minutes')::int AS n5,
                COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS n60
         FROM kernel_instances WHERE tenant_id = $1`,
        [tenantId],
      ),
      queryDb<{ n5: string; n60: string }>(
        `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '5 minutes')::int AS n5,
                COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS n60
         FROM kernel_audit_events
         WHERE tenant_id = $1 AND action = 'tool.invoked'`,
        [tenantId],
      ),
      queryDb<{ n5: string }>(
        `SELECT COUNT(*)::int AS n5 FROM kernel_audit_events
         WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '5 minutes'`,
        [tenantId],
      ),
      queryDb<{ action: string; count: string }>(
        `SELECT action, COUNT(*)::int AS count FROM kernel_audit_events
         WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '1 hour'
           AND action IN ('concurrency.limit_exceeded','tool.qps_exceeded','tool.rate_limited','tool.circuit_open')
         GROUP BY action ORDER BY count DESC`,
        [tenantId],
      ),
    ]);

  const byStatus: Record<string, number> = {};
  let depth = 0;
  for (const row of statusRows.rows) {
    const count = Number(row.count);
    byStatus[row.status] = count;
    if (row.status === 'queued' || row.status === 'running') depth += count;
  }
  const deadLetters = byStatus.dead ?? 0;
  const activeLeases = leaseRows.rows.reduce((sum, row) => sum + Number(row.active), 0);
  const rejections = rejectionRows.rows.reduce((sum, row) => sum + Number(row.count), 0);
  const toolInvocations1h = Number(toolRows.rows[0]?.n60 ?? 0);
  const rejectionRate =
    rejections + toolInvocations1h > 0
      ? Math.round((rejections / (rejections + toolInvocations1h)) * 10000) / 10000
      : 0;
  const probeFailures = probe?.failures ?? 0;

  const alerts = [
    {
      name: 'dead_letter_backlog',
      metric: 'kernel_jobs.status=dead',
      current: deadLetters,
      threshold: thresholdOf('dead_letter_backlog'),
      window: 'current',
      breached: deadLetters >= thresholdOf('dead_letter_backlog'),
    },
    {
      name: 'rejection_rate',
      metric: 'rejections / (rejections + tool.invoked)',
      current: rejectionRate,
      threshold: thresholdOf('rejection_rate'),
      window: '1h',
      breached: rejectionRate >= thresholdOf('rejection_rate'),
    },
    {
      name: 'queue_depth',
      metric: 'kernel_jobs.status in (queued,running)',
      current: depth,
      threshold: thresholdOf('queue_depth'),
      window: 'current',
      breached: depth >= thresholdOf('queue_depth'),
    },
    {
      name: 'probe_failures',
      metric: 'readiness probe failures since start',
      current: probeFailures,
      threshold: thresholdOf('probe_failures'),
      window: 'process',
      breached: probeFailures >= thresholdOf('probe_failures'),
    },
  ];

  return {
    tenant_id: tenantId,
    generated_at: new Date().toISOString(),
    queue: { depth, by_status: byStatus, dead_letters: deadLetters },
    concurrency: {
      active: activeLeases,
      by_scenario: leaseRows.rows.map((row) => ({
        scenario_key: row.scenario_key,
        active: Number(row.active),
      })),
      limits: limitRows.rows,
      defaults: {
        max_instances: DEFAULT_MAX_CONCURRENT_INSTANCES,
        max_tool_qps: DEFAULT_MAX_TOOL_QPS,
      },
    },
    throughput: {
      instances_5m: Number(instanceRows.rows[0]?.n5 ?? 0),
      instances_1h: Number(instanceRows.rows[0]?.n60 ?? 0),
      tool_invocations_5m: Number(toolRows.rows[0]?.n5 ?? 0),
      tool_invocations_1h: toolInvocations1h,
      audit_events_5m: Number(auditRows.rows[0]?.n5 ?? 0),
    },
    rejections: {
      last_1h: rejections,
      rate: rejectionRate,
      by_action: rejectionRows.rows.map((row) => ({
        action: row.action,
        count: Number(row.count),
      })),
    },
    alerts,
    alert_thresholds: {
      dead_letter_backlog: thresholdOf('dead_letter_backlog'),
      rejection_rate: thresholdOf('rejection_rate'),
      queue_depth: thresholdOf('queue_depth'),
      probe_failures: thresholdOf('probe_failures'),
      approval_timeout: thresholdOf('approval_timeout'),
      compensation_failures: thresholdOf('compensation_failures'),
      reconcile_failures: thresholdOf('reconcile_failures'),
    },
  };
}

/** 租户级并发上限配置（scenario_key='*' 为默认行） */
export async function setConcurrencyLimits(input: {
  tenantId: string;
  scenarioKey?: string;
  maxInstances?: number | null;
  maxToolQps?: number | null;
  actorId: string;
}): Promise<{ scenario_key: string; max_instances: number | null; max_tool_qps: number | null }> {
  const scenarioKey = (input.scenarioKey ?? '*').trim() || '*';
  const normalize = (value: number | null | undefined, name: string): number | null => {
    if (value === undefined || value === null) return null;
    if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
      throw new KernelError('MANIFEST_INVALID', `${name} 必须是 1-1000000 的整数`);
    }
    return value;
  };
  const maxInstances = normalize(input.maxInstances, 'max_instances');
  const maxToolQps = normalize(input.maxToolQps, 'max_tool_qps');
  const { rows } = await queryDb<{
    scenario_key: string;
    max_instances: number | null;
    max_tool_qps: number | null;
  }>(
    `INSERT INTO kernel_concurrency_limits
       (tenant_id, scenario_key, max_instances, max_tool_qps, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,NOW())
     ON CONFLICT (tenant_id, scenario_key) DO UPDATE
       SET max_instances = EXCLUDED.max_instances,
           max_tool_qps = EXCLUDED.max_tool_qps,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()
     RETURNING scenario_key, max_instances, max_tool_qps`,
    [input.tenantId, scenarioKey, maxInstances, maxToolQps, input.actorId],
  );
  return rows[0];
}

export async function listConcurrencyLimits(tenantId: string) {
  const { rows } = await queryDb<{
    scenario_key: string;
    max_instances: number | null;
    max_tool_qps: number | null;
    updated_by: string | null;
    updated_at: Date | string;
  }>(
    `SELECT scenario_key, max_instances, max_tool_qps, updated_by, updated_at
     FROM kernel_concurrency_limits WHERE tenant_id = $1 ORDER BY scenario_key`,
    [tenantId],
  );
  return rows;
}
