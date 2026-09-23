import { NextResponse } from 'next/server';
import { queryDb, apiSuccess, apiError } from '@/lib/db';

export const runtime = 'nodejs';

/**
 * GET /api/v1/workflows/runs/{runId}/checkpoints
 * 获取该 run 的检查点列表（按创建时间倒序）
 * 默认不返回 state_json（太大），需要详情传 include_state=true
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId } = await params;

    // 简单校验 run 存在
    const runRes = await queryDb('SELECT id FROM workflow_runs WHERE id = $1', [runId]);
    if (runRes.rows.length === 0) {
      return apiError('运行记录不存在', 404, 404);
    }

    const url = new URL(_request.url);
    const includeState = url.searchParams.get('include_state') === 'true';

    const selectFields = includeState
      ? 'id, run_id, node_id, iteration, state_json, created_at'
      : 'id, run_id, node_id, iteration, created_at';

    const res = await queryDb(
      `SELECT ${selectFields} FROM workflow_checkpoints WHERE run_id = $1 ORDER BY created_at ASC, id ASC`,
      [runId],
    );

    const list = (res.rows as Array<Record<string, unknown>>).map((row) => ({
      id: row.id as string,
      run_id: row.run_id as string,
      node_id: row.node_id as string,
      iteration: (row.iteration as number | null) ?? null,
      created_at: row.created_at,
      ...(includeState ? { state_json: row.state_json } : {}),
    }));

    return apiSuccess(list);
  } catch (err) {
    console.error('[checkpoints] GET error:', err);
    return apiError('获取检查点失败', 1, 500);
  }
}
