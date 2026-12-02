import { randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import type { KernelContext, PolicyResult } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { runBoundedLoop } from '@/shapes/b-bounded-loop';
import type { BoundedActionIntent, BoundedDecide } from '@/shapes/b-bounded-loop/contracts';
import { EXPENSE_TOOL } from '../tools';
import {
  claimIdsForGroup,
  newClaimGroupId,
  normalizeExpenseItems,
  type ExpenseClaimItem,
} from '../split';

const POLICY_KEY = 'expense.rules';
const POLICY_VERSION = 1;
const STEP_AGENT_REVIEW = 'agent_review';
/** 预审自动通过的金额上限：1000 元；超过一律转人工（多明细按组总额判定） */
const AUTO_APPROVE_LIMIT_CENTS = 100_000;
/** 沙箱执行轮在 shape_b_turns.tool_name 中的标记 */
const FINGERPRINT_TOOL = 'sandbox:javascript';

/**
 * 草稿指纹计算脚本：从 stdin 读取 { context, inputs }，向 stdout 输出单个 JSON 对象。
 * 走内核 sandbox（code-exec 受限执行），不是桩实现；解释器不可用时内核会明确报错。
 */
const FINGERPRINT_SOURCE = [
  "let raw = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => { raw += chunk; });",
  "process.stdin.on('end', () => {",
  "  const payload = JSON.parse(raw || '{}');",
  "  const input = payload.inputs || {};",
  "  const basis = String(input.invoice_no || '') + '|' + String(input.amount_cents || 0);",
  "  let hash = 0;",
  "  for (let i = 0; i < basis.length; i += 1) {",
  "    hash = (Math.imul(hash, 31) + basis.charCodeAt(i)) >>> 0;",
  "  }",
  "  process.stdout.write(JSON.stringify({",
  "    fingerprint: hash.toString(36).toUpperCase(),",
  "    basis: 'invoice_no+amount_cents',",
  "    draft_total_cents: Number(input.amount_cents || 0),",
  "  }));",
  "});",
].join('\n');

/** 工具体返回值的业务视图（只取决策需要的字段） */
interface ToolOutput {
  ok?: boolean;
  invoice?: {
    invoice_no: string;
    amount_cents: number;
    invoice_date: string | null;
    seller: string | null;
    currency: string;
    category: string;
  };
  hard_failures?: string[];
  duplicates?: Array<Record<string, unknown>>;
  over_standard?: boolean;
  standard_cents?: number;
  draft?: Record<string, unknown>;
  requires_manager_approval?: boolean;
  fingerprint?: string;
  draft_total_cents?: number;
}

interface ItemReviewResult {
  claimId: string;
  item: ExpenseClaimItem;
  recommendation: 'auto_approve' | 'manual_review';
  sessionId: string | null;
  stopReason: string;
  summary: Record<string, unknown>;
}

function finishReview(
  recommendation: 'auto_approve' | 'manual_review',
  detail: Record<string, unknown>,
): BoundedActionIntent {
  return { action: 'finish', output: { recommendation, ...detail } };
}

/**
 * 单条明细的有界预审：读票 → 校验 → 查重 → 比对标准 → 预演 → 草稿 → 指纹。
 *
 * 只返回结论，不改单据状态也不推进实例；状态收敛由调用方按「组」统一处理。
 */
async function reviewItem(
  ctx: KernelContext,
  params: {
    instanceId: string;
    claimId: string;
    item: ExpenseClaimItem;
    currency: string;
    employeeUserId: string;
    claimGroup: string | null;
    itemCount: number;
  },
): Promise<ItemReviewResult> {
  const { instanceId, claimId, item, currency, employeeUserId, claimGroup, itemCount } = params;
  const amountCents = item.amountCents;
  const invoiceNo = item.invoiceNo;
  const category = item.category;

  const invoiceArgs = {
    invoice_no: invoiceNo,
    amount_cents: amountCents,
    invoice_date: item.invoiceDate,
    seller: item.seller,
    currency,
    category,
  };

  // 多轮决策：下一步由上一轮工具结果决定，不预设固定步序。
  let draftOutput: ToolOutput | null = null;
  const decide: BoundedDecide = async (_innerCtx, state) => {
    if (state.turn === 1) {
      return { action: 'tool', tool: EXPENSE_TOOL.invoiceRead, args: invoiceArgs };
    }
    const last = state.history[state.history.length - 1];
    const output = (state.scratch ?? {}) as ToolOutput;

    switch (last?.tool) {
      case EXPENSE_TOOL.invoiceRead:
        if (output.ok !== true) {
          // 真实智能体常见病：缺参时原地重试。这里不内置重试计数，
          // 交给内核的重复动作检测兜底（连续 3 次相同动作 → loop_detected）。
          return { action: 'tool', tool: EXPENSE_TOOL.invoiceRead, args: invoiceArgs };
        }
        return {
          action: 'tool',
          tool: EXPENSE_TOOL.invoiceValidate,
          args: { invoice: output.invoice, claim_amount_cents: amountCents },
        };

      case EXPENSE_TOOL.invoiceValidate:
        if (output.ok !== true) {
          return finishReview('manual_review', {
            stage: 'invoice_validate',
            issues: output.hard_failures ?? [],
          });
        }
        return {
          action: 'tool',
          tool: EXPENSE_TOOL.duplicateCheck,
          args: { invoice_no: invoiceNo, employee_user_id: employeeUserId },
        };

      case EXPENSE_TOOL.duplicateCheck: {
        const duplicates = Array.isArray(output.duplicates) ? output.duplicates : [];
        if (duplicates.length > 0) {
          return finishReview('manual_review', { stage: 'duplicate_check', duplicates });
        }
        return {
          action: 'tool',
          tool: EXPENSE_TOOL.standardCheck,
          args: { category, amount_cents: amountCents },
        };
      }

      case EXPENSE_TOOL.standardCheck: {
        const draftArgs = {
          claim_id: claimId,
          invoice_no: invoiceNo,
          amount_cents: amountCents,
          currency,
          category,
          over_standard: output.over_standard === true,
          standard_cents: output.standard_cents ?? null,
        };
        // 写工具声明了必须先预演：执行前先跑场景侧预演处理器（预期影响 / 差异 / 风险项）。
        // 未预演或预演失败时内核会在出口直接拒绝执行，这里不做「失败就跳过」的兜底。
        await ctx.tools.preflight(EXPENSE_TOOL.draftVoucher, draftArgs);
        return {
          action: 'tool',
          tool: EXPENSE_TOOL.draftVoucher,
          args: draftArgs,
        };
      }

      case EXPENSE_TOOL.draftVoucher:
        draftOutput = output;
        // 草稿指纹不在工具里算：交给内核 sandbox（code-exec）在受限子进程中执行
        return {
          action: 'code',
          code: {
            language: 'javascript',
            source: FINGERPRINT_SOURCE,
            input: { invoice_no: invoiceNo, amount_cents: amountCents },
            timeoutMs: 5000,
          },
        };

      case FINGERPRINT_TOOL: {
        const needsManager =
          draftOutput?.requires_manager_approval === true ||
          amountCents > AUTO_APPROVE_LIMIT_CENTS;
        return finishReview(needsManager ? 'manual_review' : 'auto_approve', {
          stage: 'fingerprint',
          draft: draftOutput?.draft ?? null,
          fingerprint: output.fingerprint ?? null,
          checks: {
            over_standard: draftOutput?.draft?.over_standard === true,
            standard_cents: draftOutput?.draft?.standard_cents ?? null,
          },
        });
      }

      default:
        return { action: 'fail', reason: `unexpected_previous_tool:${last?.tool ?? 'none'}` };
    }
  };

  const loop = await runBoundedLoop(
    ctx,
    {
      stepId: STEP_AGENT_REVIEW,
      // 正常路径约 7 步 / 5 次工具 + 1 次沙箱执行 / 13 预算单位；上限留一倍余量即可，不做无意义放大
      budget: {
        maxSteps: 8,
        maxToolCalls: 8,
        maxDurationMs: 30_000,
        maxCostUnits: 30,
        repeatThreshold: 3,
        maxNoProgressSteps: 2,
      },
      stepCost: 1,
      decide,
    },
    {
      amount_cents: amountCents,
      category,
      invoice_no: invoiceNo,
      claim_id: claimId,
      claim_group: claimGroup,
      item_index: item.index + 1,
      item_count: itemCount,
    },
  );

  const output = (loop.output ?? {}) as { recommendation?: string } & Record<string, unknown>;
  const recommendation = output.recommendation === 'auto_approve' ? 'auto_approve' : 'manual_review';
  const completed = loop.stopReason === 'completed';
  const summary = {
    mode: 'bounded',
    session_id: loop.sessionId,
    status: loop.status,
    stop_reason: loop.stopReason,
    recommendation,
    steps: loop.steps,
    tool_calls: loop.toolCalls,
    cost_units: loop.costUnits,
    duration_ms: loop.durationMs,
    output,
    error: loop.error ?? null,
    claim_group: claimGroup,
    item_index: item.index + 1,
    item_count: itemCount,
    invoice_no: invoiceNo,
    amount_cents: amountCents,
  };

  await ctx.audit.append({
    category: completed ? 'decision' : 'error',
    action: completed ? 'expense.pre_review.completed' : 'expense.pre_review.stopped',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'expense_claim',
    resourceId: claimId,
    instanceId,
    runId: loop.sessionId,
    result: completed ? 'success' : 'failure',
    payload: { claim_id: claimId, ...summary },
  });

  return {
    claimId,
    item,
    recommendation,
    sessionId: loop.sessionId,
    stopReason: loop.stopReason,
    summary,
  };
}

/** 预审基础设施异常：整组单据落 failed，回滚配额，避免实例悬挂 */
async function failGroupClaims(
  ctx: KernelContext,
  claimIds: string[],
  reason: string,
): Promise<void> {
  if (claimIds.length === 0) return;
  await queryDb(
    `UPDATE scn_expense_reimburse_claims
        SET status = 'failed', last_error = $3, updated_at = NOW()
      WHERE id = ANY($1::text[]) AND tenant_id = $2`,
    [claimIds, ctx.tenantId, reason],
  ).catch(() => undefined);
}

/**
 * 报销智能预审（形态 B 步骤处理器）。
 *
 * 与形态 A 的区别：A 是固定的 fill → 审批；这里由智能体按上一轮工具结果决定下一步，
 * 任何一步判断不通过都能提前收敛，不用把固定步骤走完。
 *
 * 多明细：一次提交的 N 张票拆成 N 笔单据（共享 claim_group），逐条预审，
 * 审批与自动放行按组总额判定。
 *
 * 有界由内核保证：步数 / 工具次数 / 时间 / 预算 / 重复动作 / 无进展。
 */
export async function onBoundedReview(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '场景入口必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;

  const plan = normalizeExpenseItems(input);
  const currency = String(input.currency ?? 'CNY');
  // 非 admin 只能给自己提单，避免通过 employee_user_id 冒名
  const employeeUserId =
    ctx.actor.role === 'admin' ? String(input.employee_user_id ?? ctx.actor.id) : ctx.actor.id;
  const instance = await ctx.instances.get(instanceId);
  const orgUnitId = instance?.orgUnitId ?? null;

  const reservation = await ctx.quota.reserve({ metric: 'runs', amount: 1 });

  // 审批口径按组总额：一次行程的多张票合起来是否超线
  let policy: PolicyResult;
  try {
    policy = await ctx.policy.evaluate(POLICY_KEY, POLICY_VERSION, {
      amount_cents: plan.totalCents,
      currency,
      category: plan.category,
      invoice_no: plan.multi ? null : plan.items[0].invoiceNo,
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
        instanceId,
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

    await ctx.authz.registerResource({
      type: 'expense_claim',
      id: claimIds[index],
      ownerUserId: employeeUserId,
      orgUnitId,
    });

    await ctx.audit.append({
      category: 'created',
      action: 'expense.claim.created',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_claim',
      resourceId: claimIds[index],
      instanceId,
      payload: {
        mode: 'bounded',
        amount_cents: item.amountCents,
        currency,
        category: item.category,
        policy_decision: policy.decision,
        input_digest: policy.inputDigest,
        claim_group: claimGroup,
        claim_ids: claimIds,
        item_index: index + 1,
        item_count: plan.items.length,
        group_total_cents: plan.totalCents,
      },
    });
    await ctx.audit.append({
      category: 'decision',
      action: 'expense.policy_evaluated',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_claim',
      resourceId: claimIds[index],
      instanceId,
      payload: {
        policy_key: policy.policyKey,
        policy_version: policy.version,
        decision: policy.decision,
        hits: policy.hits,
        input_digest: policy.inputDigest,
        claim_group: claimGroup,
        group_total_cents: plan.totalCents,
      },
    });
  }

  const primaryClaimId = claimIds[0];

  if (policy.decision === 'reject') {
    await ctx.instances.transition(instanceId, 'rejected', {
      actor: ctx.actor,
      reason: 'policy_rejected',
      event: 'policy_reject',
    });
    await ctx.instances.close(instanceId, 'failed');
    await ctx.quota.commit(reservation);
    return {
      status: 'rejected',
      claim_id: primaryClaimId,
      claim_ids: claimIds,
      claim_group: claimGroup,
      policy,
    };
  }

  await ctx.instances.transition(instanceId, 'pending_manager', {
    actor: ctx.actor,
    reason: 'submitted',
    event: 'submit',
  });
  for (const claimId of claimIds) {
    await ctx.audit.append({
      category: 'state_changed',
      action: 'expense.claim.status_changed',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_claim',
      resourceId: claimId,
      instanceId,
      payload: { from: 'draft', to: 'pending_manager', claim_group: claimGroup },
    });
  }

  const reviews: ItemReviewResult[] = [];
  try {
    for (let index = 0; index < plan.items.length; index += 1) {
      reviews.push(
        await reviewItem(ctx, {
          instanceId,
          claimId: claimIds[index],
          item: plan.items[index],
          currency,
          employeeUserId,
          claimGroup,
          itemCount: plan.items.length,
        }),
      );
    }
  } catch (err) {
    // 预审基础设施异常：整组单据落 failed，配额归还，避免实例悬挂在 pending_manager
    await ctx.quota.release(reservation);
    await failGroupClaims(
      ctx,
      claimIds,
      err instanceof Error ? err.message.slice(0, 300) : 'pre_review_failed',
    );
    throw err;
  }

  await ctx.quota.commit(reservation);

  // 自动放行：组总额未超线，且每条明细都预审通过
  const groupOverLimit = plan.totalCents > AUTO_APPROVE_LIMIT_CENTS;
  const autoApprove =
    !groupOverLimit && reviews.every((review) => review.recommendation === 'auto_approve');
  const finalStatus = autoApprove ? 'approved' : 'pending_manager';

  for (const review of reviews) {
    await queryDb(
      `UPDATE scn_expense_reimburse_claims
          SET status = $2, pre_review = $3::jsonb, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $4`,
      [review.claimId, finalStatus, JSON.stringify(review.summary), ctx.tenantId],
    );
  }

  const groupSummary = {
    mode: 'bounded',
    claim_group: claimGroup,
    claim_ids: claimIds,
    item_count: plan.items.length,
    group_total_cents: plan.totalCents,
    group_over_limit: groupOverLimit,
    recommendation: autoApprove ? 'auto_approve' : 'manual_review',
    items: reviews.map((review) => ({
      claim_id: review.claimId,
      invoice_no: review.item.invoiceNo,
      amount_cents: review.item.amountCents,
      recommendation: review.recommendation,
      session_id: review.sessionId,
      stop_reason: review.stopReason,
    })),
  };

  if (autoApprove) {
    await ctx.instances.transition(instanceId, 'approved', {
      actor: ctx.actor,
      reason: 'bounded_auto_approved',
      event: 'bounded_auto_approved',
      context: { recommendation: 'auto_approve', claim_group: claimGroup },
    });
    await ctx.instances.close(instanceId, 'succeeded');
    await ctx.audit.append({
      category: 'state_changed',
      action: 'expense.claim.group_approved',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'expense_claim',
      resourceId: primaryClaimId,
      instanceId,
      payload: groupSummary,
    });
    return {
      status: 'approved',
      claim_id: primaryClaimId,
      claim_ids: claimIds,
      claim_group: claimGroup,
      item_count: plan.items.length,
      amount_cents: plan.totalCents,
      recommendation: 'auto_approve',
      pre_review: groupSummary,
    };
  }

  // 未自动通过 / 预审中止：维持 pending_manager，留给人工；预审结论与终止原因落库可查
  const firstReview = reviews[0];
  return {
    status: 'pending_manager',
    claim_id: primaryClaimId,
    claim_ids: claimIds,
    claim_group: claimGroup,
    item_count: plan.items.length,
    amount_cents: plan.totalCents,
    session_id: firstReview?.sessionId ?? null,
    stop_reason: firstReview?.stopReason ?? 'none',
    recommendation: 'manual_review',
    pre_review: groupSummary,
  };
}
