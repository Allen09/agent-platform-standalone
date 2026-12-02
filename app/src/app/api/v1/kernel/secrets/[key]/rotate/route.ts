import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { rotateSecret, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/secrets/{key}/rotate
 * body: { value: string }
 *
 * 写入新版本并切换 current_version；旧版本保留到显式退役（宽限期）。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以轮换凭据', 403, 403);

  const { key } = await params;
  if (!key) return apiError('key 不能为空');

  let body: { value?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (typeof body.value !== 'string' || body.value.length === 0) {
    return apiError('value 必须是非空字符串');
  }

  try {
    const item = await rotateSecret({
      tenantId: tenantOf(actor),
      key,
      value: body.value,
      actor: { id: actor.id, role: actor.role },
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
