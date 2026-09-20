import { NextResponse } from 'next/server';
import { mockModels } from '../../mock-data';

// POST /api/v1/models/:id/test - 测试连接
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const model = mockModels.find((m) => m.id === id);

  if (!model) {
    return NextResponse.json(
      { code: 404, msg: '模型不存在', data: null },
      { status: 404 }
    );
  }

  // 模拟测试延迟
  await new Promise((r) => setTimeout(r, 800 + Math.random() * 700));

  // 90% 概率成功
  const success = Math.random() > 0.1;

  if (success) {
    return NextResponse.json({
      code: 0,
      msg: '连接成功',
      data: {
        success: true,
        latency_ms: Math.floor(300 + Math.random() * 500),
        model_name: model.model_name,
      },
    });
  } else {
    return NextResponse.json({
      code: 1,
      msg: '连接失败: API 请求超时，请检查网络或 API Key',
      data: {
        success: false,
        error: 'Connection timeout after 30000ms',
      },
    });
  }
}
