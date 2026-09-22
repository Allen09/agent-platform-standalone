import { apiError, apiSuccess } from '@/lib/db';
import { healthCheck, listGatewayModels } from '@/lib/litellm';

export const runtime = 'nodejs';

// GET /api/v1/gateway/health - 网关健康检查
export async function GET() {
  try {
    const health = await healthCheck();
    const modelsResult = await listGatewayModels();

    return apiSuccess({
      health: health.ok ? 'ok' : 'fail',
      health_message: health.message,
      models_count: modelsResult.success ? modelsResult.models?.length || 0 : 0,
      models: modelsResult.success ? modelsResult.models : [],
      error: modelsResult.error?.message || null,
    });
  } catch (err) {
    console.error('[gateway/health GET] error:', err);
    return apiError('获取网关状态失败', 1, 500);
  }
}
