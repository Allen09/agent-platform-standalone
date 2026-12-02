import { resumeFromHuman, resumeHumanWithState } from '@/app/api/v1/workflows/engine';
import type { GraphData } from '@/app/api/v1/workflows/workflow-graph';
import { queryDb } from '@/lib/db';
import {
  createKernelContext,
  findAdmittedPack,
  findTaskPlanRunByApproval,
  invokeHandler,
  listAdmittedPacks,
  resumeTaskPlanAfterApproval,
  type ApprovalRecord,
  type KernelActor,
  type KernelContext,
  type ScenarioPack,
} from '@/kernel';
import { isKernelError, KernelError } from '@/kernel/errors';
import { deliverDeclaredNotification, notifyDeclarationOf } from '@/kernel/notify/declared';
import type { DecideApprovalInput, DecideApprovalResult, SweepResult } from './contracts';

const SYSTEM_ACTOR: KernelActor = {
  id: 'system',
  role: 'admin',
  teamId: null,
  system: true,
};

const TIMEOUT_JOB_KIND = 'approval.timeout';

/**
 * 内核链路的人类节点恢复（不碰旧 workflow_runs）。
 *
 * 数据来源：
 *   - 图定义：workflows 表（画布编辑的图本体，从来不依赖运行记录）；
 *   - 作用域快照：kernel_checkpoints（形态 A 挂起时写入，cursor 即快照）；
 *   - 实例映射：shape_a_runs（instance ↔ run）。
 * 续跑结束后由 onComplete 收敛 shape_a_runs 状态；实例终态由 detached 启动器负责。
 */
async function resumeKernelHuman(
  ctx: KernelContext,
  approval: ApprovalRecord,
  input: DecideApprovalInput,
): Promise<{ success: boolean; runId: string; status?: string; error?: string }> {
  const checkpoint = await ctx.checkpoints.get(approval.runId);
  if (!checkpoint) {
    return { success: false, runId: approval.runId, error: '内核断点不存在，无法恢复' };
  }

  const mapped = await queryDb<{ workflow_id: string }>(
    `SELECT workflow_id FROM shape_a_runs
     WHERE run_id = $1 AND tenant_id = $2 LIMIT 1`,
    [approval.runId, ctx.tenantId],
  );
  const workflowId = mapped.rows[0]?.workflow_id;
  if (!workflowId) {
    return { success: false, runId: approval.runId, error: '未找到形态 A 的实例映射' };
  }

  const wf = await queryDb<{ graph_json: GraphData }>(
    `SELECT graph_json FROM workflows WHERE id = $1 LIMIT 1`,
    [workflowId],
  );
  const graph = wf.rows[0]?.graph_json;
  if (!graph || !Array.isArray(graph.nodes)) {
    return { success: false, runId: approval.runId, error: `工作流图不存在：${workflowId}` };
  }

  return resumeHumanWithState({
    runId: approval.runId,
    workflowId,
    graph,
    humanNodeId: approval.nodeId,
    stateJson: (checkpoint.cursor ?? {}) as Record<string, unknown>,
    decision: approval.status === 'approved' ? 'approved' : 'rejected',
    comment: input.comment,
    modifications: input.modifications ?? {},
    approvedBy: ctx.actor.system ? 'system:timeout' : ctx.actor.id,
    persist: false,
    onCheckpoint: async (nodeId, snapshot) => {
      await ctx.checkpoints.save({
        runId: approval.runId,
        flowKey: 'shape_a',
        stepIndex: 0,
        stepId: nodeId,
        input: snapshot,
        status: 'running',
      });
    },
    onComplete: async (status) => {
      await queryDb(
        `UPDATE shape_a_runs SET status = $2, updated_at = NOW() WHERE run_id = $1`,
        [approval.runId, status],
      );
    },
  });
}

/**
 * 形态 E：审批决策 = 授权 + CAS + 审计（内核侧） + 恢复形态 A 的 run（形态侧） + 场景钩子。
 *
 * 失败语义（明确区分，不混为一谈）：
 * - 无权限 / 非 pending / 版本冲突：抛 KernelError，审批状态不变，可安全重试；
 * - 审批已记录但工作流恢复失败：不抛错，返回 run.resumed=false + error，
 *   因为「谁批了」已经落账，不能因为引擎问题把审批回滚。
 */
export async function decideApproval(
  ctx: KernelContext,
  pack: ScenarioPack,
  input: DecideApprovalInput,
): Promise<DecideApprovalResult> {
  const approval = await ctx.approval.decide({
    approvalId: input.approvalId,
    actor: ctx.actor,
    decision: input.decision,
    comment: input.comment,
    revised:
      input.modifications && Object.keys(input.modifications).length > 0
        ? input.modifications
        : undefined,
    expectedVersion: input.expectedVersion,
  });

  // 任务规划器停在审批：按审批结论续跑计划；这不是画布 run，不能走旧 resumeFromHuman
  let planRun: Awaited<ReturnType<typeof findTaskPlanRunByApproval>> = null;
  try {
    planRun = await findTaskPlanRunByApproval(ctx.tenantId, approval.id);
  } catch (err) {
    console.warn(
      '[kernel/approval] load task plan failed:',
      err instanceof Error ? err.message : String(err),
    );
  }

  let resume: { success: boolean; runId: string; status?: string; error?: string };
  if (planRun) {
    try {
      const result = await resumeTaskPlanAfterApproval(ctx, planRun, approval);
      resume = {
        success: result.status === 'completed',
        runId: approval.runId,
        status: result.status,
        error: result.error ?? undefined,
      };
    } catch (err) {
      // 审批已落账，不能因续跑失败回滚审批
      resume = {
        success: false,
        runId: approval.runId,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  } else {
    resume = approval.runId.startsWith('krun_')
      ? await resumeKernelHuman(ctx, approval, input)
      : approval.runId.startsWith('flow:')
        ? // 声明式流程的形态 E：审批落账后由 approval_handler 收敛，没有画布 run 需要恢复。
          { success: true, runId: approval.runId, status: 'flow' }
        : await resumeFromHuman(approval.runId, approval.nodeId, {
            decision: approval.status === 'approved' ? 'approved' : 'rejected',
            comment: input.comment,
            modifications: input.modifications ?? {},
            approvedBy: ctx.actor.system ? 'system:timeout' : ctx.actor.id,
          });
  }

  // 旧链路才需要从 workflow_runs 回写形态 A 绑定；内核链路在续跑结束时由 onComplete 收敛。
  if (!approval.runId.startsWith('krun_')) {
    await queryDb(
      `UPDATE shape_a_runs
       SET status = COALESCE((SELECT status FROM workflow_runs WHERE id = $1), 'running'),
           updated_at = NOW()
       WHERE run_id = $1`,
      [approval.runId],
    );
  }

  let handlerResult: unknown;
  const handlerName = pack.manifest.approval_handler;
  if (handlerName) {
    handlerResult = await invokeHandler(ctx, pack, handlerName, {
      approval_id: approval.id,
      decision: approval.status,
      comment: approval.decisionComment,
      decided_by: approval.decidedBy,
      instance_id: approval.instanceId,
      run_id: approval.runId,
      node_id: approval.nodeId,
      step_id: approval.stepId,
      approval: approval as unknown as Record<string, unknown>,
    });
  }

  // 收敛：审批后实例若已到场景声明的终态（或形态 A 的 run 已成功结束）却没关单，
  // 在这里补写终态 outcome。instances.close 自身是 CAS + 幂等，重复触发不会覆盖。
  if (ctx.instanceId) {
    try {
      const latest = await ctx.instances.get(ctx.instanceId);
      const terminalStates = pack.manifest.terminal_states ?? [];
      if (latest && !latest.closedAt) {
        if (terminalStates.includes(latest.state)) {
          await ctx.instances.close(
            ctx.instanceId,
            latest.state === 'rejected' ? 'failed' : latest.state === 'compensated' ? 'compensated' : 'succeeded',
          );
        } else if (resume.success && (resume.status === 'completed' || resume.status === 'succeeded')) {
          await ctx.instances.close(ctx.instanceId, 'succeeded');
        }
      }
    } catch (settleErr) {
      console.warn(
        '[kernel/approval] settle instance after decide failed:',
        settleErr instanceof Error ? settleErr.message : String(settleErr),
      );
    }
  }

  return {
    approval,
    run: {
      runId: approval.runId,
      resumed: resume.success,
      status: resume.status,
      error: resume.error,
    },
    handlerResult,
  };
}

interface DueApprovalRow {
  id: string;
  scenario_key: string;
  instance_id: string;
  run_id: string;
  status: string;
  deadline_at: Date | string | null;
  timeout_action: 'approve' | 'reject' | 'escalate';
  tenant_id: string;
  scenario_version: string | null;
  instance_outcome: string | null;
  instance_closed_at: Date | string | null;
}

async function applyTimeout(
  approvalId: string,
): Promise<'decided' | 'escalated' | 'skipped'> {
  const { rows } = await queryDb<DueApprovalRow>(
    `SELECT a.id, a.scenario_key, a.instance_id, a.run_id, a.status, a.deadline_at,
            a.timeout_action, a.tenant_id, i.scenario_version,
            i.outcome AS instance_outcome, i.closed_at AS instance_closed_at
     FROM kernel_approvals a
     LEFT JOIN kernel_instances i ON i.id = a.instance_id AND i.tenant_id = a.tenant_id
     WHERE a.id = $1 LIMIT 1`,
    [approvalId],
  );
  const row = rows[0];
  if (!row || row.status !== 'pending' || !row.deadline_at) return 'skipped';
  if (new Date(row.deadline_at).getTime() > Date.now()) return 'skipped';

  // 实例已关单（或已写终态）：这条审批不可能再产生有效业务动作，
  // 是历史关单流程遗留下来的待办。按规则收敛为 cancelled（不改实例状态），
  // 不再走超时决策/升级，避免扫描器每分钟命中并报「场景版本未准入」。
  if (row.instance_closed_at || (row.instance_outcome && row.instance_outcome !== 'running')) {
    await queryDb(
      `UPDATE kernel_approvals
       SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 AND status = 'pending'`,
      [row.id],
    );
    return 'skipped';
  }

  const pack = findAdmittedPack(row.scenario_key, row.scenario_version);
  if (!pack) {
    throw new KernelError('SCENARIO_NOT_ADMITTED', `超时审批所属场景版本未准入：${row.scenario_key}`);
  }

  const { ctx } = await createKernelContext({
    pack,
    actor: { ...SYSTEM_ACTOR, tenantId: row.tenant_id },
    refs: { instanceId: row.instance_id, runId: row.run_id },
    version: row.scenario_version,
  });

  if (row.timeout_action === 'escalate') {
    await ctx.approval.escalate(row.id, { ...SYSTEM_ACTOR, tenantId: row.tenant_id }, '审批超时，自动升级');
    await notifyDeclaredNotification(pack, row, ctx, 'escalated');
    return 'escalated';
  }

  await decideApproval(ctx, pack, {
    approvalId: row.id,
    decision: row.timeout_action === 'approve' ? 'approve' : 'reject',
    comment: `审批超时，按策略自动${row.timeout_action === 'approve' ? '通过' : '拒绝'}`,
  });
  await notifyDeclaredNotification(pack, row, ctx, 'decided');
  return 'decided';
}

/** 审批超时按 manifest 的异常回退通知声明投递（缺失时默认通知租户管理员） */
async function notifyDeclaredNotification(
  pack: ScenarioPack,
  row: DueApprovalRow,
  ctx: KernelContext,
  outcome: 'decided' | 'escalated',
): Promise<void> {
  await deliverDeclaredNotification({
    tenantId: row.tenant_id,
    scenarioKey: row.scenario_key,
    instanceId: row.instance_id,
    declaration: notifyDeclarationOf(pack.manifest),
    eventKey: 'approval.timeout',
    title: `审批超时：${row.scenario_key}`,
    body: `审批 ${row.id} 已超时并${outcome === 'escalated' ? '升级' : '自动决策'}（${row.timeout_action}）`,
    payload: { approval_id: row.id, timeout_action: row.timeout_action, outcome },
    resourceType: 'kernel_approval',
    resourceId: row.id,
    actor: { id: ctx.actor.id, role: ctx.actor.role },
  }).catch(() => undefined);
}

/**
 * 审批超时扫描（scheduler 每分钟调用一次）。
 *
 * 双路径，最终都收敛到 CAS：
 *   1) 队列任务（approval.timeout）：可重试、可观测；
 *   2) 直接按 deadline 扫描：任务丢失/进程重启也不会漏。
 * 两条路径同时命中时，后到者拿到 APPROVAL_NOT_PENDING，计为 skipped。
 */
export async function sweepApprovals(): Promise<SweepResult> {
  const result: SweepResult = {
    claimedJobs: 0,
    scanned: 0,
    decided: 0,
    escalated: 0,
    skipped: 0,
    errors: [],
  };

  const packs = listAdmittedPacks()
    .map((p) => findAdmittedPack(p.key))
    .filter((p): p is ScenarioPack => Boolean(p));

  const queueOwner = packs.find((p) => p.manifest.capabilities.includes('jobs'));
  if (queueOwner) {
    // 租户隔离：队列按租户分片，扫描器逐租户认领，不能只处理默认租户
    const tenants = await queryDb<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM kernel_jobs
       WHERE kind = $1 AND status = 'queued' AND run_at <= NOW()`,
      [TIMEOUT_JOB_KIND],
    );
    for (const { tenant_id } of tenants.rows) {
      const { ctx } = await createKernelContext({
        pack: queueOwner,
        actor: { ...SYSTEM_ACTOR, tenantId: tenant_id },
      });
      const jobs = await ctx.jobs.claimDue(
        TIMEOUT_JOB_KIND,
        50,
        `approval-sweep:${process.pid}`,
        120,
      );
      result.claimedJobs += jobs.length;
      for (const job of jobs) {
        const approvalId = String(job.payload.approval_id ?? '');
        try {
          if (!approvalId) {
            await ctx.jobs.fail(job.id, 'missing approval_id');
            continue;
          }
          const outcome = await applyTimeout(approvalId);
          result.scanned += 1;
          if (outcome === 'decided') result.decided += 1;
          else if (outcome === 'escalated') result.escalated += 1;
          else result.skipped += 1;
          await ctx.jobs.complete(job.id);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          result.errors.push(`${approvalId}: ${message}`);
          await ctx.jobs.fail(job.id, message);
        }
      }
    }
  }

  // 兜底扫描：队列任务丢失时仍然生效（重启不丢）
  const { rows } = await queryDb<{ id: string }>(
    `SELECT id FROM kernel_approvals
     WHERE status = 'pending' AND deadline_at IS NOT NULL AND deadline_at <= NOW()
     ORDER BY deadline_at ASC
     LIMIT 50`,
  );
  for (const row of rows) {
    try {
      const outcome = await applyTimeout(row.id);
      result.scanned += 1;
      if (outcome === 'decided') result.decided += 1;
      else if (outcome === 'escalated') result.escalated += 1;
      else result.skipped += 1;
    } catch (err) {
      if (isKernelError(err) && (err.code === 'APPROVAL_NOT_PENDING' || err.code === 'APPROVAL_CONFLICT')) {
        result.skipped += 1;
        continue;
      }
      result.errors.push(`${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return result;
}
