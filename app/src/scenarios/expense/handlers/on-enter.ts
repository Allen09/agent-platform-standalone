import { randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import type { KernelContext, PolicyResult } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import type { DeterministicStepResult } from '@/shapes/a-deterministic/contracts';
import { claimIdsForGroup, newClaimGroupId, normalizeExpenseItems } from '../split';

const POLICY_KEY = 'expense.rules';
const POLICY_VERSION = 1;

/** 流程 finalize 的入参：{ input, outputs } */
interface FlowFinalizeInput {
  input?: Record<string, unknown>;
  outputs?: unknown[];
}

function fillOutputOf(value: FlowFinalizeInput): DeterministicStepResult {
  const first = Array.isArray(value.outputs) ? value.outputs[0] : undefined;
  if (first && typeof first === 'object') return first as DeterministicStepResult;
  return { runId: '', status: 'failed', error: '形态 A 未返回执行结果' };
}

/**
 * 默认流程的业务准备（manifest.flows[default].steps[0].prepare）。
 *
 * 只做业务：算金额、过策略、落 scn_ 表、登记归属，并把交给形态 A 的输入准备好。
 * 不关心「审批怎么存、超时怎么处理、运行怎么恢复」——那是内核与形态的事。
 * 策略拒绝时用 `stop_flow` 短路，内核立即收敛，不再执行后续形态步骤。
 */
export async function onEnter(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '场景入口必须在实例上下文内执行');
  }

  // 多明细：一次行程的 N 张票拆成 N 笔单据，审批按组总额判定
  const plan = normalizeExpenseItems(input);
  const amountCents = plan.totalCents;
  const currency = String(input.currency ?? 'CNY');
  const category = plan.category;
  const invoiceNo = plan.multi ? null : plan.items[0].invoiceNo;
  // 非 admin 只能给自己提单，避免通过 employee_user_id 冒名
  const employeeUserId =
    ctx.actor.role === 'admin'
      ? String(input.employee_user_id ?? ctx.actor.id)
      : ctx.actor.id;
  const instance = await ctx.instances.get(ctx.instanceId);
  const orgUnitId = instance?.orgUnitId ?? null;

  // 预扣配额：超额直接 429，不做「先跑再扣」
  const reservation = await ctx.quota.reserve({ metric: 'runs', amount: 1 });

  let policy: PolicyResult;
  try {
    policy = await ctx.policy.evaluate(POLICY_KEY, POLICY_VERSION, {
      amount_cents: amountCents,
      currency,
      category,
      invoice_no: invoiceNo,
    });
  } catch (err) {
    await ctx.quota.release(reservation);
    throw err;
  }

  const claimGroup = plan.multi ? newClaimGroupId() : null;
  const claimIds = claimGroup
    ? claimIdsForGroup(claimGroup, plan.items.length)
    : [`exp_${randomUUID()}`];
  const initialStatus = policy.decision === 'reject' ? 'rejected' : 'pending_manager';

  for (let index = 0; index < plan.items.length; index += 1) {
    const item = plan.items[index];
    await queryDb(
      `INSERT INTO scn_expense_reimburse_claims
         (id, instance_id, tenant_id, employee_user_id, org_unit_id, amount_cents, currency, category,
          invoice_no, status, policy_decision, claim_group, item_index, item_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)`,
      [
        claimIds[index],
        ctx.instanceId,
        ctx.tenantId,
        employeeUserId,
        orgUnitId,
        item.amountCents,
        currency,
        item.category,
        item.invoiceNo,
        initialStatus,
        JSON.stringify(policy),
        claimGroup,
        claimGroup ? index + 1 : null,
        claimGroup ? plan.items.length : null,
      ],
    );
    // 内核不读业务表：归属由场景逐单登记
    await ctx.authz.registerResource({
      type: 'expense_claim',
      id: claimIds[index],
      ownerUserId: employeeUserId,
      orgUnitId,
    });
  }
  const claimId = claimIds[0];

  // 能力验证用故障注入（与 fail_forward / fail_compensation 同类模拟开关）：
  // 单据已落库后抛出，用于验证「失败 → 按 manifest.safe_revert 回到安全值」的内核链路。
  if (input.simulate_failure === 'after_claim') {
    throw new KernelError('KERNEL_DB_ERROR', 'SIMULATED_FAILURE: after_claim');
  }

  await ctx.audit.append({
    category: 'created',
    action: 'expense.claim.created',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'expense_claim',
    resourceId: claimId,
    instanceId: ctx.instanceId,
    payload: {
      amount_cents: amountCents,
      currency,
      category,
      policy_decision: policy.decision,
      input_digest: policy.inputDigest,
      claim_group: claimGroup,
      claim_ids: claimIds,
      item_count: plan.items.length,
    },
  });
  await ctx.audit.append({
    category: 'decision',
    action: 'expense.policy_evaluated',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'expense_claim',
    resourceId: claimId,
    instanceId: ctx.instanceId,
    payload: {
      policy_key: policy.policyKey,
      policy_version: policy.version,
      decision: policy.decision,
      hits: policy.hits,
      input_digest: policy.inputDigest,
    },
  });

  // 策略拒绝：直接进入终态，不创建审批单，也不再执行后续形态步骤
  if (policy.decision === 'reject') {
    await ctx.instances.transition(ctx.instanceId, 'rejected', {
      actor: ctx.actor,
      reason: 'policy_rejected',
      event: 'policy_reject',
    });
    await ctx.instances.close(ctx.instanceId, 'failed');
    await ctx.quota.commit(reservation);
    return {
      stop_flow: true,
      result: { status: 'rejected', claim_id: claimId, claim_ids: claimIds, claim_group: claimGroup, policy },
    };
  }

  await ctx.instances.transition(ctx.instanceId, 'pending_manager', {
    actor: ctx.actor,
    reason: 'submitted',
    event: 'submit',
  });
  await ctx.audit.append({
    category: 'state_changed',
    action: 'expense.claim.status_changed',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'expense_claim',
    resourceId: claimId,
    instanceId: ctx.instanceId,
    payload: { from: 'draft', to: 'pending_manager' },
  });

  await ctx.quota.commit(reservation);

  return {
    claim_id: claimId,
    claim_ids: claimIds,
    claim_group: claimGroup,
    amount_cents: amountCents,
    currency,
    category: category ?? '',
    invoice_no: invoiceNo ?? '',
    item_count: plan.items.length,
    items: plan.items.map((item) => ({
      index: item.index + 1,
      invoice_no: item.invoiceNo,
      amount_cents: item.amountCents,
      category: item.category,
    })),
    employee_user_id: employeeUserId,
    approval_prompt: plan.multi
      ? `本次报销共 ${plan.items.length} 笔，合计 ${amountCents} 分（组 ${claimGroup}），请审批`
      : `报销单 ${claimId}，金额 ${amountCents} 分，请审批`,
  };
}

/**
 * 默认流程收尾：把形态 A 的运行结果收敛到业务状态与实例状态。
 *
 * 形态 A 只负责「跑图 + 必要时开审批」，业务状态推进由场景在这里完成，
 * 内核不读取业务表。
 */
export async function onFillFinalize(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  const instanceId = ctx.instanceId;
  if (!instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '流程收尾必须在实例上下文内执行');
  }
  const finalized = input as FlowFinalizeInput;
  const flowInput = finalized.input ?? {};
  const step = fillOutputOf(finalized);
  const claimId = String(flowInput.claim_id ?? '');

  if (step.status === 'waiting_approval') {
    await ctx.audit.append({
      category: 'state_changed',
      action: 'expense.claim.status_changed',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_claim',
      resourceId: claimId,
      instanceId,
      runId: step.runId,
      payload: { waiting: 'pending_manager', approval_id: step.approvalId },
    });
    return {
      status: 'waiting_approval',
      claim_id: claimId,
      run_id: step.runId,
      approval_id: step.approvalId,
      waiting_node_id: step.waitingNodeId,
    };
  }

  if (step.status === 'failed') {
    await queryDb(
      `UPDATE scn_expense_reimburse_claims SET status = 'failed', updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2`,
      [claimId, ctx.tenantId],
    );
    await ctx.instances.close(instanceId, 'failed');
    return { status: 'failed', claim_id: claimId, run_id: step.runId, error: step.error };
  }

  // 理论上 human 节点一定停住；若图被改坏后直接跑完，按成功收敛，避免实例悬挂
  await queryDb(
    `UPDATE scn_expense_reimburse_claims SET status = 'approved', updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2`,
    [claimId, ctx.tenantId],
  );
  await ctx.instances.transition(instanceId, 'approved', {
    actor: ctx.actor,
    reason: 'workflow_completed_without_approval',
    event: 'workflow_completed',
  });
  await ctx.instances.close(instanceId, 'succeeded');
  return { status: 'approved', claim_id: claimId, run_id: step.runId, output: step.output };
}

/**
 * 跨形态组合（A→C）收尾：确定性核验完成后写入可补偿的预算占用。
 *
 * 两个形态的衔接点在内核：A 步骤跑完后的输出进入流程输入，再交给 C 步骤；
 * 这里只负责把结果收敛到业务状态与实例状态。
 */
export async function onVerifyPostFinalize(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  const instanceId = ctx.instanceId;
  if (!instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '流程收尾必须在实例上下文内执行');
  }
  const finalized = input as FlowFinalizeInput;
  const flowInput = finalized.input ?? {};
  const outputs = Array.isArray(finalized.outputs) ? finalized.outputs : [];
  const verify = (outputs[0] ?? {}) as DeterministicStepResult;
  const ledger = outputs[1];
  const claimId = String(flowInput.claim_id ?? '');

  if (verify.status !== 'completed' || !ledger || typeof ledger !== 'object') {
    await queryDb(
      `UPDATE scn_expense_reimburse_claims SET status = 'failed', updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2`,
      [claimId, ctx.tenantId],
    );
    await ctx.instances.close(instanceId, 'failed');
    return {
      status: 'failed',
      claim_id: claimId,
      run_id: verify.runId ?? null,
      error: verify.error ?? 'C 步骤未产生账本结果',
    };
  }

  await queryDb(
    `UPDATE scn_expense_reimburse_claims SET status = 'approved', updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2`,
    [claimId, ctx.tenantId],
  );
  await ctx.audit.append({
    category: 'state_changed',
    action: 'expense.combo.a_to_c.completed',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'expense_claim',
    resourceId: claimId,
    instanceId,
    runId: verify.runId,
    payload: { shapes: ['A', 'C'], ledger },
  });
  await ctx.instances.transition(instanceId, 'approved', {
    actor: ctx.actor,
    reason: 'a_to_c_completed',
    event: 'a_to_c_completed',
  });
  await ctx.instances.close(instanceId, 'succeeded');

  return {
    status: 'verified_and_posted',
    claim_id: claimId,
    run_id: verify.runId,
    shapes: ['A', 'C'],
    ledger,
  };
}
