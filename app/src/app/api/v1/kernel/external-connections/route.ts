import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import {
  createExternalConnection,
  listExternalConnections,
  type ExternalConnectionInput,
} from '@/kernel/external';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/external-connections — 本租户连接登记列表（凭据只返回引用） */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  try {
    const items = await listExternalConnections(actor.tenant_id ?? 't-default');
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * POST /api/v1/kernel/external-connections
 * body: { key, protocol, config?, credential_ref?, description?, enabled? }
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能登记外部连接', 403, 403);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if ('password' in body || 'token' in body || 'secret' in body || 'api_key' in body) {
    return apiError('禁止提交明文凭据，请使用 credential_ref=secret:KEY 或 env:NAME');
  }

  try {
    const item = await createExternalConnection({
      tenantId: actor.tenant_id ?? 't-default',
      actorId: actor.id,
      value: body as ExternalConnectionInput,
    });
    return apiSuccess({ item }, '外部连接已登记');
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
