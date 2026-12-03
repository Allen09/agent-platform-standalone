import { randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { buildDeniedAudit } from '@/kernel/audit';
import { datasetDenialStatus } from '@/kernel/datasets/access';
import { KernelError, type KernelErrorCode } from '@/kernel/errors';
import { runBoundedLoop } from '@/shapes/b-bounded-loop';
import type { BoundedActionIntent, BoundedDecide } from '@/shapes/b-bounded-loop/contracts';
import { ANALYTICS_DATASET, ANALYTICS_TOOL } from './tools';

const STEP_ID = 'insight';

interface SalesOutput {
  ok?: boolean;
  answer?: string;
  rows?: Array<{ region: string; total_cents: number; order_count: number }>;
  row_count?: number;
  total_cents?: number;
  region_count?: number;
  scan_bytes?: number;
  error_code?: string;
  message?: string;
}

interface ProbeOutput {
  ok?: boolean;
  budget_blocked?: boolean;
  error_code?: string | null;
  message?: string;
}

/**
 * 经营分析问答（形态 B）。
 *
 * 决策链完全由上一轮工具结果驱动：
 *   1. analytics.sales_query —— 走数据集治理，租户行过滤由内核注入；
 *   2. analytics.scan_probe  —— 固定超小扫描预算，验证预算闸门；
 *   3. 汇总两轮结果作答。
 *
 * 工具失败不让 loop 直接 failed：sales_query 内部把异常转成 ok=false，
 * decide 收到后主动 finish，保留可读原因。
 */
export async function onQuestion(
  ctx: KernelContext,
  input: Record<string, unknown>,
): Promise<unknown> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '经营分析入口必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const question = String(input.question ?? input.query ?? '本期各区域销售额如何？');

  let sales: SalesOutput | null = null;

  const decide: BoundedDecide = async (_innerCtx, state) => {
    if (state.turn === 1) {
      return { action: 'tool', tool: ANALYTICS_TOOL.salesQuery, args: { question } };
    }
    const last = state.history[state.history.length - 1];
    const scratch = (state.scratch ?? {}) as Record<string, unknown>;

    if (last?.tool === ANALYTICS_TOOL.salesQuery) {
      const output = scratch as SalesOutput;
      if (output.ok !== true) {
        return {
          action: 'finish',
          output: {
            status: 'failed',
            stage: 'sales_query',
            error_code: output.error_code ?? 'DATASET_QUERY_FAILED',
            message: output.message ?? null,
          },
        };
      }
      sales = output;
      return { action: 'tool', tool: ANALYTICS_TOOL.scanProbe, args: { note: 'scan budget probe' } };
    }

    if (last?.tool === ANALYTICS_TOOL.scanProbe) {
      const probe = scratch as ProbeOutput;
      const intent: BoundedActionIntent = {
        action: 'finish',
        output: {
          status: 'completed',
          answer: sales?.answer ?? '',
          sales,
          scan_budget: {
            blocked: probe.budget_blocked === true,
            error_code: probe.error_code ?? null,
            message: probe.message ?? null,
          },
        },
      };
      return intent;
    }

    return { action: 'fail', reason: `unexpected_previous_tool:${last?.tool ?? 'none'}` };
  };

  const loop = await runBoundedLoop(
    ctx,
    {
      stepId: STEP_ID,
      budget: {
        maxSteps: 4,
        maxToolCalls: 4,
        maxDurationMs: 15_000,
        maxCostUnits: 8,
        repeatThreshold: 3,
        maxNoProgressSteps: 2,
      },
      stepCost: 1,
      decide,
    },
    { question },
  );

  const output = (loop.output ?? {}) as {
    status?: string;
    answer?: string;
    sales?: SalesOutput;
    scan_budget?: { blocked?: boolean; error_code?: string | null };
    error_code?: string;
    message?: string;
  } & Record<string, unknown>;
  const completed = loop.status === 'completed' && output.status === 'completed';
  const budgetBlocked = output.scan_budget?.blocked === true;

  // 数据集越权/跨租户：与其它资源统一为 403/404，而不是“场景 200 + 业务失败”。
  const denialCode = output.error_code ?? '';
  const denialStatus = datasetDenialStatus(denialCode);
  if (denialStatus !== null) {
    await ctx.audit
      .append(
        buildDeniedAudit({
          action: 'analytics.query.denied',
          actor: { id: ctx.actor.id, role: ctx.actor.role },
          resourceType: 'analytics_dataset',
          resourceId: instanceId,
          instanceId,
          runId: loop.sessionId,
          reason: denialCode,
          payload: {
            question,
            dataset: ANALYTICS_DATASET.sales,
            error_code: denialCode,
            message: output.message ?? null,
          },
        }),
      )
      .catch(() => undefined);
    throw new KernelError(denialCode as KernelErrorCode, output.message ?? '数据集查询被拒绝', {
      status: denialStatus,
      details: { dataset: ANALYTICS_DATASET.sales, error_code: denialCode },
    });
  }

  await queryDb(
    `INSERT INTO scn_analytics_insight_queries
       (id, tenant_id, instance_id, question, answer, row_count, budget_blocked, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [
      `anq_${randomUUID()}`,
      ctx.tenantId,
      instanceId,
      question,
      output.answer ?? null,
      output.sales?.row_count ?? 0,
      budgetBlocked,
      JSON.stringify({
        session_id: loop.sessionId,
        status: loop.status,
        stop_reason: loop.stopReason,
        steps: loop.steps,
        tool_calls: loop.toolCalls,
        cost_units: loop.costUnits,
        sales: output.sales ?? null,
        scan_budget: output.scan_budget ?? null,
        error: loop.error ?? null,
      }),
    ],
  );

  await ctx.audit.append({
    category: completed ? 'decision' : 'error',
    action: completed ? 'analytics.query.decision' : 'analytics.query.failed',
    actor: { id: ctx.actor.id, role: ctx.actor.role },
    resourceType: 'analytics_dataset',
    resourceId: instanceId,
    instanceId,
    runId: loop.sessionId,
    result: completed ? 'success' : 'failure',
    payload: {
      question,
      answer: output.answer ?? null,
      row_count: output.sales?.row_count ?? 0,
      budget_blocked: budgetBlocked,
      steps: loop.steps,
      tool_calls: loop.toolCalls,
      cost_units: loop.costUnits,
      stop_reason: loop.stopReason,
      error: loop.error ?? null,
    },
  });

  if (completed) {
    await ctx.instances.transition(instanceId, 'answered', {
      actor: ctx.actor,
      reason: 'analytics_answered',
      event: 'answered',
    });
  } else {
    await ctx.instances.transition(instanceId, 'rejected', {
      actor: ctx.actor,
      reason: 'analytics_failed',
      event: 'failed',
    });
  }

  return {
    status: completed ? 'completed' : 'failed',
    question,
    answer: output.answer ?? null,
    sales: output.sales ?? null,
    scan_budget: output.scan_budget ?? null,
    steps: loop.steps,
    tool_calls: loop.toolCalls,
    cost_units: loop.costUnits,
    stop_reason: loop.stopReason,
    error: loop.error ?? output.message ?? null,
  };
}
