import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { accessFromActor } from '@/kernel/retrieval/access';
import {
  createKnowledgeBase,
  listKnowledgeBases,
  type KnowledgeVisibility,
} from '@/kernel/knowledge';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/knowledge/bases — 当前用户可见的知识库 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  try {
    const items = await listKnowledgeBases(accessFromActor(actor).tenantId, actor.id);
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * POST /api/v1/kernel/knowledge/bases
 * body: { name, description?, visibility?, chunk_size?, chunk_overlap? }
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能创建知识库', 403, 403);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (typeof body.name !== 'string' || !body.name.trim()) {
    return apiError('name 不能为空');
  }

  try {
    const item = await createKnowledgeBase({
      tenantId: accessFromActor(actor).tenantId,
      name: body.name,
      description: typeof body.description === 'string' ? body.description : null,
      visibility: (typeof body.visibility === 'string'
        ? body.visibility
        : 'private') as KnowledgeVisibility,
      chunkSize: body.chunk_size === undefined ? undefined : Number(body.chunk_size),
      chunkOverlap: body.chunk_overlap === undefined ? undefined : Number(body.chunk_overlap),
      createdBy: actor.id,
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
