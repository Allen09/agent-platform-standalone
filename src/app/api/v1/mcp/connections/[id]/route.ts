import { queryDb, apiError, apiSuccess } from '@/lib/db';
import type { MCPConnection } from '@/lib/types';

function rowToConnection(row: Record<string, unknown>): MCPConnection {
  return {
    id: row.id as string,
    name: row.name as string,
    transport: (row.transport as MCPConnection['transport']) || 'sse',
    url: (row.url as string) || '',
    command: (row.command as string) || '',
    auth_type: (row.auth_type as MCPConnection['auth_type']) || 'none',
    status: (row.status as MCPConnection['status']) || 'disconnected',
    last_connected_at: row.last_connected_at
      ? new Date(row.last_connected_at as string).toISOString()
      : '',
    error_message: (row.error_message as string) || '',
    created_at: row.created_at
      ? new Date(row.created_at as string).toISOString()
      : '',
  };
}

// GET /api/v1/mcp/connections/:id - 连接详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('SELECT * FROM mcp_connections WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return apiError('连接不存在', 404, 404);
    }
    const conn = rowToConnection(result.rows[0] as Record<string, unknown>);
    return apiSuccess(conn);
  } catch (err) {
    console.error('[mcp/connections/:id GET] error:', err);
    return apiError('获取连接详情失败', 1, 500);
  }
}

// PUT /api/v1/mcp/connections/:id - 更新连接
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json();

    const existing = await queryDb('SELECT id FROM mcp_connections WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return apiError('连接不存在', 404, 404);
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    const updateable = ['name', 'transport', 'url', 'command', 'auth_type', 'status'];
    for (const field of updateable) {
      if (body[field] !== undefined) {
        fields.push(`${field} = $${paramIndex}`);
        values.push(body[field]);
        paramIndex++;
      }
    }

    values.push(id);
    const result = await queryDb(
      `UPDATE mcp_connections SET ${fields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values,
    );

    const updated = rowToConnection(result.rows[0] as Record<string, unknown>);
    return apiSuccess(updated, '更新成功');
  } catch (err) {
    console.error('[mcp/connections/:id PUT] error:', err);
    return apiError('更新连接失败', 1, 500);
  }
}

// DELETE /api/v1/mcp/connections/:id - 删除连接
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb(
      'DELETE FROM mcp_connections WHERE id = $1 RETURNING id',
      [id],
    );
    if (result.rows.length === 0) {
      return apiError('连接不存在', 404, 404);
    }
    return apiSuccess(null, '删除成功');
  } catch (err) {
    console.error('[mcp/connections/:id DELETE] error:', err);
    return apiError('删除连接失败', 1, 500);
  }
}
