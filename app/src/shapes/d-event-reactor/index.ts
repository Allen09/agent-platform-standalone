import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { resolveEffectiveSubscriptions } from '@/kernel/scenario/subscriptions';
import { newId, sha256, stableStringify, toIso } from '@/kernel/util';
import { isStaleEvent, normalizeEventBudget, reactorStatus } from './bounds';
import type {
  EventEnvelope,
  EventOutcomeRecord,
  EventReactionIntent,
  EventReactorResult,
  EventReactorSpec,
  EventStatus,
  KernelEventRecord,
} from './contracts';

interface EventRow {
  id: string;
  event_key: string;
  idempotency_key: string;
  event_time: Date | string;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

interface SubscriptionRow {
  event_key: string;
  watermark_at: Date | string | null;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function asEvents(input: Record<string, unknown>): EventEnvelope[] {
  const raw = input.events;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is EventEnvelope =>
      !!item && typeof item === 'object' && !Array.isArray(item),
  );
}

/**
 * 形态 D（事件驱动）。
 *
 * 治理边界（全部由内核强制，场景只提供 react / apply）：
 *   - 先落库再消费：事件写进 kernel_events，进程重启后仍可继续消费；
 *   - 幂等：唯一键 (scenario, event_key, idempotency_key)，重复投递只记一次重复、不产生动作；
 *   - 水位：事件时间早于订阅水位 → skipped（乱序不产生动作）；
 *   - 并发闸门：pending → claimed 用 FOR UPDATE SKIP LOCKED 抢占，两个消费者不会重复处理；
 *   - 重试与死信：失败累计到 maxAttempts → dead，需人工/重投；
 *   - 审批闸门：requiresApproval 且未带已获批审批单 → 拒绝并留痕（denied）。
 */
export async function runEventReactor(
  ctx: KernelContext,
  spec: EventReactorSpec,
  input: Record<string, unknown>,
): Promise<EventReactorResult> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '形态 D 必须在实例上下文内执行');
  }
  if (spec.subscriptions.length === 0) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '形态 D 必须声明至少一个订阅键');
  }
  const instanceId = ctx.instanceId;
  const startedAt = Date.now();
  const budget = normalizeEventBudget({
    maxEvents: typeof input.max_events === 'number' ? input.max_events : spec.maxEvents,
    maxDurationMs: typeof input.max_duration_ms === 'number' ? input.max_duration_ms : spec.maxDurationMs,
    maxAttempts: typeof input.max_attempts === 'number' ? input.max_attempts : spec.maxAttempts,
  });
  // 有效订阅 = 场景包默认 ∪ 租户增订 − 租户退订；每次执行现查，管理改动即时生效。
  const subscriptionResolution = await resolveEffectiveSubscriptions({
    scenarioKey: ctx.scenarioKey,
    tenantId: ctx.tenantId,
    extraDeclared: spec.subscriptions,
  });
  const subscriptionKeys = subscriptionResolution.effective;
  const subscriptions = new Set(subscriptionKeys);

  const counters = {
    consumed: 0,
    duplicates: 0,
    skipped: 0,
    failed: 0,
    dead: 0,
    awaitingApproval: 0,
    denied: 0,
  };
  const ingested = { accepted: 0, duplicates: 0, rejected: 0 };
  const outcomes: EventOutcomeRecord[] = [];
  let approvalId: string | null = null;

  const audit = async (
    category: 'decision' | 'denied' | 'error',
    action: string,
    result: 'success' | 'failure' | 'denied',
    payload: Record<string, unknown>,
  ): Promise<void> => {
    try {
      await ctx.audit.append({
        category,
        action,
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_event',
        instanceId,
        result,
        payload,
      });
    } catch (err) {
      // 审计失败不能改变「事件已处理完」的事实
      console.warn('[shape/d] audit failed:', messageOf(err));
    }
  };

  const bump = async (
    eventKey: string,
    delta: Partial<Pick<typeof counters, 'consumed' | 'duplicates' | 'skipped' | 'failed' | 'dead'>>,
    watermarkAt: string | null,
    lastEventId: string | null,
  ): Promise<void> => {
    await queryDb(
      `INSERT INTO shape_d_subscriptions
         (id, tenant_id, scenario_key, event_key, consumed_count, duplicate_count, skipped_count,
          failed_count, dead_count, watermark_at, last_event_id, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11,NOW())
       ON CONFLICT (tenant_id, scenario_key, event_key) DO UPDATE
         SET consumed_count = shape_d_subscriptions.consumed_count + EXCLUDED.consumed_count,
             duplicate_count = shape_d_subscriptions.duplicate_count + EXCLUDED.duplicate_count,
             skipped_count = shape_d_subscriptions.skipped_count + EXCLUDED.skipped_count,
             failed_count = shape_d_subscriptions.failed_count + EXCLUDED.failed_count,
             dead_count = shape_d_subscriptions.dead_count + EXCLUDED.dead_count,
             watermark_at = GREATEST(shape_d_subscriptions.watermark_at, EXCLUDED.watermark_at),
             last_event_id = COALESCE(EXCLUDED.last_event_id, shape_d_subscriptions.last_event_id),
             updated_at = NOW()`,
      [
        newId('sds'),
        ctx.tenantId,
        ctx.scenarioKey,
        eventKey,
        delta.consumed ?? 0,
        delta.duplicates ?? 0,
        delta.skipped ?? 0,
        delta.failed ?? 0,
        delta.dead ?? 0,
        watermarkAt,
        lastEventId,
      ],
    );
  };

  const mark = async (
    id: string,
    status: EventStatus,
    extra: { error?: string | null; result?: unknown } = {},
  ): Promise<void> => {
    await queryDb(
      `UPDATE kernel_events
       SET status = $2,
           last_error = $3,
           result = $4::jsonb,
           consumed_at = CASE WHEN $2 IN ('consumed','skipped','dead','awaiting_approval')
                              THEN NOW() ELSE NULL END,
           updated_at = NOW()
       WHERE id = $1`,
      [id, status, extra.error ?? null, extra.result === undefined ? null : JSON.stringify(extra.result)],
    );
  };

  // ---------- 1. 落库（幂等键去重） ----------
  for (const envelope of asEvents(input)) {
    const eventKey = typeof envelope.eventKey === 'string' ? envelope.eventKey : '';
    const idempotencyKey = typeof envelope.idempotencyKey === 'string' ? envelope.idempotencyKey : '';
    const rawPayload = envelope.payload;
    const payload =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};
    const declared = subscriptions.has(eventKey);

    if (!eventKey || !idempotencyKey || !declared) {
      ingested.rejected += 1;
      await audit('denied', 'shape_d.event_rejected', 'denied', {
        event_key: eventKey || null,
        idempotency_key: idempotencyKey || null,
        reason: !eventKey
          ? 'MISSING_EVENT_KEY'
          : !idempotencyKey
            ? 'MISSING_IDEMPOTENCY_KEY'
            : 'EVENT_NOT_SUBSCRIBED',
        declared_subscriptions: spec.subscriptions,
        effective_subscriptions: subscriptionKeys,
      });
      continue;
    }

    const eventTime = envelope.eventTime ? new Date(envelope.eventTime) : new Date();
    const inserted = await queryDb<{ id: string }>(
      `INSERT INTO kernel_events
         (id, tenant_id, scenario_key, event_key, idempotency_key, event_time, payload,
          status, instance_id, max_attempts)
       VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7::jsonb,'pending',$8,$9)
       ON CONFLICT (tenant_id, scenario_key, event_key, idempotency_key) DO NOTHING
       RETURNING id`,
      [
        newId('evt'),
        ctx.tenantId,
        ctx.scenarioKey,
        eventKey,
        idempotencyKey,
        Number.isNaN(eventTime.getTime()) ? new Date().toISOString() : eventTime.toISOString(),
        JSON.stringify(payload),
        instanceId,
        budget.maxAttempts,
      ],
    );

    if (inserted.rows.length === 0) {
      // 幂等键命中：只记重复，不产生动作
      ingested.duplicates += 1;
      counters.duplicates += 1;
      const existing = await queryDb<{ id: string }>(
        `SELECT id FROM kernel_events
         WHERE tenant_id = $4 AND scenario_key = $1 AND event_key = $2 AND idempotency_key = $3 LIMIT 1`,
        [ctx.scenarioKey, eventKey, idempotencyKey, ctx.tenantId],
      );
      await bump(eventKey, { duplicates: 1 }, null, null);
      await audit('decision', 'shape_d.event_duplicate', 'success', {
        event_key: eventKey,
        idempotency_key: idempotencyKey,
        existing_event_id: existing.rows[0]?.id ?? null,
      });
      await ctx.trace.event('event_duplicate', 'shape_d.duplicate', {
        event_key: eventKey,
        idempotency_key: idempotencyKey,
      });
      continue;
    }

    ingested.accepted += 1;
    await ctx.trace.event('event_accepted', 'shape_d.accepted', {
      event_id: inserted.rows[0].id,
      event_key: eventKey,
      idempotency_key: idempotencyKey,
    });
  }

  // ---------- 2. 读取订阅水位 ----------
  const subRows = await queryDb<SubscriptionRow>(
    `SELECT event_key, watermark_at FROM shape_d_subscriptions
     WHERE tenant_id = $3 AND scenario_key = $1 AND event_key = ANY($2::text[])`,
    [ctx.scenarioKey, subscriptionKeys, ctx.tenantId],
  );
  const watermarks = new Map<string, string | null>(
    subRows.rows.map((row) => [row.event_key, row.watermark_at ? toIso(row.watermark_at) : null]),
  );

  // ---------- 3. 有界消费 ----------
  let budgetStop: 'event_limit' | 'timeout' | null = null;
  let processed = 0;

  for (;;) {
    if (processed >= budget.maxEvents) {
      budgetStop = 'event_limit';
      break;
    }
    if (Date.now() - startedAt >= budget.maxDurationMs) {
      budgetStop = 'timeout';
      break;
    }

    // 并发闸门：同一事件只会被一个消费者 claimed
    let claimed: EventRow | null = null;
    for (const key of subscriptionKeys) {
      const { rows } = await queryDb<EventRow>(
        `UPDATE kernel_events
         SET status = 'claimed', consumed_by_instance_id = $3,
             claimed_at = NOW(), attempts = attempts + 1, updated_at = NOW()
         WHERE id = (
           SELECT id FROM kernel_events
           WHERE tenant_id = $4 AND scenario_key = $1 AND event_key = $2 AND status = 'pending'
           ORDER BY event_time ASC, created_at ASC
           LIMIT 1 FOR UPDATE SKIP LOCKED
         )
         RETURNING id, event_key, idempotency_key, event_time, payload, attempts, max_attempts`,
        [ctx.scenarioKey, key, instanceId, ctx.tenantId],
      );
      if (rows[0]) {
        claimed = rows[0];
        break;
      }
    }
    if (!claimed) break;
    processed += 1;

    const eventKey = claimed.event_key;
    const eventTimeIso = toIso(claimed.event_time);
    const watermark = watermarks.get(eventKey) ?? null;
    const event: KernelEventRecord = {
      id: claimed.id,
      eventKey,
      idempotencyKey: claimed.idempotency_key,
      eventTime: eventTimeIso,
      payload: claimed.payload ?? {},
      attempts: Number(claimed.attempts),
      maxAttempts: Number(claimed.max_attempts),
    };

    // 乱序：早于水位 → skipped，不产生动作
    if (isStaleEvent(eventTimeIso, watermark)) {
      await mark(event.id, 'skipped', { error: 'STALE_EVENT' });
      counters.skipped += 1;
      await bump(eventKey, { skipped: 1 }, null, null);
      await audit('decision', 'shape_d.event_skipped', 'success', {
        event_id: event.id,
        event_key: eventKey,
        reason: 'STALE_EVENT',
        event_time: eventTimeIso,
        watermark_at: watermark,
      });
      await ctx.trace.event('event_skipped', 'shape_d.skipped', {
        event_id: event.id,
        event_key: eventKey,
        reason: 'STALE_EVENT',
      });
      outcomes.push({
        id: event.id,
        eventKey,
        idempotencyKey: event.idempotencyKey,
        status: 'skipped',
        attempts: event.attempts,
        error: 'STALE_EVENT',
      });
      continue;
    }

    const failEvent = async (reason: string): Promise<void> => {
      const exhausted = event.attempts >= event.maxAttempts;
      await mark(event.id, exhausted ? 'dead' : 'pending', { error: reason });
      counters.failed += 1;
      if (exhausted) counters.dead += 1;
      await bump(eventKey, { failed: 1, dead: exhausted ? 1 : 0 }, null, null);
      await audit('error', 'shape_d.event_failed', 'failure', {
        event_id: event.id,
        event_key: eventKey,
        attempts: event.attempts,
        max_attempts: event.maxAttempts,
        exhausted,
        reason,
      });
      await ctx.trace.event('event_failed', 'shape_d.failed', {
        event_id: event.id,
        event_key: eventKey,
        attempts: event.attempts,
        exhausted,
        reason,
      });
      outcomes.push({
        id: event.id,
        eventKey,
        idempotencyKey: event.idempotencyKey,
        status: exhausted ? 'dead' : 'pending',
        attempts: event.attempts,
        error: reason,
      });
    };

    let intent: EventReactionIntent;
    try {
      intent = await spec.react(ctx, { event });
    } catch (err) {
      await failEvent(messageOf(err));
      continue;
    }

    if (intent.action === 'skip') {
      await mark(event.id, 'skipped', { error: intent.reason });
      counters.skipped += 1;
      await bump(eventKey, { skipped: 1 }, null, null);
      await audit('decision', 'shape_d.event_skipped', 'success', {
        event_id: event.id,
        event_key: eventKey,
        reason: intent.reason,
      });
      await ctx.trace.event('event_skipped', 'shape_d.skipped', {
        event_id: event.id,
        event_key: eventKey,
        reason: intent.reason,
      });
      outcomes.push({
        id: event.id,
        eventKey,
        idempotencyKey: event.idempotencyKey,
        status: 'skipped',
        attempts: event.attempts,
        error: intent.reason,
      });
      continue;
    }

    if (intent.action === 'fail') {
      await failEvent(intent.reason);
      continue;
    }

    // 审批闸门：需要审批的动作，没有「已获批」的审批单就不能执行
    if (intent.requiresApproval) {
      if (intent.approvalId) {
        const approval = await ctx.approval.get(intent.approvalId);
        if (!approval || approval.status !== 'approved') {
          const reason = !approval ? 'APPROVAL_NOT_FOUND' : `APPROVAL_${approval.status.toUpperCase()}`;
          await mark(event.id, 'dead', { error: reason });
          counters.denied += 1;
          counters.dead += 1;
          await bump(eventKey, { failed: 1, dead: 1 }, null, null);
          await audit('denied', 'shape_d.event_denied', 'denied', {
            event_id: event.id,
            event_key: eventKey,
            action: intent.name,
            approval_id: intent.approvalId,
            approval_status: approval?.status ?? null,
            reason,
          });
          await ctx.trace.event('event_denied', 'shape_d.denied', {
            event_id: event.id,
            event_key: eventKey,
            action: intent.name,
            reason,
          });
          outcomes.push({
            id: event.id,
            eventKey,
            idempotencyKey: event.idempotencyKey,
            status: 'dead',
            attempts: event.attempts,
            error: reason,
          });
          continue;
        }
      } else {
        // 打开审批单，事件停在 awaiting_approval，等人工决定后再重投
        try {
          const approval = await ctx.approval.open({
            instanceId,
            stepId: spec.stepId,
            runId: `sdr_${instanceId}`,
            nodeId: `event-${event.id}`,
            prompt: intent.prompt,
            payload: {
              step_id: spec.stepId,
              event_id: event.id,
              event_key: eventKey,
              action: intent.name,
            },
            assigneeRule: intent.assigneeRule ?? 'org_manager',
            timeoutSeconds: intent.timeoutSeconds,
            timeoutAction: intent.timeoutAction,
          });
          approvalId = approval.id;
          await mark(event.id, 'awaiting_approval', { error: 'APPROVAL_REQUIRED' });
          counters.awaitingApproval += 1;
          await audit('decision', 'shape_d.approval_required', 'success', {
            event_id: event.id,
            event_key: eventKey,
            action: intent.name,
            approval_id: approval.id,
          });
          await ctx.trace.event('approval_opened', 'shape_d.waiting_approval', {
            event_id: event.id,
            approval_id: approval.id,
          });
          outcomes.push({
            id: event.id,
            eventKey,
            idempotencyKey: event.idempotencyKey,
            status: 'awaiting_approval',
            attempts: event.attempts,
            error: 'APPROVAL_REQUIRED',
          });
        } catch (err) {
          await failEvent(messageOf(err));
        }
        continue;
      }
    }

    // 执行动作
    let output: unknown = null;
    try {
      output = spec.apply
        ? await spec.apply(ctx, { event, intent })
        : { action: intent.name, applied: false };
    } catch (err) {
      await failEvent(messageOf(err));
      continue;
    }

    await mark(event.id, 'consumed', { result: output ?? null });
    counters.consumed += 1;
    const nextWatermark = eventTimeIso;
    watermarks.set(eventKey, nextWatermark);
    await bump(eventKey, { consumed: 1 }, nextWatermark, event.id);
    await audit('decision', 'shape_d.event_consumed', 'success', {
      event_id: event.id,
      event_key: eventKey,
      action: intent.name,
      attempts: event.attempts,
      output_digest: sha256(stableStringify(output ?? null)),
    });
    await ctx.trace.event('event_consumed', 'shape_d.consumed', {
      event_id: event.id,
      event_key: eventKey,
      action: intent.name,
    });
    outcomes.push({
      id: event.id,
      eventKey,
      idempotencyKey: event.idempotencyKey,
      status: 'consumed',
      attempts: event.attempts,
      error: null,
    });
  }

  // ---------- 4. 收敛 ----------
  // 死信优先于普通拒绝：审批闸门拒绝会让事件直接进 dead，
  // 终止原因要体现为死信（可重投/告警），不能被同一个事件的 denied 计数盖掉。
  const stopReason: EventReactorResult['stopReason'] =
    budgetStop ??
    (counters.dead > 0
      ? 'dead_letter'
      : counters.denied > 0
        ? 'denied'
        : counters.awaitingApproval > 0
          ? 'approval_pending'
          : 'completed');
  const status = reactorStatus(stopReason, counters);
  const durationMs = Date.now() - startedAt;

  // 统一计量：事件消费数由形态 runner 记账（场景不得自行计数）
  if (counters.consumed > 0) {
    try {
      await ctx.meter.record('event_consumptions', counters.consumed);
    } catch (err) {
      console.warn('[shape/d] meter record failed:', messageOf(err));
    }
  }

  await audit('decision', 'shape_d.reactor_stopped', 'success', {
    status,
    stop_reason: stopReason,
    ingested,
    ...counters,
    processed,
    approval_id: approvalId,
    duration_ms: durationMs,
  });
  await ctx.trace.event('reactor_stopped', 'shape_d.stopped', {
    status,
    stop_reason: stopReason,
    ingested,
    ...counters,
    processed,
    duration_ms: durationMs,
  });

  return {
    status,
    stopReason,
    durationMs,
    ingested,
    consumed: counters.consumed,
    duplicates: counters.duplicates,
    skipped: counters.skipped,
    failed: counters.failed,
    dead: counters.dead,
    awaitingApproval: counters.awaitingApproval,
    approvalId,
    events: outcomes,
  };
}
