import { queryDb } from '@/lib/db';
import type { KernelContext, SafeRevertDeclaration, ScenarioPack } from '../contracts';
import { invokeHandler } from '../invoke';
import { deliverDeclaredNotification } from '../notify/declared';
import { newId } from '../util';

/**
 * 安全回退（回到安全值）。
 *
 * 与形态 C 的补偿互补：
 *   - 补偿：把已经写出去的值逐笔补偿回「前值」；
 *   - 安全回退：失败后把状态收敛到一个场景声明的「已知安全值」。
 *
 * 分工严格：**安全值由场景在 manifest.safe_revert 里声明并实现处理器**，
 * 内核只负责「什么时候触发、调用哪个处理器、落库、审计」。
 * 触发面在 executeFlow（顶层流程）：步骤抛错或返回终态 failed/rejected。
 */

export type SafeRevertTrigger = 'failed' | 'rejected';

export function resolveSafeRevertDeclaration(pack: ScenarioPack): SafeRevertDeclaration | null {
  return pack.manifest.safe_revert ?? pack.manifest.revert_to_safe ?? null;
}

export function safeRevertEnabledFor(
  declaration: SafeRevertDeclaration | null,
  trigger: SafeRevertTrigger,
): boolean {
  if (!declaration) return false;
  const on = declaration.on ?? ['failed', 'rejected'];
  return on.includes(trigger);
}

export interface SafeRevertOutcome {
  executed: boolean;
  id?: string;
  status?: 'running' | 'succeeded' | 'failed' | 'skipped';
  error?: string;
}

/**
 * 执行安全回退并留痕。
 *
 * 幂等：`kernel_safe_reverts(instance_id, target)` 唯一，
 * 同一实例对同一目标的重复触发只会有第一次真正执行（后续返回 skipped）。
 * 处理器失败不吞掉原始流程错误：本函数只记录失败，调用方继续抛原始错误。
 */
export async function runSafeRevert(args: {
  ctx: KernelContext;
  pack: ScenarioPack;
  flowKey: string;
  stepId: string | null;
  trigger: SafeRevertTrigger;
  reason: string;
  input: Record<string, unknown>;
}): Promise<SafeRevertOutcome> {
  const { ctx, pack, flowKey, stepId, trigger, reason, input } = args;
  const declaration = resolveSafeRevertDeclaration(pack);
  if (!safeRevertEnabledFor(declaration, trigger)) return { executed: false, status: 'skipped' };

  const instanceId = ctx.instanceId;
  if (!instanceId) return { executed: false, status: 'skipped' };

  const id = newId('ksr');
  const target = declaration!.handler;
  const { rows } = await queryDb<{ id: string }>(
    `INSERT INTO kernel_safe_reverts
       (id, instance_id, tenant_id, scenario_key, target, failed_step_id, reason, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'running')
     ON CONFLICT (instance_id, target) DO NOTHING
     RETURNING id`,
    [id, instanceId, ctx.tenantId, ctx.scenarioKey, target, stepId, reason],
  );
  if (!rows[0]) {
    // 同一实例已回退过该目标：不重复执行，避免「安全值」被二次覆盖
    return { executed: false, status: 'skipped' };
  }

  const basePayload = {
    flow_key: flowKey,
    step_id: stepId,
    trigger,
    reason,
    target,
    targets: declaration!.targets ?? [],
  };

  await ctx.audit
    .append({
      category: 'compensated',
      action: 'safe_revert.started',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'kernel_safe_revert',
      resourceId: id,
      instanceId,
      runId: ctx.runId,
      payload: basePayload,
    })
    .catch(() => undefined);

  try {
    const output = await invokeHandler(ctx, pack, target, {
      ...input,
      safe_revert: {
        targets: declaration!.targets ?? [],
        failed_step_id: stepId,
        trigger,
        reason,
      },
      failed_step_id: stepId,
      trigger,
      reason,
    });

    await queryDb(
      `UPDATE kernel_safe_reverts
          SET status = 'succeeded', output = $2::jsonb, finished_at = NOW()
        WHERE id = $1`,
      [id, JSON.stringify(output ?? null)],
    );
    await ctx.trace.event('safe_revert_succeeded', 'kernel.safe_revert', {
      ...basePayload,
      safe_revert_id: id,
    });
    await ctx.audit
      .append({
        category: 'compensated',
        action: 'safe_revert.completed',
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_safe_revert',
        resourceId: id,
        instanceId,
        runId: ctx.runId,
        payload: { ...basePayload, output },
      })
      .catch(() => undefined);
    await deliverDeclaredNotification({
      tenantId: ctx.tenantId,
      scenarioKey: ctx.scenarioKey,
      instanceId,
      declaration: declaration!.notify,
      eventKey: 'safe_revert.completed',
      title: `安全回退完成：${ctx.scenarioKey}`,
      body: `目标 ${target}（触发：${trigger}）已回到安全值`,
      payload: { ...basePayload, safe_revert_id: id },
      resourceType: 'kernel_safe_revert',
      resourceId: id,
      actor: { id: ctx.actor.id, role: ctx.actor.role },
    }).catch(() => undefined);
    return { executed: true, id, status: 'succeeded' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await queryDb(
      `UPDATE kernel_safe_reverts
          SET status = 'failed', error = $2, finished_at = NOW()
        WHERE id = $1`,
      [id, message],
    ).catch(() => undefined);
    await ctx.trace
      .event('safe_revert_failed', 'kernel.safe_revert', { ...basePayload, safe_revert_id: id, error: message })
      .catch(() => undefined);
    await ctx.audit
      .append({
        category: 'error',
        action: 'safe_revert.failed',
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_safe_revert',
        resourceId: id,
        instanceId,
        runId: ctx.runId,
        result: 'failure',
        payload: { ...basePayload, error: message },
      })
      .catch(() => undefined);
    await deliverDeclaredNotification({
      tenantId: ctx.tenantId,
      scenarioKey: ctx.scenarioKey,
      instanceId,
      declaration: declaration!.notify,
      eventKey: 'safe_revert.failed',
      title: `安全回退失败：${ctx.scenarioKey}`,
      body: message,
      payload: { ...basePayload, safe_revert_id: id, error: message },
      resourceType: 'kernel_safe_revert',
      resourceId: id,
      actor: { id: ctx.actor.id, role: ctx.actor.role },
    }).catch(() => undefined);
    return { executed: true, id, status: 'failed', error: message };
  }
}
