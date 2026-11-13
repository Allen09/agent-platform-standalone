import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import type { KernelActor } from '@/kernel/contracts';
import { createProposal, listProposals } from '@/kernel/proposal';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

function toKernelActor(
  actor: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>,
): KernelActor {
  return {
    id: actor.id,
    role: actor.role,
    teamId: actor.team_id,
    tenantId: actor.tenant_id,
    email: actor.email,
  };
}

function errorResponse(err: unknown): Response {
  const { status, body } = toErrorResponse(err);
  return Response.json(
    { code: 1, msg: body.msg, data: { error_code: body.code, details: body.details ?? null } },
    { status },
  );
}

/** GET /api/v1/kernel/proposals — 提议列表（租户内，可按场景/状态过滤） */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  try {
    const items = await listProposals({
      actor: toKernelActor(actor),
      scenarioKey: url.searchParams.get('scenario_key'),
      status: url.searchParams.get('status'),
      limit: Number(url.searchParams.get('limit') ?? 20),
      offset: Number(url.searchParams.get('offset') ?? 0),
    });
    return apiSuccess({ items, total: items.length });
  } catch (err) {
    return errorResponse(err);
  }
}

/** POST /api/v1/kernel/proposals — 手工创建草稿提议 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读角色不能创建提议', 403, 403);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON 对象');
  }

  try {
    await ensureKernelBooted();
    const proposal = await createProposal({
      actor: toKernelActor(actor),
      scenarioKey: String(body.scenario_key ?? ''),
      intent: String(body.intent ?? ''),
      tool: body.tool ? String(body.tool) : null,
      params: (body.params ?? {}) as Record<string, unknown>,
      reasoning: body.reasoning ? String(body.reasoning) : null,
      parentId: body.parent_id ? String(body.parent_id) : null,
      source: 'api',
    });
    return Response.json({ code: 0, msg: 'success', data: { proposal } }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}
