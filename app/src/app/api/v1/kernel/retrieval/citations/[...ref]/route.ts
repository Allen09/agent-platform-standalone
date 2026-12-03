import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { resolveAccessFromActor } from '@/kernel/retrieval/access';
import { resolveCitation } from '@/kernel/retrieval';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/retrieval/citations/{ref}
 * ref 形如 kb:{kb_id}:{doc_id}:{chunk_id} 或 mem:{memory_id}。
 * 服务端重新做 ACL 校验；无权返回 404（不泄露存在性）。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ ref: string[] }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { ref } = await params;
  const target = decodeURIComponent((ref ?? []).join('/'));
  if (!target) return apiError('ref 不能为空');
  const url = new URL(request.url);

  try {
    const resolved = await resolveCitation({
      access: await resolveAccessFromActor(actor),
      ref: target,
      includeContent: url.searchParams.get('include_content') === 'true',
    });
    if (!resolved) return apiError('引用不存在或无权访问', 404, 404);
    return apiSuccess(resolved);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
