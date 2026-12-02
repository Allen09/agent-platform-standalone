import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import {
  deleteExternalConnection,
  getExternalConnection,
  updateExternalConnection,
  type ExternalConnectionInput,
} from '@/kernel/external';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/external-connections/{id} */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const { id } = await params;
  try {
    const item = await getExternalConnection(actor.tenant_id ?? 't-default', id);
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

async function update(
  request: Request,
  id: string,
): Promise<Response> {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能修改外部连接', 403, 403);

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
    const item = await updateExternalConnection({
      tenantId: actor.tenant_id ?? 't-default',
      id,
      actorId: actor.id,
      value: body as ExternalConnectionInput,
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** PATCH/PUT /api/v1/kernel/external-connections/{id} — 编辑 / 启用停用 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return update(request, id);
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return update(request, id);
}

/** DELETE /api/v1/kernel/external-connections/{id} */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能删除外部连接', 403, 403);
  const { id } = await params;
  try {
    const result = await deleteExternalConnection({
      tenantId: actor.tenant_id ?? 't-default',
      id,
      actorId: actor.id,
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
