import { queryDb, apiError, apiSuccess, fixNumericFields } from '@/lib/db';
import type { MCPTool, ToolParam } from '@/lib/types';

const TOOL_NUMERIC_FIELDS = ['param_count', 'today_calls', 'success_rate', 'avg_latency_ms'];

function rowToTool(row: Record<string, unknown>): MCPTool {
  const r = fixNumericFields(row, TOOL_NUMERIC_FIELDS);
  const inputSchemaRaw = r.input_schema as Array<Record<string, unknown>> | undefined;
  return {
    id: r.id as string,
    name: r.name as string,
    description: (r.description as string) || '',
    param_count: (r.param_count as number) || 0,
    source_service: (r.source_service as string) || '',
    visibility: (r.visibility as MCPTool['visibility']) || 'model_visible',
    status: (r.status as MCPTool['status']) || 'enabled',
    inputSchema: Array.isArray(inputSchemaRaw)
      ? (inputSchemaRaw as unknown as ToolParam[])
      : [],
    today_calls: (r.today_calls as number) || 0,
    success_rate: (r.success_rate as number) || 0,
    avg_latency_ms: (r.avg_latency_ms as number) || 0,
  };
}

// GET /api/v1/mcp/tools/:id - 工具详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('SELECT * FROM mcp_tools WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return apiError('工具不存在', 404, 404);
    }
    const tool = rowToTool(result.rows[0] as Record<string, unknown>);
    return apiSuccess(tool);
  } catch (err) {
    console.error('[mcp/tools/:id GET] error:', err);
    return apiError('获取工具详情失败', 1, 500);
  }
}

// POST /api/v1/mcp/tools/:id - 执行工具
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const inputArgs = body.input_args ?? body.arguments ?? body ?? {};

    const toolResult = await queryDb('SELECT * FROM mcp_tools WHERE id = $1', [id]);
    if (toolResult.rows.length === 0) {
      return apiError('工具不存在', 404, 404);
    }

    const tool = toolResult.rows[0] as Record<string, unknown>;
    if (tool.status !== 'enabled') {
      return apiError('工具已禁用，无法执行', 1, 400);
    }

    // 查找所属 MCP 连接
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
    return apiError(
      `工具执行失败：所属 MCP 连接「${sourceService}」的客户端调用尚未接入，当前为只读模式`,
      4,
      501,
    );
  } catch (err) {
    console.error('[mcp/tools/:id POST] error:', err);
    return apiError('执行工具失败', 1, 500);
  }
}

// PUT /api/v1/mcp/tools/:id - 更新工具
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json();

    const existing = await queryDb('SELECT id FROM mcp_tools WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return apiError('工具不存在', 404, 404);
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (body.name !== undefined) {
      fields.push(`name = $${paramIndex}`);
      values.push(body.name);
      paramIndex++;
    }
    if (body.description !== undefined) {
      fields.push(`description = $${paramIndex}`);
      values.push(body.description);
      paramIndex++;
    }
    if (body.source_service !== undefined) {
      fields.push(`source_service = $${paramIndex}`);
      values.push(body.source_service);
      paramIndex++;
    }
    if (body.visibility !== undefined) {
      fields.push(`visibility = $${paramIndex}`);
      values.push(body.visibility);
      paramIndex++;
    }
    if (body.status !== undefined) {
      fields.push(`status = $${paramIndex}`);
      values.push(body.status);
      paramIndex++;
    }
    if (body.inputSchema !== undefined) {
      fields.push(`input_schema = $${paramIndex}::jsonb`);
      values.push(JSON.stringify(body.inputSchema));
      fields.push(`param_count = $${paramIndex}`);
      values.push(body.inputSchema.length);
      paramIndex++;
    }

    values.push(id);
    const result = await queryDb(
      `UPDATE mcp_tools SET ${fields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values,
    );

    const updated = rowToTool(result.rows[0] as Record<string, unknown>);
    return apiSuccess(updated, '更新成功');
  } catch (err) {
    console.error('[mcp/tools/:id PUT] error:', err);
    return apiError('更新工具失败', 1, 500);
  }
}

// DELETE /api/v1/mcp/tools/:id - 删除工具
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('DELETE FROM mcp_tools WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return apiError('工具不存在', 404, 404);
    }
    return apiSuccess(null, '删除成功');
  } catch (err) {
    console.error('[mcp/tools/:id DELETE] error:', err);
    return apiError('删除工具失败', 1, 500);
  }
}
