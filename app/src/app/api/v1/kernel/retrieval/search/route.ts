import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { resolveAccessFromActor } from '@/kernel/retrieval/access';
import { search, toCitationSource, type RetrievalMode } from '@/kernel/retrieval';
import type { Sensitivity } from '@/kernel/retrieval/access';

export const runtime = 'nodejs';

function parseMode(value: unknown): RetrievalMode | undefined {
  return value === 'keyword' || value === 'vector' || value === 'hybrid' ? value : undefined;
}

/**
 * POST /api/v1/kernel/retrieval/search
 * body: { mode?, query, kb_ids?, include_memory?, top_k?, include_content?, filters?: { sensitivity_max? } }
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) return apiError('query 不能为空');

  const access = await resolveAccessFromActor(actor);
  const filters =
    body.filters && typeof body.filters === 'object'
      ? (body.filters as Record<string, unknown>)
      : {};
  const kbIds = Array.isArray(body.kb_ids)
    ? body.kb_ids.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : undefined;

  try {
    const result = await search({
      access,
      mode: parseMode(body.mode),
      query,
      kbIds,
      includeMemory: body.include_memory === true,
      topK: body.top_k === undefined ? undefined : Number(body.top_k),
      sensitivityMax:
        typeof filters.sensitivity_max === 'string'
          ? (filters.sensitivity_max as Sensitivity)
          : null,
      includeContent: body.include_content === true,
    });
    return apiSuccess({
      ...result,
      citations: result.hits.map(toCitationSource),
    });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
