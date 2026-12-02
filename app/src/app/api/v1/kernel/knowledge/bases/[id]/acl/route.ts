import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { accessFromActor } from '@/kernel/retrieval/access';
import {
  listKnowledgeAcl,
  setKnowledgeAcl,
  type KnowledgeAclEntry,
} from '@/kernel/knowledge';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/knowledge/bases/{id}/acl */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const { id } = await params;
  try {
    const items = await listKnowledgeAcl({
      tenantId: accessFromActor(actor).tenantId,
      kbId: id,
    });
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * PUT /api/v1/kernel/knowledge/bases/{id}/acl
 * body: { entries: [{ subject_type: 'user'|'role'|'org', subject_id, permission: 'read'|'write'|'admin' }] }
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以修改知识库 ACL', 403, 403);

  const { id } = await params;
  let body: { entries?: unknown } = {};
  try {
    body = (await request.json()) as { entries?: unknown };
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (!Array.isArray(body.entries)) return apiError('entries 必须是数组');

  try {
    const entries = await setKnowledgeAcl({
      tenantId: accessFromActor(actor).tenantId,
      kbId: id,
      entries: body.entries as KnowledgeAclEntry[],
      actorId: actor.id,
    });
    return apiSuccess({ items: entries });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
