import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { createAuditApi, buildDeniedAudit } from '@/kernel/audit';
import { createKernelContext, findAdmittedPack, toErrorResponse, type KernelActor } from '@/kernel';
import { decideApproval } from '@/shapes/e-human-gate';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

interface ApprovalLookup {
  scenario_key: string;
  instance_id: string;
  run_id: string;
  tenant_id: string;
  scenario_version: string | null;
}

/**
 * POST /api/v1/kernel/approvals/{id}/decide
 *
 * 通用内核审批决策入口（不依赖画布运行记录）：
 *   - 先按租户 + 场景校验审批单归属，越界一律 404，不泄露存在性；
 *   - 再走形态 E 的授权 + CAS + 审计 + 场景 approval_handler；
 *   - 支持 revised（审批卡修正值）与 modifications 两种写法，写回 payload.card。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { id } = await params;
  let body: {
    decision?: unknown;
    comment?: unknown;
    revised?: unknown;
    modifications?: unknown;
    expected_version?: unknown;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const decision = String(body.decision ?? '');
  if (decision !== 'approved' && decision !== 'rejected') {
    return apiError('decision 必须是 approved 或 rejected');
  }

  const tenantId = tenantOf(actor);
  const { rows } = await queryDb<ApprovalLookup>(
    `SELECT a.scenario_key, a.instance_id, a.run_id, a.tenant_id,
            i.scenario_version
       FROM kernel_approvals a
       JOIN kernel_instances i ON i.id = a.instance_id AND i.tenant_id = a.tenant_id
      WHERE a.id = $1 AND a.tenant_id = $2
      LIMIT 1`,
    [id, tenantId],
  );
  const row = rows[0];
  if (!row) {
    await createAuditApi({ scenarioKey: 'kernel.approval', tenantId })
      .append(
        buildDeniedAudit({
          action: 'approval.decide_denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_approval',
          resourceId: id,
          reason: 'not_found_or_cross_tenant',
        }),
      )
      .catch(() => undefined);
    return apiError('审批单不存在', 404, 404);
  }

  try {
    await ensureKernelBooted();
    const pack = findAdmittedPack(row.scenario_key, row.scenario_version);
    if (!pack) {
      return apiError(`审批所属场景版本未加载：${row.scenario_key}@${row.scenario_version ?? '-'}`, 1, 409);
    }
    const kernelActor: KernelActor = {
      id: actor.id,
      role: actor.role,
      teamId: actor.team_id,
      tenantId: actor.tenant_id,
      email: actor.email,
    };
    const { ctx } = await createKernelContext({
      pack,
      actor: kernelActor,
      refs: { instanceId: row.instance_id, runId: row.run_id },
      version: row.scenario_version ?? undefined,
    });
    const revised = body.revised ?? body.modifications;
    const result = await decideApproval(ctx, pack, {
      approvalId: id,
      decision: decision === 'approved' ? 'approve' : 'reject',
      comment: typeof body.comment === 'string' ? body.comment : undefined,
      modifications:
        revised && typeof revised === 'object' && !Array.isArray(revised)
          ? (revised as Record<string, unknown>)
          : undefined,
      expectedVersion:
        body.expected_version === undefined ? undefined : Number(body.expected_version),
    });
    return apiSuccess({
      approval: result.approval,
      run: result.run,
      handler_result: result.handlerResult ?? null,
    });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
