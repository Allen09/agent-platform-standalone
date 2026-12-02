import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { accessFromActor } from '@/kernel/retrieval/access';
import { ingestDocument, listDocuments } from '@/kernel/knowledge';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/knowledge/documents?kb_id=... — 文档列表 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const kbId = (url.searchParams.get('kb_id') ?? '').trim();
  if (!kbId) return apiError('kb_id 不能为空');
  const pageSize = Math.max(1, Number(url.searchParams.get('page_size') ?? 50));
  const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));

  try {
    const items = await listDocuments({
      tenantId: accessFromActor(actor).tenantId,
      kbId,
      limit: pageSize,
      offset: (page - 1) * pageSize,
    });
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * POST /api/v1/kernel/knowledge/documents — 入库（文件或纯文本）
 * body: { kb_id, file_id?, text?, title?, uri?, acl? }
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能入库文档', 403, 403);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const kbId = typeof body.kb_id === 'string' ? body.kb_id.trim() : '';
  if (!kbId) return apiError('kb_id 不能为空');
  if (!body.file_id && !body.text) return apiError('必须提供 file_id 或 text 之一');

  try {
    const result = await ingestDocument({
      tenantId: accessFromActor(actor).tenantId,
      kbId,
      fileId: typeof body.file_id === 'string' ? body.file_id : undefined,
      text: typeof body.text === 'string' ? body.text : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      uri: typeof body.uri === 'string' ? body.uri : undefined,
      acl:
        body.acl && typeof body.acl === 'object'
          ? (body.acl as Record<string, unknown>)
          : null,
      createdBy: actor.id,
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
