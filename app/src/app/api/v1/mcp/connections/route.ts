import { NextResponse } from 'next/server';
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

// GET /api/v1/mcp/connections - 连接列表
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const keyword = searchParams.get('keyword') || '';
    const status = searchParams.get('status') || '';
    const transport = searchParams.get('transport') || '';

    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (keyword) {
      conditions.push(`(name ILIKE $${paramIndex} OR url ILIKE $${paramIndex})`);
      params.push(`%${keyword}%`);
      paramIndex++;
    }
    if (status && status !== 'all') {
      conditions.push(`status = $${paramIndex}`);
      params.push(status);
      paramIndex++;
    }
    if (transport && transport !== 'all') {
      conditions.push(`transport = $${paramIndex}`);
      params.push(transport);
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await queryDb(
      `SELECT * FROM mcp_connections ${whereClause} ORDER BY created_at DESC`,
      params,
    );

    const list = result.rows.map((row) => rowToConnection(row as Record<string, unknown>));
    return NextResponse.json({ code: 0, msg: 'success', data: list });
  } catch (err) {
    console.error('[mcp/connections GET] error:', err);
    return apiError('获取连接列表失败', 1, 500);
  }
}

// POST /api/v1/mcp/connections - 新增连接
export async function POST(request: Request) {
  try {
    const body = await request.json();

    if (!body.name) {
      return apiError('连接名称不能为空', 1, 400);
    }

    // 生成 ID
    const connId = 'conn-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

    const result = await queryDb(
      `INSERT INTO mcp_connections (
        id, name, transport, url, command, auth_type, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *`,
      [
        connId,
        body.name,
        body.transport || 'sse',
        body.url || '',
        body.command || '',
        body.auth_type || 'none',
        'disconnected',
      ],
    );

    const newConn = rowToConnection(result.rows[0] as Record<string, unknown>);
    return apiSuccess(newConn, '创建成功');
  } catch (err) {
    console.error('[mcp/connections POST] error:', err);
    return apiError('创建连接失败', 1, 500);
  }
}
