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

// GET /api/v1/mcp/tools - 工具列表
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const keyword = searchParams.get('keyword') || '';
    const source = searchParams.get('source') || '';
    const visibility = searchParams.get('visibility') || '';
    const status = searchParams.get('status') || '';

    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (keyword) {
      conditions.push(`(name ILIKE $${paramIndex} OR description ILIKE $${paramIndex})`);
      params.push(`%${keyword}%`);
      paramIndex++;
    }
    if (source && source !== 'all') {
      conditions.push(`source_service = $${paramIndex}`);
      params.push(source);
      paramIndex++;
    }
    if (visibility && visibility !== 'all') {
      conditions.push(`visibility = $${paramIndex}`);
      params.push(visibility);
      paramIndex++;
    }
    if (status && status !== 'all') {
      conditions.push(`status = $${paramIndex}`);
      params.push(status);
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await queryDb(
      `SELECT * FROM mcp_tools ${whereClause} ORDER BY name ASC`,
      params,
    );

    const list = result.rows.map((row) => rowToTool(row as Record<string, unknown>));
    return apiSuccess(list);
  } catch (err) {
    console.error('[mcp/tools GET] error:', err);
    return apiError('获取工具列表失败', 1, 500);
  }
}

// POST /api/v1/mcp/tools - 新增工具
export async function POST(request: Request) {
  try {
    const body = await request.json();

    if (!body.name) {
      return apiError('工具名称不能为空', 1, 400);
    }

    const inputSchema = body.inputSchema || [];
    const paramCount = Array.isArray(inputSchema) ? inputSchema.length : 0;

    // 生成 ID
    const toolId = 'tool-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

    const result = await queryDb(
      `INSERT INTO mcp_tools (
        id, name, description, param_count, source_service, visibility, status, input_schema
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
      RETURNING *`,
      [
        toolId,
        body.name,
        body.description || '',
        paramCount,
        body.source_service || '',
        body.visibility || 'model_visible',
        body.status || 'enabled',
        JSON.stringify(inputSchema),
      ],
    );

    const newTool = rowToTool(result.rows[0] as Record<string, unknown>);
    return apiSuccess(newTool, '创建成功');
  } catch (err) {
    console.error('[mcp/tools POST] error:', err);
    return apiError('创建工具失败', 1, 500);
  }
}
