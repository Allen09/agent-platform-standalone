import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import { startWorkflowRun, type GraphData } from '../../engine';

export const runtime = 'nodejs';

// POST /api/v1/workflows/:id/run - 触发工作流执行（异步，立即返回 running）
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const triggerInput = body.input ?? body.inputs ?? {};

    // 读取工作流
    const wfRes = await queryDb('SELECT * FROM workflows WHERE id = $1', [id]);
    if (wfRes.rows.length === 0) {
      return apiError('工作流不存在', 404, 404);
    }
    const wf = wfRes.rows[0] as Record<string, unknown>;
    const graphJson = wf.graph_json as unknown;
    const graph = graphJson as GraphData;

    if (!graph.nodes || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
      return apiError('工作流为空，无法执行', 1, 400);
    }

    // 异步启动：立即返回 run_id 和 running 状态
    // 执行过程通过事件总线推送，前端可通过 SSE 订阅 /runs/{runId}/events
    const actor = await getCurrentUser(request).catch(() => null);
    const result = await startWorkflowRun(id, graph, triggerInput, actor ? { actorUserId: actor.id } : {});
    await queryDb(`UPDATE workflow_runs SET trigger_source = 'manual' WHERE id = $1`, [result.runId]);

    if (actor) {
      await recordAudit({
        action: AUDIT.WORKFLOW_RUN,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'workflow_run',
        resourceId: result.runId,
        result: result.status === 'running' ? 'success' : 'failure',
        detail: {
          workflow_id: id,
          trigger_input: triggerInput,
        },
        errorMsg: result.status === 'failed' ? result.errorMessage : null,
      });
    }

    return apiSuccess(
      {
        run_id: result.runId,
        status: result.status,
        trigger_input: triggerInput,
        started_at: result.startedAt.toISOString(),
        error_message: result.status === 'failed' ? result.errorMessage : undefined,
      },
      result.status === 'running' ? '已开始执行' : '执行失败',
    );
  } catch (err) {
    console.error('[workflows/:id/run POST] error:', err);
    return apiError('执行工作流失败', 1, 500);
  }
}
