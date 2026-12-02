import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { accessFromActor } from '@/kernel/retrieval/access';
import { deleteKnowledgeBase, getKnowledgeBase } from '@/kernel/knowledge';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/knowledge/bases/{id} */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const { id } = await params;
  try {
    const item = await getKnowledgeBase(accessFromActor(actor).tenantId, id);
    if (!item) return apiError('知识库不存在', 404, 404);
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** DELETE /api/v1/kernel/knowledge/bases/{id} — 级联删除文档 / chunk / ACL */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能删除知识库', 403, 403);
  const { id } = await params;
  try {
    await deleteKnowledgeBase({
      tenantId: accessFromActor(actor).tenantId,
      kbId: id,
      actorId: actor.id,
    });
    return apiSuccess({ id, deleted: true });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
