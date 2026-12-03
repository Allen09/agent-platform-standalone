import { queryDb } from '@/lib/db';

/**
 * 告警阈值：默认值 + 按租户覆盖。
 *
 * 这里只放「默认值 / 覆盖读取」这些无副作用逻辑，
 * 触发与通知在 `alerts/index.ts`（避免 notify ←→ alerts 循环依赖）。
 */

export const ALERT_KEYS = [
  'dead_letter_backlog',
  'rejection_rate',
  'queue_depth',
  'probe_failures',
  'approval_timeout',
  'compensation_failures',
  'reconcile_failures',
] as const;

export type AlertKey = (typeof ALERT_KEYS)[number];

export interface AlertDefault {
  label: string;
  unit: string;
  description: string;
  threshold: number;
  cooldownSeconds: number;
  /** 比较口径：gte = 当前值 >= 阈值即触发 */
  comparison: 'gte';
}

export const DEFAULT_ALERT_THRESHOLDS: Record<AlertKey, AlertDefault> = {
  dead_letter_backlog: {
    label: '死信积压',
    unit: '条',
    description: 'kernel_jobs 中 dead 状态任务数',
    threshold: Number(process.env.KERNEL_ALERT_DEADLETTER_BACKLOG ?? 10),
    cooldownSeconds: 900,
    comparison: 'gte',
  },
  rejection_rate: {
    label: '拒绝率',
    unit: '比例',
    description: '近 1 小时（策略/工具拒绝）÷（拒绝 + 工具调用）',
    threshold: Number(process.env.KERNEL_ALERT_REJECTION_RATE ?? 0.05),
    cooldownSeconds: 900,
    comparison: 'gte',
  },
  queue_depth: {
    label: '队列深度',
    unit: '条',
    description: 'kernel_jobs 中 queued + running 任务数',
    threshold: Number(process.env.KERNEL_ALERT_QUEUE_DEPTH ?? 1000),
    cooldownSeconds: 600,
    comparison: 'gte',
  },
  probe_failures: {
    label: '探针失败',
    unit: '次',
    description: '自上次重置以来的就绪探针失败次数',
    threshold: Number(process.env.KERNEL_ALERT_PROBE_FAILURES ?? 1),
    cooldownSeconds: 300,
    comparison: 'gte',
  },
  approval_timeout: {
    label: '审批超时',
    unit: '条',
    description: 'pending 且已过 deadline_at 的审批数',
    threshold: 1,
    cooldownSeconds: 900,
    comparison: 'gte',
  },
  compensation_failures: {
    label: '补偿失败',
    unit: '条',
    description: '当前停留在 compensation_failed 的实例数',
    threshold: 1,
    cooldownSeconds: 900,
    comparison: 'gte',
  },
  reconcile_failures: {
    label: '对账任务失败',
    unit: '个',
    description: '启用中且最近一轮失败的对账任务数',
    threshold: Number(process.env.KERNEL_ALERT_RECONCILE_FAILURES ?? 1),
    cooldownSeconds: 900,
    comparison: 'gte',
  },
};

export interface AlertThresholdRow {
  tenant_id: string;
  alert_key: string;
  threshold: string | number;
  enabled: boolean;
  cooldown_seconds: number;
  updated_by: string | null;
  updated_at: Date | string;
}

export interface AlertThresholdConfig extends AlertDefault {
  key: AlertKey;
  enabled: boolean;
  source: 'default' | 'tenant';
  updatedBy: string | null;
  updatedAt: string | null;
}

export async function getAlertThresholds(tenantId: string): Promise<Record<AlertKey, AlertThresholdConfig>> {
  const { rows } = await queryDb<AlertThresholdRow>(
    `SELECT tenant_id, alert_key, threshold, enabled, cooldown_seconds, updated_by, updated_at
       FROM kernel_alert_thresholds WHERE tenant_id = $1`,
    [tenantId],
  );
  const overrides = new Map(rows.map((row) => [row.alert_key, row]));
  const result = {} as Record<AlertKey, AlertThresholdConfig>;
  for (const key of ALERT_KEYS) {
    const base = DEFAULT_ALERT_THRESHOLDS[key];
    const override = overrides.get(key);
    result[key] = {
      key,
      ...base,
      threshold: override ? Number(override.threshold) : base.threshold,
      cooldownSeconds: override ? Number(override.cooldown_seconds) : base.cooldownSeconds,
      enabled: override ? Boolean(override.enabled) : true,
      source: override ? 'tenant' : 'default',
      updatedBy: override?.updated_by ?? null,
      updatedAt: override
        ? (override.updated_at instanceof Date
            ? override.updated_at.toISOString()
            : new Date(override.updated_at).toISOString())
        : null,
    };
  }
  return result;
}

export async function setAlertThreshold(input: {
  tenantId: string;
  key: AlertKey;
  threshold: number;
  enabled?: boolean;
  cooldownSeconds?: number;
  actorId: string;
}): Promise<AlertThresholdConfig> {
  const base = DEFAULT_ALERT_THRESHOLDS[input.key];
  const threshold = Number(input.threshold);
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new Error('阈值必须是非负数字');
  }
  const cooldown = Math.max(30, Math.min(86_400, Math.trunc(Number(input.cooldownSeconds ?? base.cooldownSeconds))));
  await queryDb(
    `INSERT INTO kernel_alert_thresholds
       (tenant_id, alert_key, threshold, enabled, cooldown_seconds, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,NOW())
     ON CONFLICT (tenant_id, alert_key) DO UPDATE
       SET threshold = EXCLUDED.threshold, enabled = EXCLUDED.enabled,
           cooldown_seconds = EXCLUDED.cooldown_seconds,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [input.tenantId, input.key, threshold, input.enabled ?? true, cooldown, input.actorId],
  );
  const configs = await getAlertThresholds(input.tenantId);
  return configs[input.key];
}

export function isAlertKey(value: string): value is AlertKey {
  return (ALERT_KEYS as readonly string[]).includes(value);
}
