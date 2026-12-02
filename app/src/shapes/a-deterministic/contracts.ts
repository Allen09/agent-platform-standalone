import type { KernelContext } from '@/kernel/contracts';

/**
 * 形态 A（确定性编排）契约。
 * 场景只依赖本文件：给 step + 输入，拿到 run 结果或等待审批。
 */
export interface DeterministicStepSpec {
  /** manifest 中的步骤 id（用于 shape_a_runs 幂等键） */
  stepId: string;
  /** workflows.id */
  workflowId: string;
  /** 调用方显式传入的图（优先于按 workflowId 查 workflows.graph_json） */
  graph?: unknown;
  /** 等待审批时对应的形态 E 步骤 id */
  approvalStepId?: string;
  assigneeRule?: string;
  timeoutSeconds?: number;
  timeoutAction?: 'approve' | 'reject' | 'escalate';
  prompt?: string;
}

export interface DeterministicStepResult {
  runId: string;
  status: 'completed' | 'waiting_approval' | 'failed';
  output?: unknown;
  approvalId?: string;
  waitingNodeId?: string;
  error?: string;
}

export type DeterministicStepRunner = (
  ctx: KernelContext,
  spec: DeterministicStepSpec,
  input: Record<string, unknown>,
) => Promise<DeterministicStepResult>;
