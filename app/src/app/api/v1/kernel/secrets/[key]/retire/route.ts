import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { retireSecretVersion, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/secrets/{key}/retire
 * body: { version: number }
 *
 * 退役非当前版本；当前版本不能被退役。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以退役凭据版本', 403, 403);

  const { key } = await params;
  if (!key) return apiError('key 不能为空');

  let body: { version?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const version = Number(body.version);
  if (!Number.isInteger(version) || version < 1) {
    return apiError('version 必须是正整数');
  }

  try {
    await retireSecretVersion({
      tenantId: tenantOf(actor),
      key,
      version,
      actor: { id: actor.id, role: actor.role },
    });
    return apiSuccess({ key, retired_version: version });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
