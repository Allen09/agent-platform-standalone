import { randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { runEventReactor } from '@/shapes/d-event-reactor';
import type { EventReactionIntent } from '@/shapes/d-event-reactor/contracts';

const STEP_EVENT_REACTOR = 'event_reactor';
export const EXPENSE_EVENT_KEY = 'invoice.received';
/** 不超过 1000 元的发票由事件驱动自动建单，超过则必须走审批 */
const AUTO_CREATE_LIMIT_CENTS = 100_000;

/**
 * 形态 D 在报销场景的落地：外部「发票已收」事件驱动建单。
 *
 * 事件本身不带任何执行语义，幂等/乱序/重试/审批闸门全部由内核形态 D 负责；
 * 这里只决定「这张票该自动建单、还是必须人工批准、还是根本不合法」。
 */
export async function onEventReactor(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '事件驱动入口必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const instance = await ctx.instances.get(instanceId);

  const result = await runEventReactor(
    ctx,
    {
      stepId: STEP_EVENT_REACTOR,
      subscriptions: [EXPENSE_EVENT_KEY],
      maxEvents: 8,
      maxDurationMs: 15_000,
      maxAttempts: 2,
      react: async (_ctx, { event }): Promise<EventReactionIntent> => {
        const amountCents = Number(event.payload.amount_cents);
        const invoiceNo = String(event.payload.invoice_no ?? '').trim();
        const approvalId = event.payload.approval_id
          ? String(event.payload.approval_id)
          : undefined;

        if (!invoiceNo || !Number.isFinite(amountCents) || amountCents <= 0) {
          // 业务上不成立的事件：不重试（重试只会放大无效负载）
          return { action: 'skip', reason: 'INVALID_INVOICE_EVENT' };
        }

        if (approvalId || amountCents > AUTO_CREATE_LIMIT_CENTS) {
          // 超标或显式带审批单：必须先有「已获批」的审批才能落单
          return {
            action: 'apply',
            name: 'expense.event_manual_create',
            requiresApproval: true,
            approvalId,
            prompt: `发票 ${invoiceNo} 金额 ${amountCents} 分，超过自动建单阈值，请审批`,
            assigneeRule: 'org_manager',
            timeoutSeconds: 172_800,
            timeoutAction: 'reject',
          };
        }

        return { action: 'apply', name: 'expense.event_auto_create' };
      },
      apply: async (_ctx, { event, intent }) => {
        const amountCents = Number(event.payload.amount_cents);
        const invoiceNo = String(event.payload.invoice_no ?? '').trim();
        const category = event.payload.category ? String(event.payload.category) : null;
        const approvalId =
          typeof intent.approvalId === 'string' && intent.approvalId ? intent.approvalId : null;
        const claimId = `exp_${randomUUID()}`;
        const status = approvalId ? 'pending_manager' : 'approved';
        const preReview = {
          mode: 'event',
          event_id: event.id,
          event_key: event.eventKey,
          idempotency_key: event.idempotencyKey,
          action: intent.name,
          approval_id: approvalId,
          decided_at: new Date().toISOString(),
        };

        await queryDb(
          `INSERT INTO scn_expense_reimburse_claims
             (id, instance_id, tenant_id, employee_user_id, org_unit_id, amount_cents, currency,
              category, invoice_no, status, policy_decision, pre_review)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb)`,
          [
            claimId,
            instanceId,
            ctx.tenantId,
            ctx.actor.id,
            instance?.orgUnitId ?? null,
            amountCents,
            String(event.payload.currency ?? 'CNY'),
            category,
            invoiceNo,
            status,
            JSON.stringify({ source: 'event', event_id: event.id, action: intent.name }),
            JSON.stringify(preReview),
          ],
        );

        await ctx.authz.registerResource({
          type: 'expense_claim',
          id: claimId,
          ownerUserId: ctx.actor.id,
          orgUnitId: instance?.orgUnitId ?? null,
        });

        await ctx.audit.append({
          category: 'created',
          action: 'expense.claim.created',
          actor: { id: ctx.actor.id, role: ctx.actor.role },
          resourceType: 'expense_claim',
          resourceId: claimId,
          instanceId,
          result: 'success',
          payload: {
            amount_cents: amountCents,
            currency: String(event.payload.currency ?? 'CNY'),
            category,
            invoice_no: invoiceNo,
            source: 'event',
            event_id: event.id,
            action: intent.name,
            status,
          },
        });

        return { claim_id: claimId, status, event_id: event.id, action: intent.name };
      },
    },
    input,
  );

  // 收敛实例状态：事件驱动的结果直接映射到状态机。
  // 有待审批事件时优先保持打开：实例先关掉会把审批单留在无处可回的状态。
  if (result.awaitingApproval > 0) {
    await ctx.instances.transition(instanceId, 'pending_manager', {
      actor: ctx.actor,
      reason: 'event_driven_approval_pending',
      event: 'event_pending',
    });
  } else if (result.status === 'completed') {
    await ctx.instances.transition(instanceId, 'approved', {
      actor: ctx.actor,
      reason: 'event_driven_completed',
      event: 'event_approved',
    });
    await ctx.instances.close(instanceId, 'succeeded');
  } else if (result.status === 'failed') {
    await ctx.instances.transition(instanceId, 'rejected', {
      actor: ctx.actor,
      reason: `event_driven_${result.stopReason}`,
      event: 'event_rejected',
    });
    await ctx.instances.close(instanceId, 'failed');
  } else {
    await ctx.instances.transition(instanceId, 'pending_manager', {
      actor: ctx.actor,
      reason: `event_driven_${result.stopReason}`,
      event: 'event_stopped',
    });
  }

  await ctx.trace.event('state_converged', 'shape_d.converged', {
    status: result.status,
    stop_reason: result.stopReason,
  });

  return {
    status: result.status,
    stop_reason: result.stopReason,
    consumed: result.consumed,
    duplicates: result.duplicates,
    skipped: result.skipped,
    dead: result.dead,
    awaiting_approval: result.awaitingApproval,
    approval_id: result.approvalId,
    ingested: result.ingested,
    duration_ms: result.durationMs,
    events: result.events,
  };
}
