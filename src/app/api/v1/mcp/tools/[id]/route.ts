import { NextResponse } from 'next/server';
import { mockTools } from '../../mock-data';

// GET /api/v1/mcp/tools/:id - 工具详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const tool = mockTools.find((t) => t.id === id);
  if (!tool) {
    return NextResponse.json(
      { code: 404, msg: '工具不存在', data: null },
      { status: 404 }
    );
  }
  return NextResponse.json({ code: 0, msg: 'success', data: tool });
}

// POST /api/v1/mcp/tools/:id/execute - 执行工具
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const tool = mockTools.find((t) => t.id === id);
  if (!tool) {
    return NextResponse.json(
      { code: 404, msg: '工具不存在', data: null },
      { status: 404 }
    );
  }

  const body = await request.json();

  // 模拟执行
  await new Promise((r) => setTimeout(r, 300 + Math.random() * 500));

  const success = Math.random() > 0.1;
  const latency = Math.floor(tool.avg_latency_ms * (0.5 + Math.random()));

  if (success) {
    return NextResponse.json({
      code: 0,
      msg: '执行成功',
      data: {
        success: true,
        result: {
          tool: tool.name,
          params: body,
          output: `工具执行结果（模拟数据）：${tool.description}`,
          timestamp: new Date().toISOString(),
        },
        latency_ms: latency,
      },
    });
  } else {
    return NextResponse.json({
      code: 1,
      msg: '执行失败: 模拟错误',
      data: {
        success: false,
        error: 'Tool execution failed: timeout',
        latency_ms: latency,
      },
    });
  }
}
