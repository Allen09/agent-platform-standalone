import { NextResponse } from 'next/server';
import { mockConnections } from '../mock-data';
import type { MCPConnection } from '@/lib/types';

// GET /api/v1/mcp/connections - 连接列表
export async function GET() {
  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: mockConnections,
  });
}

// POST /api/v1/mcp/connections - 新增连接
export async function POST(request: Request) {
  const body = await request.json() as Partial<MCPConnection>;
  const newConn: MCPConnection = {
    id: `conn-${Date.now()}`,
    name: body.name || 'New Connection',
    transport: body.transport || 'stdio',
    auth_type: body.auth_type || 'none',
    status: 'disconnected',
    ...body,
  };
  mockConnections.push(newConn);
  return NextResponse.json({ code: 0, msg: 'success', data: newConn });
}
