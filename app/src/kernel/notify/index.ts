import { queryDb } from '@/lib/db';
import { KernelError } from '../errors';
import { getAlertThresholds } from '../alerts/defaults';
import { isSecretRefError, resolveSecretRef } from '../security';
import { newId } from '../util';

/**
 * 通知外发通道（webhook / 邮件 / 站内）。
 *
 * 设计要点：
 *   - 站内通知沿用 kernel_notifications（已有）；
 *   - webhook / email 走 kernel_notification_channels 配置 + kernel_notification_deliveries 投递状态；
 *   - 渠道凭据只存引用（env:NAME），发送时从进程环境读取，不落明文；
 *   - 失败按指数退避 + 抖动重试，超过上限进入 dead，可人工重发；
 *   - 所有读写都带 tenant_id，跨租户不可见。
 */

export const NOTIFICATION_EVENTS = [
  'approval.pending',
  'approval.escalated',
  'approval.decided',
  'scenario.gray_auto_paused',
  'scenario.version_rolled_back',
  'jobs.dead_letter_backlog',
  'compensation.manual_required',
  'policy.change_requested',
  'policy.change_approved',
  'policy.change_rejected',
  'policy.rollout_updated',
  'alert.triggered',
  'alert.resolved',
  'safe_revert.completed',
  'safe_revert.failed',
  'approval.timeout',
  'jobs.dead_letter',
  'reconcile.task_failed',
] as const;

export type NotificationEventKey = (typeof NOTIFICATION_EVENTS)[number];

export type NotificationChannel = 'webhook' | 'email';

export type DeliveryStatus = 'pending' | 'sending' | 'succeeded' | 'failed' | 'retrying' | 'dead';

export interface NotificationChannelRow {
  id: string;
  tenant_id: string;
  channel: NotificationChannel;
  endpoint: string;
  credential_ref: string | null;
  events: string[];
  enabled: boolean;
  max_attempts: number;
  backoff_ms: number;
  updated_by: string | null;
  updated_at: Date | string;
}

export interface DeliveryRow {
  id: string;
  tenant_id: string;
  channel: NotificationChannel;
  channel_id: string;
  event_key: string;
  title: string;
  body: string | null;
  payload: Record<string, unknown>;
  status: DeliveryStatus;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  next_attempt_at: Date | string;
  response_status: number | null;
  delivered_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const CHANNEL_COLUMNS = `id, tenant_id, channel, endpoint, credential_ref, events, enabled,
  max_attempts, backoff_ms, updated_by, updated_at`;

const DELIVERY_COLUMNS = `id, tenant_id, channel, channel_id, event_key, title, body, payload,
  status, attempts, max_attempts, last_error, next_attempt_at, response_status,
  delivered_at, created_at, updated_at`;

const SEND_TIMEOUT_MS = 3_000;

/** 死信阈值的兜底值（实际取值按租户配置，见 kernel/alerts）；保留 env 兼容 */
const DEAD_LETTER_FALLBACK = Math.max(
  1,
  Number(process.env.KERNEL_NOTIFY_DEADLETTER_THRESHOLD ?? 3),
);

export interface NotifyEventInput {
  tenantId: string;
  eventKey: string;
  title: string;
  body?: string | null;
  payload?: Record<string, unknown>;
  resourceType?: string | null;
  resourceId?: string | null;
  instanceId?: string | null;
  /** 站内通知收件人；为空则只走外发渠道 */
  userId?: string | null;
  /** 额外站内收件人（同一事件多渠道只入队一次） */
  userIds?: string[];
}

export interface NotifyEventResult {
  notificationId: string | null;
  queued: number;
}

/**
 * 触发一个通知事件：
 *   1) 有 userId 时写站内通知（失败不阻断外发入队）；
 *   2) 匹配本租户启用的 webhook / email 渠道，逐个落投递记录（待发）。
 * 投递由 scheduler 或 POST /notifications/dispatch 真正发出。
 */
export async function notifyEvent(input: NotifyEventInput): Promise<NotifyEventResult> {
  let notificationId: string | null = null;
  const recipients = Array.from(
    new Set([...(input.userId ? [input.userId] : []), ...(input.userIds ?? [])]),
  );
  for (const userId of recipients) {
    const { rows } = await queryDb<{ id: string }>(
      `INSERT INTO kernel_notifications
         (id, tenant_id, user_id, kind, title, body, resource_type, resource_id, instance_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id`,
      [
        newId('knt'),
        input.tenantId,
        userId,
        input.eventKey,
        input.title,
        input.body ?? null,
        input.resourceType ?? null,
        input.resourceId ?? null,
        input.instanceId ?? null,
      ],
    );
    notificationId = notificationId ?? rows[0]?.id ?? null;
  }

  const { rows: channels } = await queryDb<NotificationChannelRow>(
    `SELECT ${CHANNEL_COLUMNS} FROM kernel_notification_channels
     WHERE tenant_id = $1 AND enabled = TRUE`,
    [input.tenantId],
  );
  const matched = channels.filter((channel) => {
    const events = Array.isArray(channel.events) ? channel.events : [];
    return events.length === 0 || events.includes(input.eventKey);
  });

  let queued = 0;
  for (const channel of matched) {
    await queryDb(
      `INSERT INTO kernel_notification_deliveries
         (id, tenant_id, channel, channel_id, event_key, title, body, payload,
          status, attempts, max_attempts, next_attempt_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'pending',0,$9,NOW())`,
      [
        newId('knd'),
        input.tenantId,
        channel.channel,
        channel.id,
        input.eventKey,
        input.title,
        input.body ?? null,
        JSON.stringify(input.payload ?? {}),
        channel.max_attempts,
      ],
    );
    queued += 1;
  }

  return { notificationId, queued };
}

/**
 * 平台级事件广播：只发给「主动配置了该事件渠道」的租户，
 * 内容为聚合值（不含任何租户明细），因此不构成跨租户数据导出。
 */
export async function broadcastEvent(input: Omit<NotifyEventInput, 'tenantId' | 'userId'>): Promise<number> {
  const { rows } = await queryDb<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id FROM kernel_notification_channels
     WHERE enabled = TRUE AND (events = '[]'::jsonb OR events ? $1)`,
    [input.eventKey],
  );
  let queued = 0;
  for (const row of rows) {
    const result = await notifyEvent({ ...input, tenantId: row.tenant_id });
    queued += result.queued;
  }
  return queued;
}

async function resolveCredential(
  ref: string | null,
  tenantId?: string,
): Promise<{ ok: boolean; value?: string; error?: string }> {
  if (!ref) return { ok: true };
  try {
    const value = await resolveSecretRef(ref, { tenantId, purpose: 'notification.send' });
    if (value === null) return { ok: false, error: 'credential_invalid' };
    return { ok: true, value };
  } catch (err) {
    return {
      ok: false,
      error: isSecretRefError(err) ? err.message : 'credential_invalid',
    };
  }
}

interface SendResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  retryable: boolean;
}

async function sendOne(
  channel: NotificationChannelRow,
  delivery: DeliveryRow,
): Promise<SendResult> {
  const credential = await resolveCredential(channel.credential_ref, channel.tenant_id);
  if (!credential.ok) {
    return { ok: false, status: null, error: credential.error ?? 'credential_invalid', retryable: false };
  }
  if (!/^https?:\/\//i.test(channel.endpoint)) {
    return { ok: false, status: null, error: `endpoint 必须是 http(s) URL：${channel.endpoint}`, retryable: false };
  }

  const body =
    channel.channel === 'email'
      ? {
          to: delivery.payload.to ?? delivery.payload.recipients ?? [],
          subject: delivery.title,
          text: delivery.body ?? '',
          event: delivery.event_key,
          tenant_id: delivery.tenant_id,
          delivery_id: delivery.id,
        }
      : {
          event: delivery.event_key,
          title: delivery.title,
          body: delivery.body,
          tenant_id: delivery.tenant_id,
          delivery_id: delivery.id,
          occurred_at: new Date(delivery.created_at).toISOString(),
          data: delivery.payload,
        };

  if (channel.channel === 'email' && (!Array.isArray(body.to) || body.to.length === 0)) {
    return { ok: false, status: null, error: '邮件渠道缺少收件人（payload.to）', retryable: false };
  }

  try {
    const res = await fetch(channel.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(credential.value ? { authorization: `Bearer ${credential.value}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) {
      await res.text().catch(() => '');
      return { ok: true, status: res.status, error: null, retryable: false };
    }
    await res.text().catch(() => '');
    return {
      ok: false,
      status: res.status,
      error: `接收端返回 ${res.status}`,
      retryable: res.status === 408 || res.status === 429 || res.status >= 500,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: null, error: message.slice(0, 500), retryable: true };
  }
}

/** 抢占到期投递（SKIP LOCKED），进程崩溃后 sending 超过 5 分钟可被重新领取 */
async function claimDue(
  tenantId: string,
  limit: number,
): Promise<DeliveryRow[]> {
  const { rows } = await queryDb<DeliveryRow>(
    `UPDATE kernel_notification_deliveries d
     SET status = 'sending', updated_at = NOW()
     WHERE d.id IN (
       SELECT id FROM kernel_notification_deliveries
       WHERE tenant_id = $1
         AND (
           (status IN ('pending','retrying') AND next_attempt_at <= NOW())
           OR (status = 'sending' AND updated_at < NOW() - INTERVAL '5 minutes')
         )
       ORDER BY next_attempt_at ASC, created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $2
     )
     RETURNING ${DELIVERY_COLUMNS}`,
    [tenantId, Math.max(1, Math.min(Math.trunc(limit), 100))],
  );
  return rows;
}

function nextAttemptAt(backoffMs: number, attempts: number): Date {
  const base = Math.max(10, backoffMs) * 2 ** Math.max(0, attempts - 1);
  const jitter = Math.floor(base * 0.2 * Math.random());
  return new Date(Date.now() + base + jitter);
}

export interface DispatchSummary {
  tenant_id: string;
  claimed: number;
  succeeded: number;
  failed: number;
  retrying: number;
  dead: number;
  errors: Array<{ id: string; event_key: string; channel: string; error: string }>;
}

/** 发送本租户全部到期投递；返回逐条结果，便于 e2e 与运维核对 */
export async function dispatchTenant(tenantId: string, limit = 20): Promise<DispatchSummary> {
  const due = await claimDue(tenantId, limit);
  const summary: DispatchSummary = {
    tenant_id: tenantId,
    claimed: due.length,
    succeeded: 0,
    failed: 0,
    retrying: 0,
    dead: 0,
    errors: [],
  };

  for (const delivery of due) {
    const { rows: channelRows } = await queryDb<NotificationChannelRow>(
      `SELECT ${CHANNEL_COLUMNS} FROM kernel_notification_channels
       WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [delivery.channel_id, tenantId],
    );
    const channel = channelRows[0];
    if (!channel) {
      await queryDb(
        `UPDATE kernel_notification_deliveries
         SET status = 'failed', last_error = '渠道配置已删除', updated_at = NOW()
         WHERE id = $1 AND tenant_id = $2`,
        [delivery.id, tenantId],
      );
      summary.failed += 1;
      summary.errors.push({
        id: delivery.id,
        event_key: delivery.event_key,
        channel: delivery.channel,
        error: '渠道配置已删除',
      });
      continue;
    }

    const attempts = delivery.attempts + 1;
    const result = await sendOne(channel, delivery);
    if (result.ok) {
      await queryDb(
        `UPDATE kernel_notification_deliveries
         SET status = 'succeeded', attempts = $3, last_error = NULL, response_status = $4,
             delivered_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND tenant_id = $2`,
        [delivery.id, tenantId, attempts, result.status],
      );
      summary.succeeded += 1;
      continue;
    }

    const willRetry = result.retryable && attempts < delivery.max_attempts;
    const status: DeliveryStatus = willRetry
      ? 'retrying'
      : attempts >= delivery.max_attempts
        ? 'dead'
        : 'failed';
    await queryDb(
      `UPDATE kernel_notification_deliveries
       SET status = $3, attempts = $4, last_error = $5, response_status = $6,
           next_attempt_at = $7, updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2`,
      [
        delivery.id,
        tenantId,
        status,
        attempts,
        result.error,
        result.status,
        willRetry ? nextAttemptAt(channel.backoff_ms, attempts).toISOString() : new Date().toISOString(),
      ],
    );
    if (status === 'retrying') summary.retrying += 1;
    else if (status === 'dead') summary.dead += 1;
    else summary.failed += 1;
    summary.errors.push({
      id: delivery.id,
      event_key: delivery.event_key,
      channel: delivery.channel,
      error: result.error ?? 'unknown',
    });
  }

  return summary;
}

/** scheduler 入口：遍历有到期投递的租户 */
export async function dispatchDueTenants(limitPerTenant = 20): Promise<DispatchSummary[]> {
  const { rows } = await queryDb<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id FROM kernel_notification_deliveries
     WHERE (status IN ('pending','retrying') AND next_attempt_at <= NOW())
        OR (status = 'sending' AND updated_at < NOW() - INTERVAL '5 minutes')
     LIMIT 20`,
  );
  const summaries: DispatchSummary[] = [];
  for (const row of rows) {
    summaries.push(await dispatchTenant(row.tenant_id, limitPerTenant));
  }
  return summaries;
}

/**
 * 死信积压扫描：本租户 dead 任务数达到阈值时触发一次通知，
 * 10 分钟内同一事件只提醒一次（避免每轮都刷）。
 */
export async function scanDeadLetterBacklog(tenantId: string): Promise<{ dead: number; notified: boolean }> {
  const { rows } = await queryDb<{ n: string }>(
    `SELECT COUNT(*) AS n FROM kernel_jobs WHERE tenant_id = $1 AND status = 'dead'`,
    [tenantId],
  );
  const dead = Number(rows[0]?.n ?? 0);
  // 阈值以租户配置为准（缺省回退到内核默认值），避免「代码里散落多个阈值」
  const config = await getAlertThresholds(tenantId).catch(() => null);
  const threshold = config?.dead_letter_backlog.threshold ?? DEAD_LETTER_FALLBACK;
  if (dead < threshold) return { dead, notified: false };

  const recent = await queryDb<{ id: string }>(
    `SELECT id FROM kernel_notification_deliveries
     WHERE tenant_id = $1 AND event_key = 'jobs.dead_letter_backlog'
       AND created_at > NOW() - INTERVAL '10 minutes'
     LIMIT 1`,
    [tenantId],
  );
  if (recent.rows[0]) return { dead, notified: false };

  await notifyEvent({
    tenantId,
    eventKey: 'jobs.dead_letter_backlog',
    title: `死信任务积压：${dead} 条`,
    body: `租户 ${tenantId} 的 dead 状态任务达到 ${dead} 条（阈值 ${threshold}）`,
    payload: { dead_count: dead, threshold, threshold_source: config?.dead_letter_backlog.source ?? 'fallback' },
    resourceType: 'kernel_jobs',
    resourceId: tenantId,
  });
  return { dead, notified: true };
}

export async function listChannels(tenantId: string): Promise<NotificationChannelRow[]> {
  const { rows } = await queryDb<NotificationChannelRow>(
    `SELECT ${CHANNEL_COLUMNS} FROM kernel_notification_channels
     WHERE tenant_id = $1 ORDER BY updated_at DESC, id ASC`,
    [tenantId],
  );
  return rows;
}

export async function upsertChannel(input: {
  tenantId: string;
  channel: string;
  endpoint: string;
  credentialRef?: string | null;
  events?: string[];
  enabled?: boolean;
  maxAttempts?: number;
  backoffMs?: number;
  actorId: string;
}): Promise<NotificationChannelRow> {
  if (input.channel !== 'webhook' && input.channel !== 'email') {
    throw new KernelError('NOTIFICATION_CHANNEL_INVALID', 'channel 必须是 webhook 或 email');
  }
  const endpoint = input.endpoint.trim();
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new KernelError('NOTIFICATION_CHANNEL_INVALID', 'endpoint 必须是 http(s) URL');
  }
  const credentialRef = (input.credentialRef ?? '').trim() || null;
  if (credentialRef && !credentialRef.startsWith('env:') && !credentialRef.startsWith('secret:')) {
    throw new KernelError(
      'NOTIFICATION_CHANNEL_INVALID',
      'credential_ref 只支持 env:NAME / secret:KEY 引用，不能存明文凭据',
    );
  }
  const events = (input.events ?? []).map((item) => String(item).trim()).filter(Boolean);
  const unknown = events.filter(
    (item) => !(NOTIFICATION_EVENTS as readonly string[]).includes(item),
  );
  if (unknown.length > 0) {
    throw new KernelError('NOTIFICATION_CHANNEL_INVALID', `未知事件：${unknown.join(',')}`);
  }
  const maxAttempts = Math.max(1, Math.min(Math.trunc(input.maxAttempts ?? 5), 20));
  const backoffMs = Math.max(10, Math.min(Math.trunc(input.backoffMs ?? 5000), 3600_000));

  const { rows } = await queryDb<NotificationChannelRow>(
    `INSERT INTO kernel_notification_channels
       (id, tenant_id, channel, endpoint, credential_ref, events, enabled,
        max_attempts, backoff_ms, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,NOW())
     ON CONFLICT (tenant_id, channel, endpoint) DO UPDATE
       SET credential_ref = EXCLUDED.credential_ref,
           events = EXCLUDED.events,
           enabled = EXCLUDED.enabled,
           max_attempts = EXCLUDED.max_attempts,
           backoff_ms = EXCLUDED.backoff_ms,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()
     RETURNING ${CHANNEL_COLUMNS}`,
    [
      newId('knc'),
      input.tenantId,
      input.channel,
      endpoint,
      credentialRef,
      JSON.stringify(events),
      input.enabled ?? true,
      maxAttempts,
      backoffMs,
      input.actorId,
    ],
  );
  return rows[0];
}

export async function listDeliveries(
  tenantId: string,
  opts: { status?: string | null; channel?: string | null; limit?: number; offset?: number } = {},
): Promise<{ items: DeliveryRow[]; total: number }> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 20), 100));
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const where = `WHERE tenant_id = $1
       AND ($2::text IS NULL OR status = $2)
       AND ($3::text IS NULL OR channel = $3)`;
  const params = [tenantId, opts.status ?? null, opts.channel ?? null];
  const [list, total] = await Promise.all([
    queryDb<DeliveryRow>(
      `SELECT ${DELIVERY_COLUMNS} FROM kernel_notification_deliveries
       ${where} ORDER BY created_at DESC, id DESC LIMIT $4 OFFSET $5`,
      [...params, limit, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total FROM kernel_notification_deliveries ${where}`,
      params,
    ),
  ]);
  return { items: list.rows, total: Number(total.rows[0]?.total ?? 0) };
}

export async function getDelivery(id: string, tenantId: string): Promise<DeliveryRow | null> {
  const { rows } = await queryDb<DeliveryRow>(
    `SELECT ${DELIVERY_COLUMNS} FROM kernel_notification_deliveries
     WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [id, tenantId],
  );
  return rows[0] ?? null;
}

/** 人工重发：仅 failed / dead 可重发，重置尝试次数并立即到期 */
export async function resendDelivery(input: {
  id: string;
  tenantId: string;
}): Promise<DeliveryRow> {
  const delivery = await getDelivery(input.id, input.tenantId);
  if (!delivery) {
    throw new KernelError('NOTIFICATION_DELIVERY_NOT_FOUND', '投递记录不存在', {
      details: { id: input.id },
    });
  }
  if (delivery.status !== 'failed' && delivery.status !== 'dead') {
    throw new KernelError('NOTIFICATION_RESEND_INVALID', '只有失败或死信状态的投递可以人工重发', {
      details: { id: input.id, status: delivery.status },
    });
  }
  const { rows } = await queryDb<DeliveryRow>(
    `UPDATE kernel_notification_deliveries
     SET status = 'pending', attempts = 0, last_error = NULL, response_status = NULL,
         next_attempt_at = NOW(), delivered_at = NULL, updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2
     RETURNING ${DELIVERY_COLUMNS}`,
    [input.id, input.tenantId],
  );
  return rows[0];
}

export interface NotificationStats {
  tenant_id: string;
  by_channel: Array<{ channel: string; status: string; count: number }>;
  totals: { pending: number; succeeded: number; failed: number; retrying: number; dead: number };
  recent_failures: DeliveryRow[];
}

export async function notificationStats(tenantId: string): Promise<NotificationStats> {
  const [groups, recent] = await Promise.all([
    queryDb<{ channel: string; status: string; count: string }>(
      `SELECT channel, status, COUNT(*)::int AS count
       FROM kernel_notification_deliveries
       WHERE tenant_id = $1
       GROUP BY channel, status
       ORDER BY channel ASC, status ASC`,
      [tenantId],
    ),
    queryDb<DeliveryRow>(
      `SELECT ${DELIVERY_COLUMNS} FROM kernel_notification_deliveries
       WHERE tenant_id = $1 AND status IN ('failed','retrying','dead')
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 10`,
      [tenantId],
    ),
  ]);
  const totals = { pending: 0, succeeded: 0, failed: 0, retrying: 0, dead: 0 };
  const byChannel = groups.rows.map((row) => {
    const count = Number(row.count);
    if (row.status === 'pending' || row.status === 'sending') totals.pending += count;
    else if (row.status === 'succeeded') totals.succeeded += count;
    else if (row.status === 'retrying') totals.retrying += count;
    else if (row.status === 'dead') totals.dead += count;
    else if (row.status === 'failed') totals.failed += count;
    return { channel: row.channel, status: row.status, count };
  });
  return {
    tenant_id: tenantId,
    by_channel: byChannel,
    totals,
    recent_failures: recent.rows,
  };
}
