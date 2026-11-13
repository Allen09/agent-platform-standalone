import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import type { KernelActor } from '@/kernel/contracts';
import { getProposalDetail } from '@/kernel/proposal';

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

/** GET /api/v1/kernel/proposals/{id} — 提议 + 事件 + 审批 + 实例 + 审计（全链路追溯） */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { id } = await params;
  try {
    const detail = await getProposalDetail(toKernelActor(actor), id);
    return apiSuccess(detail);
  } catch (err) {
    const { status, body } = toErrorResponse(err);
    return Response.json(
      { code: 1, msg: body.msg, data: { error_code: body.code, details: body.details ?? null } },
      { status },
    );
  }
}
