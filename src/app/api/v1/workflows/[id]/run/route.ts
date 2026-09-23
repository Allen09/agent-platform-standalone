import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { executeWorkflow, type GraphData } from '../../engine';

export const runtime = 'nodejs';

// POST /api/v1/workflows/:id/run - 执行工作流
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

    const result = await executeWorkflow(id, graph, triggerInput);

    return apiSuccess(
      {
        run_id: result.runId,
        status: result.status,
        trigger_input: triggerInput,
        final_output: result.finalOutput,
        error_message: result.errorMessage,
        started_at: result.startedAt.toISOString(),
        finished_at: result.finishedAt.toISOString(),
        duration_ms: result.durationMs,
        node_runs: result.nodeResults.map((n: { nodeId: string; nodeType: string; status: string; input?: unknown; output?: unknown; error?: string; durationMs?: number; iteration?: number }) => ({
          node_id: n.nodeId,
          node_type: n.nodeType,
          status: n.status,
          input: n.input,
          output: n.output,
          error: n.error,
          duration_ms: n.durationMs,
          iteration: n.iteration,
        })),
      },
      result.status === 'success' ? '执行成功' : '执行失败',
    );
  } catch (err) {
    console.error('[workflows/:id/run POST] error:', err);
    return apiError('执行工作流失败', 1, 500);
  }
}
