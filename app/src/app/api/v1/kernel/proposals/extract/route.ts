import { getCurrentUser } from '@/lib/auth';
import { apiError } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import type { KernelActor } from '@/kernel/contracts';
import { extractProposal } from '@/kernel/proposal';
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

/**
 * POST /api/v1/kernel/proposals/extract
 *
 * 自然语言 → 结构化提议通道（聊天入口也走这里）。
 * body: { scenario_key, message, submit?, tool?, model?, parent_id? }
 *
 * submit 默认为 true：落库后立即提交并仲裁，返回带三态结论的提议。
 */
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

  const scenarioKey = String(body.scenario_key ?? '').trim();
  const message = String(body.message ?? '').trim();
  if (!scenarioKey) return apiError('scenario_key 必填');
  if (!message) return apiError('message 必填');

  try {
    await ensureKernelBooted();
    const proposal = await extractProposal({
      actor: toKernelActor(actor),
      scenarioKey,
      message,
      model: body.model ? String(body.model) : undefined,
      submit: body.submit !== false,
      tool: body.tool ? String(body.tool) : null,
      parentId: body.parent_id ? String(body.parent_id) : null,
    });
    return Response.json({ code: 0, msg: 'success', data: { proposal } }, { status: 201 });
  } catch (err) {
    const { status, body: errBody } = toErrorResponse(err);
    return Response.json(
      {
        code: 1,
        msg: errBody.msg,
        data: { error_code: errBody.code, details: errBody.details ?? null },
      },
      { status },
    );
  }
}
