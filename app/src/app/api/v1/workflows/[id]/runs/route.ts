import { queryDb, apiSuccess, apiError } from '@/lib/db';

// GET /api/v1/workflows/:id/runs - 运行历史列表
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const limit = Math.min(Number(searchParams.get('limit') || 20), 100);

    const result = await queryDb(
      `SELECT * FROM workflow_runs
       WHERE workflow_id = $1
       ORDER BY started_at DESC
       LIMIT $2`,
      [id, limit],
    );

    const runs = (result.rows as Record<string, unknown>[]).map((r) => ({
      id: r.id,
      status: r.status,
      started_at: r.started_at ? new Date(r.started_at as string).toISOString() : '',
      finished_at: r.finished_at ? new Date(r.finished_at as string).toISOString() : null,
      duration_ms: r.duration_ms ?? null,
      error_message: r.error_message,
    }));

    return apiSuccess(runs);
  } catch (err) {
    console.error('[workflows/:id/runs GET] error:', err);
    return apiError('获取运行历史失败', 1, 500);
  }
}
