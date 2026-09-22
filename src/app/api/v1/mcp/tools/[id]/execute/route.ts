import { queryDb, apiSuccess, apiError } from '@/lib/db';

// POST /api/v1/mcp/tools/:id/execute - 执行工具
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const inputArgs = body.input_args ?? body.arguments ?? body.args ?? body ?? {};

    const toolResult = await queryDb('SELECT * FROM mcp_tools WHERE id = $1', [id]);
    if (toolResult.rows.length === 0) {
      return apiError('工具不存在', 404, 404);
    }

    const tool = toolResult.rows[0] as Record<string, unknown>;
    if (tool.status !== 'enabled') {
      return apiError('工具已禁用，无法执行', 1, 400);
    }

    const sourceService = tool.source_service as string;
    const connResult = await queryDb(
      'SELECT id, status, transport, url FROM mcp_connections WHERE name = $1 LIMIT 1',
      [sourceService],
    );

    if (connResult.rows.length === 0) {
      return apiError(
        `工具执行失败：未找到所属 MCP 连接「${sourceService}」，请先在连接管理中配置`,
        2,
        400,
      );
    }

    const conn = connResult.rows[0] as Record<string, unknown>;
    if (conn.status !== 'connected') {
      return apiError(
        `工具执行失败：所属 MCP 连接「${sourceService}」当前状态为 ${conn.status}，未就绪，请先检查连接`,
        3,
        400,
      );
    }

    // 当前版本未接入真实 MCP 客户端调用，返回连接未就绪的可读错误
    // 后续接入 FastMCP/SDK 时在此处替换为真实调用
    return apiSuccess(
      {
        tool_id: id,
        tool_name: tool.name,
        source_service: sourceService,
        executed: false,
        input: inputArgs,
        result: null,
        error: `工具「${tool.name}」的 MCP 客户端调用尚未接入，当前为桩实现。`,
      },
      '工具执行接口（桩）',
    );
  } catch (err) {
    console.error('[mcp/tools/:id/execute] error:', err);
    return apiError(err instanceof Error ? err.message : '执行工具失败', 1, 500);
  }
}
