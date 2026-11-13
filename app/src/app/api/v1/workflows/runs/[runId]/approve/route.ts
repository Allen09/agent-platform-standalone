import { apiSuccess, apiError, queryDb } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import { loadFilePayload } from '@/lib/files';
import { parseFileText } from '@/lib/file-parse';
import { createKernelContext, findAdmittedPack, toErrorResponse, type KernelActor } from '@/kernel';
import { decideApproval } from '@/shapes/e-human-gate';
import { ensureKernelBooted } from '@/scenarios/bootstrap';
import { resumeFromHuman } from '../../../engine';

export const runtime = 'nodejs';

interface RunRow {
  id: string;
  status: string;
  workflow_id: string | null;
  initiated_by: string | null;
  owner_id: string | null;
  team_id: string | null;
}

interface ApprovalRow {
  id: string;
  instance_id: string;
  scenario_key: string;
  draft_version: number;
  status: string;
  tenant_id: string;
}

/**
 * POST /api/v1/workflows/runs/{runId}/approve
 * 人工审批：批准/拒绝 human 节点
 * body: { node_id, decision: 'approved'|'rejected', comment?, modifications?, expected_version? }
 *
 * 双路径：
 *   1) 若该 (run_id, node_id) 有内核审批单 → 走形态 E（授权 + CAS + 审计 + 恢复 + 场景钩子）；
 *   2) 否则按旧画布路径处理，但补齐原本缺失的授权：admin / 发起人 / 工作流 owner / 同团队；
 *      viewer 一律 403。越权一律审计后返回 403/404，不泄露运行是否存在。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const actor = await getCurrentUser(request).catch(() => null);
    if (!actor) return apiError('未登录', 401, 401);

    const { runId } = await params;
    const body = await request.json().catch(() => ({}));
    const { node_id, decision, comment, modifications, expected_version } = body;

    if (!node_id || typeof node_id !== 'string') {
      return apiError('缺少 node_id 参数');
    }
    if (!['approved', 'rejected'].includes(decision)) {
      return apiError('decision 必须是 approved 或 rejected');
    }

    const kernelActor: KernelActor = {
      id: actor.id,
      role: actor.role,
      teamId: actor.team_id,
      tenantId: actor.tenant_id,
      email: actor.email,
    };

    const runRes = await queryDb<RunRow>(
      `SELECT r.id, r.status, r.workflow_id, r.initiated_by, w.owner_id, w.team_id
       FROM workflow_runs r
       LEFT JOIN workflows w ON w.id = r.workflow_id
       WHERE r.id = $1 LIMIT 1`,
      [runId],
    );
    let run = runRes.rows[0];
    if (!run && runId.startsWith('krun_')) {
      // 画布运行已切到内核：旧运行表没有记录，用画布映射补出最小运行信息（审批仍走形态 E）
      const canvasRes = await queryDb<{ workflow_id: string; tenant_id: string }>(
        `SELECT workflow_id, tenant_id FROM scn_canvas_workflow_runs WHERE run_id = $1 LIMIT 1`,
        [runId],
      );
      const mapped = canvasRes.rows[0];
      if (mapped) {
        const wfRes = await queryDb<{ owner_id: string | null }>(
          `SELECT owner_id FROM workflows WHERE id = $1 LIMIT 1`,
          [mapped.workflow_id],
        );
        run = {
          id: runId,
          status: 'running',
          workflow_id: mapped.workflow_id,
          initiated_by: null,
          owner_id: wfRes.rows[0]?.owner_id ?? null,
          team_id: null,
        };
      }
    }
    if (!run) return apiError('运行记录不存在', 404, 404);

    // ---------- 路径 1：内核审批（形态 E） ----------
    // 不看 status：只要该 (run,node) 有内核审批单，就只走内核路径。
    // 否则超时/已决策后可能被旧路径二次审批，绕过内核的拒绝结论。
    const approvalRes = await queryDb<ApprovalRow>(
      `SELECT id, instance_id, scenario_key, draft_version, status, tenant_id
       FROM kernel_approvals
       WHERE run_id = $1 AND node_id = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [runId, node_id],
    );
    const approval = approvalRes.rows[0];

    if (approval) {
      // 租户隔离：别的租户的审批单一律拒绝，并留审计（不泄露审批内容）
      if (approval.tenant_id !== actor.tenant_id) {
        await recordAudit({
          action: AUDIT.PERMISSION_DENIED,
          actor: { id: actor.id, email: actor.email, role: actor.role },
          request,
          resourceType: 'kernel_approval',
          resourceId: approval.id,
          result: 'failure',
          detail: {
            reason: 'cross_tenant_access',
            tenant_id: actor.tenant_id,
            target_tenant_id: approval.tenant_id,
            run_id: runId,
            node_id,
          },
        });
        return apiError('跨租户访问被拒绝', 403, 403);
      }
      if (approval.status !== 'pending') {
        return Response.json(
          {
            code: 1,
            msg: `审批单已处理（${approval.status}），不能重复决策`,
            data: { error_code: 'APPROVAL_NOT_PENDING', details: { status: approval.status } },
          },
          { status: 409 },
        );
      }
      await ensureKernelBooted();
      const instanceRes = await queryDb<{ scenario_version: string }>(
        `SELECT scenario_version FROM kernel_instances WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [approval.instance_id, actor.tenant_id],
      );
      const instanceVersion = instanceRes.rows[0]?.scenario_version ?? null;
      // 恢复必须回到实例创建时的版本：灰度可能已经把新流量切到别的版本
      const pack = findAdmittedPack(approval.scenario_key, instanceVersion);
      if (!pack) {
        return apiError(`审批所属场景版本未准入：${approval.scenario_key}@${instanceVersion ?? '*' }`, 1, 503);
      }
      const { ctx } = await createKernelContext({
        pack,
        actor: kernelActor,
        refs: { instanceId: approval.instance_id, runId },
        version: instanceVersion,
      });
      const result = await decideApproval(ctx, pack, {
        approvalId: approval.id,
        decision: decision === 'approved' ? 'approve' : 'reject',
        comment,
        modifications,
        expectedVersion: typeof expected_version === 'number' ? expected_version : undefined,
      });
      return apiSuccess({
        run_id: runId,
        status: result.run.status ?? result.approval.status,
        approval_id: result.approval.id,
        draft_version: result.approval.draftVersion,
        decision: result.approval.status,
        resumed: result.run.resumed,
        resume_error: result.run.error ?? null,
        handler_result: result.handlerResult ?? null,
      });
    }

    // ---------- 路径 2：旧画布审批（补齐授权） ----------
    if (actor.role === 'viewer') {
      await recordAudit({
        action: AUDIT.PERMISSION_DENIED,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'workflow_run',
        resourceId: runId,
        result: 'failure',
        detail: { node_id, decision, reason: 'role_read_only' },
      });
      return apiError('只读角色不能审批', 403, 403);
    }

    const isAdmin = actor.role === 'admin';
    const isOwner = Boolean(run.owner_id && run.owner_id === actor.id);
    const isInitiator = Boolean(run.initiated_by && run.initiated_by === actor.id);
    const isSameTeam = Boolean(run.team_id && actor.team_id && run.team_id === actor.team_id);
    if (!isAdmin && !isOwner && !isInitiator && !isSameTeam) {
      await recordAudit({
        action: AUDIT.PERMISSION_DENIED,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'workflow_run',
        resourceId: runId,
        result: 'failure',
        detail: { node_id, decision, reason: 'not_run_authorized', initiated_by: run.initiated_by },
      });
      return apiError('无权审批该运行', 403, 403);
    }

    const result = await resumeFromHuman(runId, node_id, {
      decision,
      comment,
      modifications,
      approvedBy: actor.id,
      loadFileBytes: loadFilePayload,
      parseFile: parseFileText,
    });

    await recordAudit({
      action: decision === 'rejected' ? AUDIT.WORKFLOW_REJECT : AUDIT.WORKFLOW_APPROVE,
      actor: { id: actor.id, email: actor.email, role: actor.role },
      request,
      resourceType: 'workflow_run',
      resourceId: runId,
      result: result.success ? 'success' : 'failure',
      detail: { node_id, decision, comment, has_modifications: !!modifications },
      errorMsg: result.success ? null : result.error || '审批失败',
    });

    if (!result.success) {
      return apiError(result.error || '审批失败');
    }
    return apiSuccess({ run_id: runId, status: result.status });
  } catch (err) {
    const { status, body: errBody } = toErrorResponse(err);
    if (status >= 500) {
      console.error('[approve] error:', err);
    }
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
