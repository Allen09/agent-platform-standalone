import { randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import type { CompensationHandler, KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';

const STEP_HOLD = 'reimburse_hold';
const STEP_VOUCHER = 'reimburse_voucher';

interface LedgerRow {
  id: string;
  status: string;
  amount_cents: string | number;
}

function ledgerKey(instanceId: string, entryType: string): string {
  return `ledger:${instanceId}:${entryType}`;
}

export async function readLedger(
  ctx: KernelContext,
  instanceId: string,
  entryType: string,
): Promise<LedgerRow | null> {
  const { rows } = await queryDb<LedgerRow>(
    `SELECT id, status, amount_cents FROM scn_expense_reimburse_ledger
     WHERE idempotency_key = $1 AND tenant_id = $2 LIMIT 1`,
    [ledgerKey(instanceId, entryType), ctx.tenantId],
  );
  return rows[0] ?? null;
}

export async function postEntry(
  ctx: KernelContext,
  input: {
    instanceId: string;
    claimId: string;
    entryType: string;
    amountCents: number;
    currency: string;
    payload: Record<string, unknown>;
  },
): Promise<{ id: string; status: string; inserted: boolean }> {
  const idempotencyKey = ledgerKey(input.instanceId, input.entryType);
  const id = `led_${randomUUID()}`;
  const inserted = await queryDb<{ id: string; status: string }>(
    `INSERT INTO scn_expense_reimburse_ledger
       (id, instance_id, tenant_id, claim_id, employee_user_id, entry_type, status, amount_cents, currency,
        idempotency_key, payload)
     VALUES ($1,$2,$3,$4,$5,$6,'posted',$7,$8,$9,$10::jsonb)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id, status`,
    [
      id,
      input.instanceId,
      ctx.tenantId,
      input.claimId,
      ctx.actor.id,
      input.entryType,
      input.amountCents,
      input.currency,
      idempotencyKey,
      JSON.stringify(input.payload),
    ],
  );
  if (inserted.rows[0]) {
    await ctx.audit.append({
      category: 'created',
      action: 'expense.ledger.posted',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_ledger',
      resourceId: inserted.rows[0].id,
      instanceId: input.instanceId,
      payload: { entry_type: input.entryType, amount_cents: input.amountCents, idempotency_key: idempotencyKey },
    });
    return { ...inserted.rows[0], inserted: true };
  }
  const existing = await readLedger(ctx, input.instanceId, input.entryType);
  if (!existing) {
    throw new KernelError('KERNEL_DB_ERROR', `账本写入失败：${input.entryType}`);
  }
  return { id: existing.id, status: existing.status, inserted: false };
}

/** 正向步骤 1：占用预算额度（真实账本行，可回滚） */
export async function onHoldBudget(ctx: KernelContext, input: Record<string, unknown>) {
  if (!ctx.instanceId) throw new KernelError('SHAPE_CONTRACT_VIOLATION', '必须在实例上下文内执行');
  const record = await postEntry(ctx, {
    instanceId: ctx.instanceId,
    claimId: String(input.claim_id ?? ''),
    entryType: 'budget_hold',
    amountCents: Number(input.amount_cents ?? 0),
    currency: String(input.currency ?? 'CNY'),
    payload: { invoice_no: input.invoice_no ?? null, category: input.category ?? null },
  });
  return { ledger_id: record.id, status: record.status, entry_type: 'budget_hold' };
}

/** 正向步骤 2：登记报销凭证（真实账本行，可回滚） */
export async function onPostVoucher(ctx: KernelContext, input: Record<string, unknown>) {
  if (!ctx.instanceId) throw new KernelError('SHAPE_CONTRACT_VIOLATION', '必须在实例上下文内执行');
  const record = await postEntry(ctx, {
    instanceId: ctx.instanceId,
    claimId: String(input.claim_id ?? ''),
    entryType: 'voucher_posted',
    amountCents: Number(input.amount_cents ?? 0),
    currency: String(input.currency ?? 'CNY'),
    payload: { invoice_no: input.invoice_no ?? null, category: input.category ?? null },
  });
  return { ledger_id: record.id, status: record.status, entry_type: 'voucher_posted' };
}

export async function reverseEntry(
  ctx: KernelContext,
  input: {
    instanceId: string;
    entryType: string;
    reversalType: string;
    idempotencyKey: string;
    fail: boolean;
  },
): Promise<{ reversed: boolean; ledger_id: string | null; amount_cents: number }> {
  const source = await readLedger(ctx, input.instanceId, input.entryType);
  if (!source) return { reversed: false, ledger_id: null, amount_cents: 0 };
  if (source.status === 'reverted') {
    return { reversed: true, ledger_id: source.id, amount_cents: Number(source.amount_cents) };
  }
  // 故障注入：证明补偿本身失败会停下来转人工，而不是假装成功
  if (input.fail) {
    throw new Error(`COMPENSATION_HANDLER_FAILED: ${input.reversalType}`);
  }
  const updated = await queryDb<{ id: string; amount_cents: string | number }>(
    `UPDATE scn_expense_reimburse_ledger
     SET status = 'reverted', updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = 'posted'
     RETURNING id, amount_cents`,
    [source.id, ctx.tenantId],
  );
  if (updated.rows[0]) {
    await queryDb(
      `INSERT INTO scn_expense_reimburse_ledger
         (id, instance_id, tenant_id, claim_id, employee_user_id, entry_type, status, amount_cents, currency,
          idempotency_key, reversal_of, payload)
       SELECT $1, instance_id, tenant_id, claim_id, employee_user_id, $2, 'posted', -amount_cents, currency,
              $3, id, $4::jsonb
       FROM scn_expense_reimburse_ledger WHERE id = $5 AND tenant_id = $6
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        `led_${randomUUID()}`,
        input.reversalType,
        `${input.idempotencyKey}:reversal`,
        JSON.stringify({ reason: 'compensation' }),
        source.id,
        ctx.tenantId,
      ],
    );
    await ctx.audit.append({
      category: 'compensated',
      action: 'expense.ledger.reversed',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_ledger',
      resourceId: source.id,
      instanceId: input.instanceId,
      payload: {
        entry_type: input.entryType,
        reversal_type: input.reversalType,
        amount_cents: Number(source.amount_cents),
        idempotency_key: input.idempotencyKey,
      },
    });
  }
  return {
    reversed: true,
    ledger_id: source.id,
    amount_cents: Number(source.amount_cents),
  };
}

/** 反向步骤：释放预算占用（probe 先查真实状态，已回滚则跳过） */
export const undoBudgetHold: CompensationHandler = async (ctx, input) => {
  if (input.phase === 'probe') {
    const source = await readLedger(ctx, input.instanceId, 'budget_hold');
    if (!source || source.status === 'reverted') {
      return { done: true, output: { already_reverted: true, ledger_id: source?.id ?? null } };
    }
    return { done: false, output: { status: source.status, ledger_id: source.id } };
  }
  const fail = input.forwardInput.fail_compensation === true;
  const result = await reverseEntry(ctx, {
    instanceId: input.instanceId,
    entryType: 'budget_hold',
    reversalType: 'budget_hold_reversal',
    idempotencyKey: input.idempotencyKey,
    fail,
  });
  return { done: true, output: result };
};

/** 反向步骤：冲销报销凭证（probe 先查真实状态，已回滚则跳过） */
export const undoVoucherPost: CompensationHandler = async (ctx, input) => {
  if (input.phase === 'probe') {
    const source = await readLedger(ctx, input.instanceId, 'voucher_posted');
    if (!source || source.status === 'reverted') {
      return { done: true, output: { already_reverted: true, ledger_id: source?.id ?? null } };
    }
    return { done: false, output: { status: source.status, ledger_id: source.id } };
  }
  const fail =
    input.forwardInput.fail_compensation === true ||
    input.forwardInput.fail_compensation === 'voucher';
  const result = await reverseEntry(ctx, {
    instanceId: input.instanceId,
    entryType: 'voucher_posted',
    reversalType: 'voucher_reversal',
    idempotencyKey: input.idempotencyKey,
    fail,
  });
  return { done: true, output: result };
};

/**
 * 形态 C 端到端入口：真实可回滚副作用链。
 *
 * 正向：占用预算 → 登记凭证 → 归档（模拟下游服务，可注入失败）。
 * 失败：按正向步骤序反转，先冲销凭证再释放预算；每步幂等 + query-before-compensate。
 * 补偿本身失败：停止并转人工（形态 E 待办），实例停在 compensation_failed，不假装成功。
 */
export async function onCompensationReview(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '补偿入口必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const claimId = `exp_${randomUUID()}`;
  const amountCents = Number(input.amount_cents ?? 0);
  const currency = String(input.currency ?? 'CNY');
  const category = String(input.category ?? 'other');
  const invoiceNo = input.invoice_no ? String(input.invoice_no) : null;
  const failForward = input.fail_forward === true;
  const explicitRollback = input.rollback === true;
  const instance = await ctx.instances.get(instanceId);

  await queryDb(
    `INSERT INTO scn_expense_reimburse_claims
       (id, instance_id, tenant_id, employee_user_id, org_unit_id, amount_cents, currency, category, invoice_no,
        status, policy_decision)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending_manager',$10::jsonb)`,
    [
      claimId,
      instanceId,
      ctx.tenantId,
      ctx.actor.id,
      instance?.orgUnitId ?? null,
      amountCents,
      currency,
      category,
      invoiceNo,
      JSON.stringify({ source: 'compensation_demo', mode: 'compensate' }),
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
    payload: { mode: 'compensate', amount_cents: amountCents, invoice_no: invoiceNo },
  });

  const forwardInput = {
    claim_id: claimId,
    amount_cents: amountCents,
    currency,
    category,
    invoice_no: invoiceNo,
    fail_compensation: input.fail_compensation ?? null,
  };

  // ---------- 正向：两个真实副作用 ----------
  const hold = (await onHoldBudget(ctx, forwardInput)) as Record<string, unknown>;
  const voucher = (await onPostVoucher(ctx, forwardInput)) as Record<string, unknown>;

  const completedForward: Array<{ stepId: string; input?: Record<string, unknown> }> = [
    { stepId: STEP_HOLD, input: forwardInput },
    { stepId: STEP_VOUCHER, input: forwardInput },
  ];

  await ctx.audit.append({
    category: 'state_changed',
    action: 'expense.compensation.forward_completed',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'expense_claim',
    resourceId: claimId,
    instanceId,
    payload: { steps: completedForward.map((step) => step.stepId), hold, voucher },
  });

  let shouldCompensate = false;
  let triggerReason = '';
  if (failForward) {
    shouldCompensate = true;
    triggerReason = 'forward_failed';
    await ctx.audit.append({
      category: 'error',
      action: 'expense.compensation.forward_failed',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_claim',
      resourceId: claimId,
      instanceId,
      result: 'failure',
      payload: { simulated: true, failed_step: 'archive', error: 'ARCHIVE_SERVICE_UNAVAILABLE' },
    });
  } else if (explicitRollback) {
    shouldCompensate = true;
    triggerReason = 'manual_rollback';
  }

  if (!shouldCompensate) {
    await queryDb(
      `UPDATE scn_expense_reimburse_claims SET status = 'approved', updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2`,
      [claimId, ctx.tenantId],
    );
    await ctx.instances.transition(instanceId, 'approved', {
      actor: ctx.actor,
      reason: 'compensation_forward_succeeded',
      event: 'forward_succeeded',
    });
    await ctx.instances.close(instanceId, 'succeeded');
    return {
      mode: 'compensate',
      outcome: 'forward_succeeded',
      claim_id: claimId,
      ledger: { hold, voucher },
    };
  }

  await ctx.instances.transition(instanceId, 'compensating', {
    actor: ctx.actor,
    reason: triggerReason,
    event: 'compensate',
  });
  const compensation = await ctx.compensation.run({
    forwardSteps: completedForward,
    reason: triggerReason,
    trigger: 'on_compensation_review',
    maxAttempts: 2,
  });

  if (compensation.status === 'completed') {
    await queryDb(
      `UPDATE scn_expense_reimburse_claims SET status = 'reverted', updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2`,
      [claimId, ctx.tenantId],
    );
    await ctx.instances.transition(instanceId, 'compensated', {
      actor: ctx.actor,
      reason: 'compensation_completed',
      event: 'compensate_completed',
    });
    await ctx.instances.close(instanceId, 'cancelled');
    return {
      mode: 'compensate',
      outcome: 'compensated',
      claim_id: claimId,
      compensation: {
        id: compensation.id,
        status: compensation.status,
        stop_reason: compensation.stopReason,
        steps: compensation.steps.map((step) => ({
          forward_step_id: step.forwardStepId,
          status: step.status,
          attempts: step.attempts,
          idempotency_key: step.idempotencyKey,
        })),
      },
    };
  }

  // 补偿失败：不关实例（有待人工处理的待办），状态停在 compensation_failed
  await queryDb(
    `UPDATE scn_expense_reimburse_claims SET status = 'compensation_failed', updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2`,
    [claimId, ctx.tenantId],
  );
  await ctx.instances.transition(instanceId, 'compensation_failed', {
    actor: ctx.actor,
    reason: `compensation_${compensation.stopReason}`,
    event: 'compensate_failed',
  });
  return {
    mode: 'compensate',
    outcome: 'compensation_failed',
    claim_id: claimId,
    approval_id: compensation.approvalId,
    error: compensation.error,
    compensation: {
      id: compensation.id,
      status: compensation.status,
      stop_reason: compensation.stopReason,
      steps: compensation.steps.map((step) => ({
        forward_step_id: step.forwardStepId,
        status: step.status,
        attempts: step.attempts,
        error: step.error,
        idempotency_key: step.idempotencyKey,
      })),
    },
  };
}
