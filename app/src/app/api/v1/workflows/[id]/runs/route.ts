import { queryDb, apiSuccess, apiError } from '@/lib/db';

// GET /api/v1/workflows/:id/runs - 运行历史列表
//
// 双轨切换后：旧 workflow_runs 不再展示（历史按策略清理），
// 新记录来自「画布 → 内核实例」映射表 + kernel_instances；
// 表不存在或查询失败时返回空列表，保证画布不白屏。
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const limit = Math.min(Number(searchParams.get('limit') || 20), 100);

    const result = await queryDb<Record<string, unknown>>(
      `SELECT c.run_id AS id, c.status AS canvas_status, c.tenant_id,
              c.started_at, c.finished_at, c.error_message,
              i.state AS instance_state, i.outcome AS instance_outcome
         FROM scn_canvas_workflow_runs c
         LEFT JOIN kernel_instances_all i ON i.id = c.instance_id
        WHERE c.workflow_id = $1
        ORDER BY c.started_at DESC
        LIMIT $2`,
      [id, limit],
    ).catch(() => ({ rows: [] as Record<string, unknown>[] }));

    const runs = (result.rows as Record<string, unknown>[]).map((r) => {
      const outcome = r.instance_outcome ? String(r.instance_outcome) : null;
      const status =
        outcome === 'failed'
          ? 'failed'
          : outcome === 'succeeded'
            ? 'success'
            : String(r.canvas_status) === 'failed' || String(r.canvas_status) === 'success'
              ? String(r.canvas_status)
              : 'running';
      const startedAt = r.started_at ? new Date(r.started_at as string) : null;
      const finishedAt = r.finished_at ? new Date(r.finished_at as string) : null;
      return {
        id: String(r.id),
        status,
        started_at: startedAt ? startedAt.toISOString() : '',
        finished_at: finishedAt ? finishedAt.toISOString() : null,
        duration_ms: startedAt && finishedAt ? finishedAt.getTime() - startedAt.getTime() : null,
        error_message: r.error_message ?? null,
      };
    });

    return apiSuccess(runs);
  } catch (err) {
    console.error('[workflows/:id/runs GET] error:', err);
    return apiError('获取运行历史失败', 1, 500);
  }
}
