import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { notifyEvent } from '../notify';
import { newId } from '../util';
import {
  ALERT_KEYS,
  DEFAULT_ALERT_THRESHOLDS,
  getAlertThresholds,
  type AlertKey,
  type AlertThresholdConfig,
} from './defaults';

export {
  ALERT_KEYS,
  DEFAULT_ALERT_THRESHOLDS,
  getAlertThresholds,
  isAlertKey,
  setAlertThreshold,
  type AlertKey,
  type AlertThresholdConfig,
} from './defaults';

/**
 * 告警求值与状态机。
 *
 * 数据全部来自既有事实表：
 *   - 死信 / 队列深度 → kernel_jobs
 *   - 拒绝率          → kernel_audit_events（拒绝类动作 + tool.invoked）
 *   - 审批超时        → kernel_approvals
 *   - 补偿失败        → kernel_instances.state = compensation_failed
 *   - 探针失败        → 调用方传入（进程内探针计数）
 *
 * 去重 / 抑制：
 *   - firing → firing 且未过 cooldown：不重复通知、不写重复事件（返回 suppressed）；
 *   - 超过 cooldown 仍在 firing：再次提醒（notified=true）；
 *   - firing → 正常：写 resolved 事件并通知恢复。
 */

export interface AlertMetric {
  key: AlertKey;
  label: string;
  unit: string;
  metric: string;
  window: string;
  current: number;
  threshold: number;
  enabled: boolean;
  breached: boolean;
  cooldown_seconds: number;
}

export interface AlertEventRow {
  id: string;
  tenant_id: string;
  alert_key: string;
  state: 'firing' | 'resolved';
  value: string | number | null;
  threshold: string | number | null;
  message: string | null;
  payload: Record<string, unknown>;
  notified: boolean;
  suppressed: boolean;
  notify_event_key: string | null;
  created_at: Date | string;
}

async function loadMetrics(tenantId: string, probeFailures: number): Promise<AlertMetric[]> {
  const [thresholds, jobs, rejection, approvals, compensation, reconcile] = await Promise.all([
    getAlertThresholds(tenantId),
    queryDb<{ status: string; count: string }>(
      `SELECT status, COUNT(*)::int AS count FROM kernel_jobs WHERE tenant_id = $1 GROUP BY status`,
      [tenantId],
    ),
    queryDb<{ rejections: string; tool_calls: string }>(
      `SELECT COUNT(*) FILTER (WHERE action IN
                ('concurrency.limit_exceeded','tool.qps_exceeded','tool.rate_limited','tool.circuit_open'))::int AS rejections,
              COALESCE(SUM(CASE WHEN action = 'tool.invoked' THEN 1 ELSE 0 END), 0)::int AS tool_calls
         FROM kernel_audit_events
        WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
      [tenantId],
    ),
    queryDb<{ overdue: string }>(
      `SELECT COUNT(*)::int AS overdue FROM kernel_approvals
        WHERE tenant_id = $1 AND status = 'pending'
          AND deadline_at IS NOT NULL AND deadline_at < NOW()`,
      [tenantId],
    ),
    queryDb<{ failed: string }>(
      `SELECT COUNT(*)::int AS failed FROM kernel_instances
        WHERE tenant_id = $1 AND state = 'compensation_failed'`,
      [tenantId],
    ),
    queryDb<{ failed: string }>(
      `SELECT COUNT(*)::int AS failed FROM kernel_reconcile_tasks
        WHERE tenant_id = $1 AND enabled = TRUE AND last_status = 'failed'`,
      [tenantId],
    ),
  ]);

  const byStatus: Record<string, number> = {};
  let depth = 0;
  for (const row of jobs.rows) {
    const count = Number(row.count);
    byStatus[row.status] = count;
    if (row.status === 'queued' || row.status === 'running') depth += count;
  }
  const dead = byStatus.dead ?? 0;
  const rejections = Number(rejection.rows[0]?.rejections ?? 0);
  const toolCalls = Number(rejection.rows[0]?.tool_calls ?? 0);
  const rejectionRate =
    rejections + toolCalls > 0
      ? Math.round((rejections / (rejections + toolCalls)) * 10000) / 10000
      : 0;

  const current: Record<AlertKey, { value: number; metric: string; window: string }> = {
    dead_letter_backlog: { value: dead, metric: 'kernel_jobs.status=dead', window: 'current' },
    rejection_rate: {
      value: rejectionRate,
      metric: 'rejections / (rejections + tool.invoked)',
      window: '1h',
    },
    queue_depth: { value: depth, metric: 'kernel_jobs.status in (queued,running)', window: 'current' },
    probe_failures: { value: probeFailures, metric: 'readiness probe failures', window: 'process' },
    approval_timeout: {
      value: Number(approvals.rows[0]?.overdue ?? 0),
      metric: 'kernel_approvals pending 且 deadline_at < now()',
      window: 'current',
    },
    compensation_failures: {
      value: Number(compensation.rows[0]?.failed ?? 0),
      metric: 'kernel_instances.state = compensation_failed',
      window: 'current',
    },
    reconcile_failures: {
      value: Number(reconcile.rows[0]?.failed ?? 0),
      metric: "kernel_reconcile_tasks.enabled = true AND last_status = 'failed'",
      window: 'current',
    },
  };

  return ALERT_KEYS.map((key) => {
    const config: AlertThresholdConfig = thresholds[key];
    const item = current[key];
    return {
      key,
      label: config.label,
      unit: config.unit,
      metric: item.metric,
      window: item.window,
      current: item.value,
      threshold: config.threshold,
      enabled: config.enabled,
      breached: config.enabled && item.value >= config.threshold,
      cooldown_seconds: config.cooldownSeconds,
    };
  });
}

export interface AlertEvaluation {
  tenant_id: string;
  evaluated_at: string;
  metrics: AlertMetric[];
  fired: AlertEventRow[];
  recovered: AlertEventRow[];
  suppressed: Array<{ key: AlertKey; reason: string; current: number; threshold: number }>;
}

/** 求值 + 状态迁移（不依赖外部调度即可通过接口触发，也供 scheduler 周期调用） */
export async function evaluateAlerts(input: {
  tenantId: string;
  probeFailures?: number;
  actorId?: string | null;
  notify?: boolean;
}): Promise<AlertEvaluation> {
  const metrics = await loadMetrics(input.tenantId, input.probeFailures ?? 0);
  const { rows } = await queryDb<{ alert_key: string; state: string; created_at: Date | string }>(
    `SELECT DISTINCT ON (alert_key) alert_key, state, created_at
       FROM kernel_alert_events WHERE tenant_id = $1
      ORDER BY alert_key, created_at DESC`,
    [input.tenantId],
  );
  const latest = new Map(rows.map((row) => [row.alert_key, row]));

  const fired: AlertEventRow[] = [];
  const recovered: AlertEventRow[] = [];
  const suppressed: AlertEvaluation['suppressed'] = [];
  const now = Date.now();

  for (const metric of metrics) {
    const previous = latest.get(metric.key);
    const wasFiring = previous?.state === 'firing';
    if (metric.breached) {
      const elapsedMs = previous ? now - new Date(previous.created_at).getTime() : Number.MAX_SAFE_INTEGER;
      if (wasFiring && elapsedMs < metric.cooldown_seconds * 1000) {
        // 同一告警在冷却窗口内：抑制重复通知，也不写重复事件（避免刷屏）
        suppressed.push({
          key: metric.key,
          reason: `冷却中（${Math.round((metric.cooldown_seconds * 1000 - elapsedMs) / 1000)}s 后可再次提醒）`,
          current: metric.current,
          threshold: metric.threshold,
        });
        continue;
      }
      const row = await recordAlertEvent(input.tenantId, metric, 'firing');
      fired.push(row);
      if (input.notify !== false) {
        const delivered = await deliver(input.tenantId, row, metric).catch(() => false);
        if (delivered) {
          await queryDb(`UPDATE kernel_alert_events SET notified = TRUE WHERE id = $1`, [row.id]).catch(
            () => undefined,
          );
          row.notified = true;
        }
      }
    } else if (wasFiring) {
      const row = await recordAlertEvent(input.tenantId, metric, 'resolved');
      recovered.push(row);
      if (input.notify !== false) {
        const delivered = await deliver(input.tenantId, row, metric).catch(() => false);
        if (delivered) {
          await queryDb(`UPDATE kernel_alert_events SET notified = TRUE WHERE id = $1`, [row.id]).catch(
            () => undefined,
          );
          row.notified = true;
        }
      }
    }
  }

  const audit = createAuditApi({ scenarioKey: 'kernel.alerts', tenantId: input.tenantId });
  for (const row of fired) {
    await audit
      .append({
        category: 'state_changed',
        action: 'alert.triggered',
        actor: input.actorId ? { id: input.actorId, role: 'admin' } : null,
        resourceType: 'kernel_alert',
        resourceId: `${row.tenant_id}:${row.alert_key}`,
        payload: {
          alert_key: row.alert_key,
          value: Number(row.value),
          threshold: Number(row.threshold),
          threshold_source: 'tenant_or_default',
          notified: row.notified,
        },
      })
      .catch(() => undefined);
  }
  for (const row of recovered) {
    await audit
      .append({
        category: 'state_changed',
        action: 'alert.resolved',
        actor: input.actorId ? { id: input.actorId, role: 'admin' } : null,
        resourceType: 'kernel_alert',
        resourceId: `${row.tenant_id}:${row.alert_key}`,
        payload: {
          alert_key: row.alert_key,
          value: Number(row.value),
          threshold: Number(row.threshold),
          notified: row.notified,
        },
      })
      .catch(() => undefined);
  }

  return {
    tenant_id: input.tenantId,
    evaluated_at: new Date().toISOString(),
    metrics,
    fired,
    recovered,
    suppressed,
  };
}

async function recordAlertEvent(
  tenantId: string,
  metric: AlertMetric,
  state: 'firing' | 'resolved',
): Promise<AlertEventRow> {
  const id = newId('alev');
  const message =
    state === 'firing'
      ? `${metric.label}触发：当前 ${metric.current}${metric.unit} ≥ 阈值 ${metric.threshold}${metric.unit}（窗口 ${metric.window}）`
      : `${metric.label}恢复：当前 ${metric.current}${metric.unit} < 阈值 ${metric.threshold}${metric.unit}`;
  const eventKey = state === 'firing' ? 'alert.triggered' : 'alert.resolved';
  const { rows } = await queryDb<AlertEventRow>(
    `INSERT INTO kernel_alert_events
       (id, tenant_id, alert_key, state, value, threshold, message, payload, notified, suppressed, notify_event_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,FALSE,FALSE,$9)
     RETURNING id, tenant_id, alert_key, state, value, threshold, message, payload,
               notified, suppressed, notify_event_key, created_at`,
    [
      id,
      tenantId,
      metric.key,
      state,
      metric.current,
      metric.threshold,
      message,
      JSON.stringify({
        metric: metric.metric,
        window: metric.window,
        unit: metric.unit,
        label: metric.label,
      }),
      eventKey,
    ],
  );
  return rows[0];
}

async function deliver(tenantId: string, row: AlertEventRow, metric: AlertMetric): Promise<boolean> {
  const result = await notifyEvent({
    tenantId,
    eventKey: row.state === 'firing' ? 'alert.triggered' : 'alert.resolved',
    title: row.message ?? `告警：${metric.label}`,
    body: `${metric.metric}（窗口 ${metric.window}）当前 ${metric.current}，阈值 ${metric.threshold}`,
    resourceType: 'kernel_alert',
    resourceId: `${tenantId}:${metric.key}`,
    payload: {
      alert_key: metric.key,
      state: row.state,
      value: metric.current,
      threshold: metric.threshold,
      event_id: row.id,
    },
  });
  return result.queued > 0 || result.notificationId !== null;
}

export async function listAlertEvents(input: {
  tenantId: string;
  alertKey?: string | null;
  state?: string | null;
  limit?: number;
}): Promise<AlertEventRow[]> {
  const { rows } = await queryDb<AlertEventRow>(
    `SELECT id, tenant_id, alert_key, state, value, threshold, message, payload,
            notified, suppressed, notify_event_key, created_at
       FROM kernel_alert_events
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR alert_key = $2)
        AND ($3::text IS NULL OR state = $3)
      ORDER BY created_at DESC
      LIMIT $4`,
    [
      input.tenantId,
      input.alertKey ?? null,
      input.state ?? null,
      Math.min(Math.max(input.limit ?? 50, 1), 200),
    ],
  );
  return rows;
}
