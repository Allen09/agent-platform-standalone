import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import type { KernelActor } from '@/kernel/contracts';
import {
  arbitrateProposal,
  decideProposal,
  executeProposal,
  revertProposal,
  submitProposal,
} from '@/kernel/proposal';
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
 * POST /api/v1/kernel/proposals/{id}/actions
 *
 * body: { action: 'submit' | 'arbitrate' | 'decide' | 'execute' | 'revert', ... }
 *   - submit    ：draft → submitted
 *   - arbitrate ：submitted → approved / arbitrated(待审批) / rejected
 *   - decide    ：{ decision: 'approve' | 'reject', comment?, revised? } 处理待审批提议（revised 写回审批卡修正列）
 *   - execute   ：approved → executing → executed（复用实例 + 审批凭据）
 *   - revert    ：{ forward_steps, reason? } 执行真实补偿后置为 reverted
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读角色不能变更提议', 403, 403);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON 对象');
  }

  const { id } = await params;
  const kernelActor = toKernelActor(actor);
  const action = String(body.action ?? '');

  try {
    await ensureKernelBooted();
    if (action === 'submit') {
      return apiSuccess({ proposal: await submitProposal(kernelActor, id) });
    }
    if (action === 'arbitrate') {
      return apiSuccess({ proposal: await arbitrateProposal(kernelActor, id) });
    }
    if (action === 'decide') {
      const decision = String(body.decision ?? '');
      if (decision !== 'approve' && decision !== 'reject') {
        return apiError('decision 必须是 approve 或 reject');
      }
      return apiSuccess({
        proposal: await decideProposal(
          kernelActor,
          id,
          decision,
          body.comment ? String(body.comment) : undefined,
          body.revised,
        ),
      });
    }
    if (action === 'execute') {
      return apiSuccess(await executeProposal(kernelActor, id));
    }
    if (action === 'revert') {
      const steps = Array.isArray(body.forward_steps)
        ? (body.forward_steps as Array<{ stepId: string; input?: Record<string, unknown> }>)
        : [];
      return apiSuccess(
        await revertProposal(kernelActor, id, {
          reason: body.reason ? String(body.reason) : undefined,
          forwardSteps: steps,
        }),
      );
    }
    return apiError('未知 action，支持 submit / arbitrate / decide / execute / revert');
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
