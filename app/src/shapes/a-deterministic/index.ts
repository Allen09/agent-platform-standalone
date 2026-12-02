import { runWorkflowGraph } from '@/app/api/v1/workflows/engine';
import type { GraphData } from '@/app/api/v1/workflows/workflow-graph';
import { queryDb } from '@/lib/db';
import { loadFilePayload } from '@/lib/files';
import { parseFileText } from '@/lib/file-parse';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import { newId } from '@/kernel/util';
import type { DeterministicStepResult, DeterministicStepSpec } from './contracts';

/**
 * 选择形态 A 实际执行的图：调用方显式传入的图优先，缺失时才回落到查库结果。
 * 锁定版本与当前图可能不同，已传入的版本不允许被库里的当前图覆盖。
 */
export function pickDeterministicGraph(preferred: unknown, fallback: unknown): GraphData | null {
  for (const candidate of [preferred, fallback]) {
    if (candidate && typeof candidate === 'object' && Array.isArray((candidate as GraphData).nodes)) {
      return candidate as GraphData;
    }
  }
  return null;
}

/**
 * 形态 A 适配层：内核调度 → 图执行 → 映射/审批。
 *
 * 执行链路的硬约束（双轨切换后）：
 *   - 只调用 runWorkflowGraph（不写旧 workflow_runs / workflow_node_runs），
 *     运行记录只落 kernel_instances；旧 executeWorkflow 不在执行链路里；
 *   - runId 由内核签发（krun_<instanceId>），SSE 事件与断点恢复共用同一 key；
 *   - 人类节点挂起时把作用域快照写进 kernel_checkpoints，恢复只依赖内核表。
 *
 * 失败语义：图校验失败 / 节点失败 → status=failed，错误原样带回，不吞。
 */
export async function runDeterministicStep(
  ctx: KernelContext,
  spec: DeterministicStepSpec,
  input: Record<string, unknown>,
): Promise<DeterministicStepResult> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '形态 A 必须在实例上下文内执行');
  }

  let graph = pickDeterministicGraph(spec.graph, null);
  if (!graph) {
    const { rows } = await queryDb<{ graph_json: GraphData }>(
      `SELECT graph_json FROM workflows WHERE id = $1 LIMIT 1`,
      [spec.workflowId],
    );
    graph = pickDeterministicGraph(rows[0]?.graph_json, null);
  }
  if (!graph) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', `形态 A 引用的工作流不存在或图为空：${spec.workflowId}`, {
      details: { stepId: spec.stepId, workflowId: spec.workflowId },
    });
  }

  const result = await runWorkflowGraph(spec.workflowId, graph, input, {
    actorUserId: ctx.actor.id,
    teamId: ctx.actor.teamId,
    runId: ctx.runId ?? undefined,
    // 文件节点依赖磁盘读取能力（与旧入口保持一致）
    loadFileBytes: loadFilePayload,
    parseFile: parseFileText,
    // 内核托管：节点快照落 kernel_checkpoints，供人类节点恢复（不写旧表）
    onCheckpoint: async (nodeId, snapshot) => {
      await ctx.checkpoints.save({
        runId: ctx.runId ?? undefined,
        flowKey: 'shape_a',
        stepIndex: 0,
        stepId: nodeId,
        input: snapshot,
        status: 'running',
      });
    },
  });

  const runId = ctx.runId ?? result.runId;
  const runStatus =
    result.status === 'waiting_human' ? 'waiting_human' : result.status === 'failed' ? 'failed' : 'success';

  await queryDb(
    `INSERT INTO shape_a_runs (id, instance_id, tenant_id, step_id, workflow_id, run_id, status, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
     ON CONFLICT (instance_id, step_id) DO UPDATE
       SET run_id = EXCLUDED.run_id, status = EXCLUDED.status, updated_at = NOW()`,
    [newId('sa'), ctx.instanceId, ctx.tenantId, spec.stepId, spec.workflowId, runId, runStatus],
  );

  await ctx.trace.event('run_linked', 'shape_a.run', {
    run_id: runId,
    step_id: spec.stepId,
    workflow_id: spec.workflowId,
    status: result.status,
  });

  if (result.status === 'failed') {
    return {
      runId,
      status: 'failed',
      error: result.errorMessage ?? '工作流执行失败',
    };
  }

  if (result.status === 'waiting_human' && result.waitingNodeId) {
    const approval = await ctx.approval.open({
      instanceId: ctx.instanceId,
      stepId: spec.approvalStepId ?? spec.stepId,
      runId,
      nodeId: result.waitingNodeId,
      prompt: spec.prompt,
      payload: { step_id: spec.stepId, workflow_id: spec.workflowId },
      assigneeRule: spec.assigneeRule,
      timeoutSeconds: spec.timeoutSeconds,
      timeoutAction: spec.timeoutAction,
    });
    await ctx.trace.event('approval_opened', 'shape_a.waiting_approval', {
      run_id: runId,
      node_id: result.waitingNodeId,
      approval_id: approval.id,
    });
    return {
      runId,
      status: 'waiting_approval',
      approvalId: approval.id,
      waitingNodeId: result.waitingNodeId,
    };
  }

  return { runId, status: 'completed', output: result.finalOutput };
}
