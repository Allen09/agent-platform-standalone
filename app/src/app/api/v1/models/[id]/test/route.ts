import { queryDb, apiError, apiSuccess } from '@/lib/db';
import { chatCompletion } from '@/lib/litellm';

export const runtime = 'nodejs';

// POST /api/v1/models/:id/test - 测试连接（通过 LiteLLM 网关）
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
    const modelName = String(m.model_name || '');

    if (!modelName) {
      return apiSuccess(
        { success: false, latency_ms: 0, error: '模型名称为空，无法测试' },
        '连接失败',
      );
    }

    // 真实调用网关：发一条最小 chat 请求
    const res = await chatCompletion(
      modelName,
      [{ role: 'user', content: 'hi' }],
      { max_tokens: 8, temperature: 0, source: 'test' },
    );

    if (res.success && res.data) {
      return apiSuccess(
        {
          success: true,
          latency_ms: res.data.latency_ms,
          model_name: res.data.model,
        },
        '连接成功',
      );
    }

    const err = res.error;
    return apiSuccess(
      {
        success: false,
        latency_ms: 0,
        error: err?.message || '连接失败',
        error_type: err?.type,
      },
      '连接失败',
    );
  } catch (err) {
    console.error('[models/:id/test POST] error:', err);
    return apiError('测试连接失败', 1, 500);
  }
}
