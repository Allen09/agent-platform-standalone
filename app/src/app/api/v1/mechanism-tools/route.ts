import { apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { listPublishedToolDescriptors, syncMechanismTools } from '@/lib/mechanism-tools';

// GET /api/v1/mechanism-tools - Agent 工具发现（仅已发布且启用的机理/hybrid 模型）
export async function GET(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { searchParams } = new URL(request.url);
    const sync = searchParams.get('sync') === '1';
    const syncResult = sync ? await syncMechanismTools() : null;
    const descriptors = await listPublishedToolDescriptors();
    return apiSuccess({
      tools: descriptors,
      count: descriptors.length,
      registry: syncResult,
      role: user.role ?? null,
      invoke_role_required: 'member',
    });
  } catch (e) {
    return faultResponse(e, 'mechanism-tools GET');
  }
}
