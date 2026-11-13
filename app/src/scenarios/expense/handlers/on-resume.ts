import { queryDb } from '@/lib/db';
import type {
  CheckpointRecord,
  CompensationHandler,
  InstanceRecord,
  KernelContext,
} from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';

/**
 * 断点续跑演示（P1-6）：三步长事务，第二步产生副作用后「崩溃」，
 * 真实重启后从 checkpoint 继续，不重跑已完成步骤、不重复产生外部副作用。
 *
 * 结构：
 *   resume_hold   → 占用额度（真实账本行）
 *   resume_probe  → 写第二笔账本行 → 若 input.crash_after === true 抛 Crashed
 *   resume_voucher→ 恢复后继续执行的第三步（写凭证行）
 *
 * 每个 handler 都调用 ctx.checkpoints.recordSideEffect 登记副作用业务键，
 * 恢复钩子据此「先查真实状态，再决定继续还是补偿」。
 */
const STEP_HOLD = 'resume_hold';
const STEP_PROBE = 'resume_probe';
const STEP_VOUCHER = 'resume_voucher';

function claimIdOf(instanceId: string): string {
  return `exp_resume_${instanceId}`;
}

/** 断点演示的账本行（entry_type 前缀 resume 与既有 compensation 演示区分） */
async function resumeLedgerRow(
  ctx: KernelContext,
  instanceId: string,
  entryType: string,
): Promise<{ id: string; status: string } | null> {
  const { rows } = await queryDb<{ id: string; status: string }>(
    `SELECT id, status FROM scn_expense_reimburse_ledger
     WHERE idempotency_key = $1 AND tenant_id = $2 LIMIT 1`,
    [`resume:${instanceId}:${entryType}`, ctx.tenantId],
  );
  return rows[0] ?? null;
}

async function resumePost(
  ctx: KernelContext,
  instanceId: string,
  entryType: string,
  amountCents: number,
): Promise<{ id: string; status: string; inserted: boolean }> {
  const idempotencyKey = `resume:${instanceId}:${entryType}`;
  const claimId = claimIdOf(instanceId);
  const inserted = await queryDb<{ id: string; status: string }>(
    `INSERT INTO scn_expense_reimburse_ledger
       (id, instance_id, tenant_id, claim_id, employee_user_id, entry_type, status, amount_cents, currency,
        idempotency_key, payload)
     VALUES ($1,$2,$3,$4,$5,$6,'posted',$7,'CNY',$8,$9::jsonb)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id, status`,
    [
      `led_resume_${instanceId}_${entryType}`,
      instanceId,
      ctx.tenantId,
      claimId,
      ctx.actor.id,
      `resume_${entryType}`,
      amountCents,
      idempotencyKey,
      JSON.stringify({ source: 'checkpoint_demo', step: entryType }),
    ],
  );
  if (inserted.rows[0]) {
    await ctx.audit.append({
      category: 'created',
      action: 'expense.ledger.posted',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_ledger',
      resourceId: inserted.rows[0].id,
      instanceId,
      payload: { entry_type: `resume_${entryType}`, amount_cents: amountCents, idempotency_key: idempotencyKey },
    });
    return { ...inserted.rows[0], inserted: true };
  }
  const existing = await resumeLedgerRow(ctx, instanceId, entryType);
  if (!existing) {
    throw new KernelError('KERNEL_DB_ERROR', `断点演示账本写入失败：${entryType}`);
  }
  return { id: existing.id, status: existing.status, inserted: false };
}

/** 步骤 1：占用额度 */
export async function onResumeHold(ctx: KernelContext, input: Record<string, unknown>) {
  if (!ctx.instanceId) throw new KernelError('SHAPE_CONTRACT_VIOLATION', '必须在实例上下文内执行');
  const record = await resumePost(ctx, ctx.instanceId, 'budget_hold', Number(input.amount_cents ?? 0));
  await ctx.checkpoints.recordSideEffect({
    stepId: STEP_HOLD,
    effect: 'ledger',
    key: `resume:${ctx.instanceId}:budget_hold`,
  });
  return { ledger_id: record.id, status: record.status, entry_type: 'resume_budget_hold' };
}

/** 步骤 2：写第二笔账本行，然后按输入模拟崩溃 */
export async function onResumeProbe(ctx: KernelContext, input: Record<string, unknown>) {
  if (!ctx.instanceId) throw new KernelError('SHAPE_CONTRACT_VIOLATION', '必须在实例上下文内执行');
  const record = await resumePost(ctx, ctx.instanceId, 'probe_write', Number(input.amount_cents ?? 0));
  await ctx.checkpoints.recordSideEffect({
    stepId: STEP_PROBE,
    effect: 'ledger',
    key: `resume:${ctx.instanceId}:probe_write`,
  });
  if (input.crash_after === true) {
    // 故障注入：只允许在显式开启的演示环境里模拟进程崩溃（真实重启验证断点续跑）
    if (process.env.KERNEL_FAULT_INJECT === '1') {
      process.exit(137);
    }
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '崩溃演示未启用：需要 KERNEL_FAULT_INJECT=1');
  }
  return { ledger_id: record.id, status: record.status, entry_type: 'resume_probe_write' };
}

/** 步骤 3：登记凭证（恢复后继续执行） */
export async function onResumeVoucher(ctx: KernelContext, input: Record<string, unknown>) {
  if (!ctx.instanceId) throw new KernelError('SHAPE_CONTRACT_VIOLATION', '必须在实例上下文内执行');
  const record = await resumePost(ctx, ctx.instanceId, 'voucher', Number(input.amount_cents ?? 0));
  await ctx.checkpoints.recordSideEffect({
    stepId: STEP_VOUCHER,
    effect: 'ledger',
    key: `resume:${ctx.instanceId}:voucher`,
  });
  return { ledger_id: record.id, status: record.status, entry_type: 'resume_voucher' };
}

/** 反向：释放断点演示的占用 / 冲销凭证（probe 先查真实状态） */
async function resumeUndo(
  ctx: KernelContext,
  instanceId: string,
  entryType: string,
  reversalType: string,
): Promise<{ reversed: boolean; ledger_id: string | null }> {
  const source = await resumeLedgerRow(ctx, instanceId, entryType);
  if (!source || source.status === 'reverted') {
    return { reversed: true, ledger_id: source?.id ?? null };
  }
  const updated = await queryDb<{ id: string }>(
    `UPDATE scn_expense_reimburse_ledger SET status = 'reverted', updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = 'posted' RETURNING id`,
    [source.id, ctx.tenantId],
  );
  if (updated.rows[0]) {
    await ctx.audit.append({
      category: 'compensated',
      action: 'expense.ledger.reversed',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_ledger',
      resourceId: source.id,
      instanceId,
      payload: { entry_type: entryType, reversal_type: reversalType, idempotency_key: `resume:${instanceId}:${entryType}` },
    });
  }
  return { reversed: true, ledger_id: source.id };
}

/**
 * 断点恢复钩子（manifest.flows[resume_demo].resume）。
 *
 * 内核在恢复前调用：这里「先查询真实状态」，把已产生副作用的步骤标记完成，
 * 再决定继续还是补偿：
 *   - request.rollback === true → 走补偿（调用形态 C 补偿处理器，从 checkpoints 取出正向步序）；
 *   - 否则 → 标记真实存在的副作用后返回 { action: 'continue' }。
 */
export async function onResumeDemo(
  ctx: KernelContext,
  rawInput: Record<string, unknown>,
): Promise<unknown> {
  const input = rawInput as unknown as {
    checkpoint: CheckpointRecord;
    instance: InstanceRecord;
    request: Record<string, unknown>;
  };
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '恢复钩子必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const checkpoint = input.checkpoint;
  const runId = checkpoint.runId;
  const stepIndexById: Record<string, number> = {
    [STEP_HOLD]: 1,
    [STEP_PROBE]: 2,
    [STEP_VOUCHER]: 3,
  };

  // 逐个核对副作用业务键的真实状态：已存在的标记完成（不重跑），不存在的保持待执行
  const effects = checkpoint.sideEffects;
  for (const effect of effects) {
    const entryType = effect.key ? String(effect.key).split(':').pop() ?? '' : '';
    const existing = entryType ? await resumeLedgerRow(ctx, instanceId, entryType) : null;
    if (existing) {
      await ctx.checkpoints.markStepCompleted({
        runId,
        stepId: effect.stepId,
        stepIndex: stepIndexById[effect.stepId] ?? checkpoint.stepIndex,
        effect: effect.effect,
        key: effect.key,
      });
    }
  }

  await ctx.audit.append({
    category: 'manual_intervention',
    action: 'checkpoint.probed',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'kernel_checkpoint',
    resourceId: checkpoint.id,
    instanceId,
    payload: {
      scenario_key: 'expense.reimburse',
      run_id: runId,
      side_effects: effects,
      request: input.request,
    },
  });

  if (input.request.rollback === true) {
    // 与形态 C 补偿衔接：真实副作用确实存在时走补偿，其余留 pending
    await ctx.instances.transition(instanceId, 'compensating', {
      actor: ctx.actor,
      reason: 'resume_rollback',
      event: 'compensate',
    });
    const forward = checkpoint.sideEffects.map((effect) => ({ stepId: effect.stepId }));
    const compensation = await ctx.compensation.run({
      forwardSteps: forward,
      reason: 'resume_rollback',
      trigger: 'resume_hook',
      maxAttempts: 2,
    });
    if (compensation.status === 'completed') {
      await ctx.instances.transition(instanceId, 'compensated', {
        actor: ctx.actor,
        reason: 'resume_rollback_completed',
        event: 'compensate_completed',
      });
      await ctx.instances.close(instanceId, 'cancelled');
      return {
        action: 'compensated',
        compensation: { id: compensation.id, status: compensation.status, steps: compensation.steps.length },
      };
    }
    await ctx.instances.transition(instanceId, 'compensation_failed', {
      actor: ctx.actor,
      reason: 'resume_rollback_failed',
      event: 'compensate_failed',
    });
    return { action: 'compensation_failed', compensation_id: compensation.id, error: compensation.error };
  }

  return { action: 'continue' };
}

/**
 * 断点演示流程收尾：恢复后执行完毕，把实例推进到 approved。
 * 步骤索引从 checkpoint 恢复（resume_probe 可能已完成），已完成副作用不会重跑。
 */
export async function onResumeDemoFinalize(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  const instanceId = ctx.instanceId;
  if (!instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '断点流程收尾必须在实例上下文内执行');
  }
  await ctx.instances.transition(instanceId, 'approved', {
    actor: ctx.actor,
    reason: 'resume_completed',
    event: 'resume_completed',
  });
  await ctx.instances.close(instanceId, 'succeeded');
  return { status: 'approved', claim_id: claimIdOf(instanceId), resumed: true };
}

/** 断点演示三个正向步的反向补偿：probe 阶段先查真实状态，已回滚直接跳过 */
function makeUndo(step: string, entryType: string): CompensationHandler {
  return async (ctx, input) => {
    if (input.phase === 'probe') {
      const source = await resumeLedgerRow(ctx, input.instanceId, entryType);
      if (!source || source.status === 'reverted') {
        return { done: true, output: { already_reverted: true, ledger_id: source?.id ?? null } };
      }
      return { done: false, output: { status: source.status, ledger_id: source.id } };
    }
    const result = await resumeUndo(ctx, input.instanceId, entryType, `${step}_reversal`);
    return { done: true, output: result };
  };
}

export const undoResumeHold = makeUndo(STEP_HOLD, 'budget_hold');
export const undoResumeProbe = makeUndo(STEP_PROBE, 'probe_write');
export const undoResumeVoucher = makeUndo(STEP_VOUCHER, 'voucher');
