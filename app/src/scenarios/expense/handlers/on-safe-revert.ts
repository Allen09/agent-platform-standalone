import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';

/**
 * 安全回退处理器（场景实现，内核只负责调用与留痕）。
 *
 * 语义：流程失败后，把本实例已经创建的单据收敛到一个「已知安全」状态，
 * 不依赖补偿链是否完整走完。安全值本身属于场景知识，内核不解释。
 */
export async function onSafeRevert(ctx: KernelContext, input: Record<string, unknown>) {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '安全回退必须在实例上下文内执行');
  }

  const { rows } = await queryDb<{ id: string }>(
    `UPDATE scn_expense_reimburse_claims
        SET status = 'safe_reverted', updated_at = NOW()
      WHERE instance_id = $1 AND tenant_id = $2
      RETURNING id`,
    [ctx.instanceId, ctx.tenantId],
  );

  await ctx.audit.append({
    category: 'compensated',
    action: 'expense.safe_revert.applied',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'expense_claim',
    resourceId: rows[0]?.id ?? null,
    instanceId: ctx.instanceId,
    payload: {
      restored_claims: rows.map((row) => row.id),
      targets: (
        input.safe_revert as { targets?: string[] } | undefined
      )?.targets ?? [],
      failed_step_id: input.failed_step_id ?? null,
      reason: input.reason ?? null,
    },
  });

  return {
    status: 'safe',
    restored_claims: rows.map((row) => row.id),
    target_status: 'safe_reverted',
  };
}
