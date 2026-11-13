import { queryDb, apiSuccess, apiError } from '@/lib/db';

// GET /api/v1/workflows/runs/:runId - 运行详情（含节点执行）
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId } = await params;

    // 画布运行已切到内核：明细来自内核实例 + 画布映射，不再回放旧运行表
    if (runId.startsWith('krun_')) {
      const mapped = await queryDb<Record<string, unknown>>(
        `SELECT * FROM scn_canvas_workflow_runs WHERE run_id = $1 LIMIT 1`,
        [runId],
      );
      const m = mapped.rows[0];
      if (!m) return apiError('运行记录不存在', 404, 404);
      const instRes = await queryDb<Record<string, unknown>>(
        `SELECT * FROM kernel_instances_all WHERE id = $1 LIMIT 1`,
        [m.instance_id as string],
      );
      const inst = instRes.rows[0];
      const outcome = inst?.outcome ? String(inst.outcome) : null;
      const status =
        outcome === 'failed'
          ? 'failed'
          : outcome === 'succeeded'
            ? 'success'
            : m.status === 'failed' || m.status === 'success'
              ? String(m.status)
              : 'running';
      const startedAt = m.started_at ? new Date(m.started_at as string) : null;
      const finishedAt = m.finished_at ? new Date(m.finished_at as string) : null;
      return apiSuccess({
        id: runId,
        workflow_id: m.workflow_id,
        status,
        waiting_node_id: null,
        trigger_input: (inst?.payload as Record<string, unknown>) ?? null,
        final_output: null,
        error_message: m.error_message ?? null,
        started_at: startedAt ? startedAt.toISOString() : '',
        finished_at: finishedAt ? finishedAt.toISOString() : null,
        duration_ms:
          startedAt && finishedAt ? finishedAt.getTime() - startedAt.getTime() : null,
        run_kind: 'canvas',
        team_id: m.tenant_id ?? null,
        root_run_id: runId,
        blackboard_ops: [],
        node_runs: [],
        history_policy: 'purged',
      });
    }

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
