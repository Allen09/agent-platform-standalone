import { NextResponse } from 'next/server';
import { mockConnections } from '../../../mock-data';

// POST /api/v1/mcp/connections/:id/reconnect - 手动重连
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const conn = mockConnections.find((c) => c.id === id);
  if (!conn) {
    return NextResponse.json(
      { code: 404, msg: '连接不存在', data: null },
      { status: 404 }
    );
  }

  // 模拟重连过程
  await new Promise((r) => setTimeout(r, 1500));
  const success = Math.random() > 0.3;

  if (success) {
    conn.status = 'connected';
    conn.last_connected_at = new Date().toISOString();
    conn.error_message = undefined;
    return NextResponse.json({
      code: 0,
      msg: '连接成功',
      data: { status: 'connected' },
    });
  } else {
    conn.status = 'error';
    conn.error_message = 'Connection timeout: 无法连接到目标服务器';
    return NextResponse.json({
      code: 1,
      msg: '连接失败',
      data: { status: 'error', error: conn.error_message },
    });
  }
}
