import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { createAuditApi } from '@/kernel/audit';
import { resolveAccessFromActor } from '@/kernel/retrieval/access';
import {
  MEMORY_KINDS,
  MEMORY_SCOPES,
  createMemory,
  listMemories,
  type MemoryKind,
  type MemoryScope,
} from '@/kernel/memory';
import type { Sensitivity } from '@/kernel/retrieval/access';

export const runtime = 'nodejs';

function parseScope(value: unknown): MemoryScope | undefined {
  return typeof value === 'string' && (MEMORY_SCOPES as readonly string[]).includes(value)
    ? (value as MemoryScope)
    : undefined;
}

function parseKind(value: unknown): MemoryKind | undefined {
  return typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value)
    ? (value as MemoryKind)
    : undefined;
}

/** GET /api/v1/kernel/memories — 当前主体可见的记忆列表 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  try {
    const access = await resolveAccessFromActor(actor);
    const items = await listMemories({
      tenantId: access.tenantId,
      userId: actor.id,
      orgIds: access.orgIds,
      sessionId: url.searchParams.get('session_id'),
      scenarioKey: url.searchParams.get('scenario_key'),
      scope: parseScope(url.searchParams.get('scope')),
      kind: parseKind(url.searchParams.get('kind')),
      limit: Number(url.searchParams.get('page_size') ?? 50),
      offset:
        (Math.max(1, Number(url.searchParams.get('page') ?? 1)) - 1) *
        Math.max(1, Number(url.searchParams.get('page_size') ?? 50)),
    });
    await createAuditApi({ scenarioKey: 'kernel.memory', tenantId: access.tenantId })
      .append({
        category: 'decision',
        action: 'memory.read',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_memory',
        result: 'success',
        payload: {
          count: items.length,
          scope: url.searchParams.get('scope'),
          kind: url.searchParams.get('kind'),
          session_id: url.searchParams.get('session_id'),
          scenario_key: url.searchParams.get('scenario_key'),
        },
      })
      .catch(() => undefined);
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * POST /api/v1/kernel/memories
 * body: { content, scope?, scope_key?, kind?, sensitivity?, source?, source_ref?, confidence?, ttl_days?, structured? }
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能写入记忆', 403, 403);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (typeof body.content !== 'string' || !body.content.trim()) {
    return apiError('content 不能为空');
  }

  const ttl =
    body.ttl_days === undefined
      ? undefined
      : body.ttl_days === null
        ? null
        : Number(body.ttl_days);
  if (ttl !== undefined && ttl !== null && (!Number.isFinite(ttl) || ttl < 0)) {
    return apiError('ttl_days 必须是非负数或 null');
  }

  try {
    const access = await resolveAccessFromActor(actor);
    const item = await createMemory({
      tenantId: access.tenantId,
      userId: actor.id,
      actorId: actor.id,
      orgId: access.orgIds[0] ?? null,
      scope: parseScope(body.scope) ?? 'user',
      scopeKey: typeof body.scope_key === 'string' ? body.scope_key : null,
      kind: parseKind(body.kind) ?? 'fact',
      content: body.content,
      structured:
        body.structured && typeof body.structured === 'object'
          ? (body.structured as Record<string, unknown>)
          : null,
      source: body.source === 'proposal' || body.source === 'chat' || body.source === 'job'
        ? body.source
        : 'manual',
      sourceRef: typeof body.source_ref === 'string' ? body.source_ref : null,
      confidence: body.confidence === undefined ? 1 : Number(body.confidence),
      sensitivity: (typeof body.sensitivity === 'string' ? body.sensitivity : 'internal') as Sensitivity,
      ttlDays: ttl,
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
