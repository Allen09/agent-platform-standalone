import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { createSecret, listSecrets, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/secrets — 凭据元数据列表（绝不含明文/密文） */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以查看凭据列表', 403, 403);

  try {
    const items = await listSecrets(tenantOf(actor));
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * POST /api/v1/kernel/secrets
 * body: { key: string, value: string, purpose?: string, rotation_days?: number }
 *
 * 明文只在本次请求内存中使用，落库前立即加密；响应只返回元数据。
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以创建凭据', 403, 403);

  let body: {
    key?: unknown;
    value?: unknown;
    purpose?: unknown;
    rotation_days?: unknown;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  if (typeof body.key !== 'string' || !body.key.trim()) {
    return apiError('key 必须是非空字符串');
  }
  if (typeof body.value !== 'string' || body.value.length === 0) {
    return apiError('value 必须是非空字符串');
  }
  const rotationDays = body.rotation_days === undefined || body.rotation_days === null
    ? null
    : Number(body.rotation_days);
  if (rotationDays !== null && (!Number.isInteger(rotationDays) || rotationDays < 0)) {
    return apiError('rotation_days 必须是非负整数');
  }

  try {
    const item = await createSecret({
      tenantId: tenantOf(actor),
      key: body.key.trim(),
      value: body.value,
      purpose: typeof body.purpose === 'string' ? body.purpose : null,
      rotationDays,
      actor: { id: actor.id, role: actor.role },
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
