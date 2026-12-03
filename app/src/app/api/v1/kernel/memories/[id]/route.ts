import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { accessFromActor } from '@/kernel/retrieval/access';
import { deleteMemory, updateMemory, type MemoryKind } from '@/kernel/memory';
import type { Sensitivity } from '@/kernel/retrieval/access';

export const runtime = 'nodejs';

/** PATCH /api/v1/kernel/memories/{id} — 修改记忆（所有者或管理员） */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能修改记忆', 403, 403);

  const { id } = await params;
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  try {
    const item = await updateMemory({
      tenantId: accessFromActor(actor).tenantId,
      id,
      actorId: actor.id,
      actorRole: actor.role,
      isAdmin: actor.role === 'admin',
      content: typeof body.content === 'string' ? body.content : undefined,
      kind:
        typeof body.kind === 'string' && (body.kind as MemoryKind)
          ? (body.kind as MemoryKind)
          : undefined,
      sensitivity:
        typeof body.sensitivity === 'string' ? (body.sensitivity as Sensitivity) : undefined,
      confidence: body.confidence === undefined ? undefined : Number(body.confidence),
      expiresAt:
        body.expires_at === undefined
          ? undefined
          : body.expires_at === null
            ? null
            : String(body.expires_at),
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** DELETE /api/v1/kernel/memories/{id} — 软删除（法律保留命中时拒绝） */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能删除记忆', 403, 403);

  const { id } = await params;
  try {
    const result = await deleteMemory({
      tenantId: accessFromActor(actor).tenantId,
      id,
      actorId: actor.id,
      actorRole: actor.role,
      isAdmin: actor.role === 'admin',
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
