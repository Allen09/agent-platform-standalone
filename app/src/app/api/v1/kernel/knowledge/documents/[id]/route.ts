import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { accessFromActor } from '@/kernel/retrieval/access';
import { deleteDocument } from '@/kernel/knowledge';

export const runtime = 'nodejs';

/** DELETE /api/v1/kernel/knowledge/documents/{id} — 软删文档与 chunk */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能删除文档', 403, 403);
  const { id } = await params;
  try {
    await deleteDocument({
      tenantId: accessFromActor(actor).tenantId,
      documentId: id,
      actorId: actor.id,
    });
    return apiSuccess({ id, deleted: true });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
