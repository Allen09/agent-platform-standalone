import { queryDb, apiError, apiSuccess } from '@/lib/db';

// POST /api/v1/models/:id/test - 测试连接
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('SELECT * FROM models WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return apiError('模型不存在', 404, 404);
    }
    const m = result.rows[0] as Record<string, unknown>;

    // 桩实现：模拟连接测试，延迟随机
    const latency = 200 + Math.floor(Math.random() * 400);
    await new Promise((resolve) => setTimeout(resolve, latency));

    // 模拟 80% 成功率
    const success = Math.random() > 0.2;
    if (!success) {
      return apiSuccess(
        { success: false, latency_ms: latency, error: '连接失败：超时或认证错误' },
        '连接失败',
      );
    }

    return apiSuccess(
      { success: true, latency_ms: latency, model_name: m.model_name },
      '连接成功',
    );
  } catch (err) {
    console.error('[models/:id/test POST] error:', err);
    return apiError('测试连接失败', 1, 500);
  }
}
