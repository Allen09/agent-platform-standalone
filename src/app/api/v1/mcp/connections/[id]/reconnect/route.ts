import { queryDb, apiError, apiSuccess } from '@/lib/db';

// POST /api/v1/mcp/connections/:id/reconnect - 手动重连
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('SELECT * FROM mcp_connections WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return apiError('连接不存在', 404, 404);
    }

    const conn = result.rows[0] as Record<string, unknown>;

    // 桩实现：模拟连接测试，50% 成功
    const latency = 300 + Math.floor(Math.random() * 700);
    await new Promise((resolve) => setTimeout(resolve, latency));

    const success = Math.random() > 0.5;

    if (success) {
      await queryDb(
        "UPDATE mcp_connections SET status = 'connected', last_connected_at = NOW(), error_message = '' WHERE id = $1",
        [id],
      );
      return apiSuccess(
        { status: 'connected', connection_id: id, latency_ms: latency },
        '连接成功',
      );
    } else {
      const errorMsg = 'Connection timeout: 无法连接到目标服务器';
      await queryDb(
        "UPDATE mcp_connections SET status = 'error', error_message = $1 WHERE id = $2",
        [errorMsg, id],
      );
      return apiSuccess(
        { status: 'error', connection_id: id, error: errorMsg },
        '连接失败',
      );
    }
  } catch (err) {
    console.error('[mcp/connections/:id/reconnect POST] error:', err);
    return apiError('重连失败', 1, 500);
  }
}
