import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';

interface ClaimRow {
  id: string;
  status: string;
  amount_cents: string | number;
  employee_user_id: string;
}

/**
 * 审批完成钩子（manifest.approval_handler）。
 *
 * 被形态 E 在「审批已落账 + 运行已恢复」之后调用，只负责把业务状态与实例状态推进到终态。
 * 工作流恢复失败不会进到这里，因此这里不处理引擎错误。
 */
export async function onApproval(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  const instanceId = String(input.instance_id ?? ctx.instanceId ?? '');
  const decision = String(input.decision ?? '');
  const comment = input.comment ? String(input.comment) : null;
  const decidedBy = input.decided_by ? String(input.decided_by) : null;
  const runId = input.run_id ? String(input.run_id) : null;

  if (!instanceId) {
    return { updated: false, reason: 'missing_instance_id' };
  }
  if (decision !== 'approved' && decision !== 'rejected') {
    return { updated: false, reason: `unexpected_decision:${decision}` };
  }

  const { rows } = await queryDb<ClaimRow>(
    `SELECT id, status, amount_cents, employee_user_id
     FROM scn_expense_reimburse_claims WHERE instance_id = $1 AND tenant_id = $2
     ORDER BY created_at DESC LIMIT 1`,
    [instanceId, ctx.tenantId],
  );
  const claim = rows[0];
  if (!claim) {
    return { updated: false, reason: 'claim_not_found', instance_id: instanceId };
  }

  await queryDb(
    `UPDATE scn_expense_reimburse_claims SET status = $2, updated_at = NOW()
     WHERE id = $1 AND tenant_id = $3`,
    [claim.id, decision, ctx.tenantId],
  );

  await ctx.audit.append({
    category: 'state_changed',
    action: 'expense.claim.status_changed',
    actor: ctx.actor.system ? null : { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'expense_claim',
    resourceId: claim.id,
    instanceId,
    runId,
    payload: {
      from: claim.status,
      to: decision,
      comment,
      decided_by: decidedBy,
      system: Boolean(ctx.actor.system),
    },
  });

  await ctx.instances.transition(instanceId, decision, {
    actor: ctx.actor.system ? null : ctx.actor,
    reason: `approval:${decision}`,
    event: decision === 'approved' ? 'approval_approved' : 'approval_rejected',
    context: { decision, comment, decided_by: decidedBy },
  });
  await ctx.instances.close(instanceId, decision === 'approved' ? 'succeeded' : 'failed');

  return {
    updated: true,
    claim_id: claim.id,
    status: decision,
  };
}
