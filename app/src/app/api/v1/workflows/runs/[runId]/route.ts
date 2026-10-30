import { queryDb, apiSuccess, apiError } from '@/lib/db';

// GET /api/v1/workflows/runs/:runId - 运行详情（含节点执行）
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId } = await params;

    const runRes = await queryDb('SELECT * FROM workflow_runs WHERE id = $1', [runId]);
    if (runRes.rows.length === 0) {
      return apiError('运行记录不存在', 404, 404);
    }

    const r = runRes.rows[0] as Record<string, unknown>;

    const nodesRes = await queryDb(
      `SELECT * FROM workflow_node_runs WHERE run_id = $1 ORDER BY started_at ASC`,
      [runId],
    );

    // 黑板轨迹（按顶层 root_run_id 归集，便于 agent_call/parallel 下钻还原）
    const rootRunId = (r.root_run_id as string | null) ?? runId;
    const bbRes = await queryDb(
      `SELECT id, run_id, team_id, op, key, value, by_node, by_agent, created_at
         FROM blackboard_ops WHERE run_id = $1 ORDER BY created_at ASC, id ASC`,
      [rootRunId],
    ).catch(() => ({ rows: [] }));

    const nodeRuns = (nodesRes.rows as Record<string, unknown>[]).map((n) => ({
      id: n.id,
      node_id: n.node_id,
      node_type: n.node_type,
      status: n.status,
      input: n.input,
      output: n.output,
      error: n.error,
      started_at: n.started_at ? new Date(n.started_at as string).toISOString() : '',
      finished_at: n.finished_at ? new Date(n.finished_at as string).toISOString() : '',
      duration_ms: n.duration_ms,
      iteration: n.iteration,
      branch_id: n.branch_id ?? null,
      scope_path: n.scope_path ?? null,
      parent_node_run_id: n.parent_node_run_id ?? null,
      child_run_id: n.child_run_id ?? null,
      subgraph_run_id: n.subgraph_run_id ?? null,
      subgraph_instance_id: n.subgraph_instance_id ?? null,
      sub_workflow_id: n.sub_workflow_id ?? null,
      agent_id: n.agent_id ?? null,
      agent_name: n.agent_name ?? null,
      agent_instance_id: n.agent_instance_id ?? null,
      caller_node_run_id: n.caller_node_run_id ?? null,
    }));

    return apiSuccess({
      id: r.id,
      workflow_id: r.workflow_id,
      status: r.status,
      waiting_node_id: r.waiting_node_id ?? null,
      trigger_input: r.trigger_input,
      final_output: r.final_output,
      error_message: r.error_message,
      started_at: r.started_at ? new Date(r.started_at as string).toISOString() : '',
      finished_at: r.finished_at ? new Date(r.finished_at as string).toISOString() : null,
      duration_ms: r.duration_ms ?? null,
      run_kind: r.run_kind ?? 'workflow',
      team_id: r.team_id ?? null,
      root_run_id: rootRunId,
      blackboard_ops: bbRes.rows,
      node_runs: nodeRuns,
    });
  } catch (err) {
    console.error('[workflows/runs/:runId GET] error:', err);
    return apiError('获取运行详情失败', 1, 500);
  }
}
