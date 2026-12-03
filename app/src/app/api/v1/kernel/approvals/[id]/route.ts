import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { createAuditApi, buildDeniedAudit } from '@/kernel/audit';
import { maskResponse } from '@/kernel/masking';

export const runtime = 'nodejs';

interface ApprovalRow {
  id: string;
  instance_id: string;
  scenario_key: string;
  step_id: string;
  run_id: string;
  node_id: string;
  status: string;
  prompt: string | null;
  assignee_user_id: string | null;
  assignee_rule: string | null;
  draft_version: number;
  deadline_at: Date | string | null;
  timeout_action: string;
  payload: Record<string, unknown>;
  decision_comment: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/approvals/{id}
 *
 * 单张审批单详情（聊天内联审批卡用）：返回审批卡三列与决策所需字段。
 * 授权与决定接口同口径：仅 assignee 本人或 admin 可查看；越权 403 + 审计 denied。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { id } = await params;
  const tenantId = tenantOf(actor);
  const { rows } = await queryDb<ApprovalRow>(
    `SELECT id, instance_id, scenario_key, step_id, run_id, node_id, status, prompt,
            assignee_user_id, assignee_rule, draft_version, deadline_at, timeout_action,
            payload, decision_comment, decided_by, decided_at, created_at, updated_at
       FROM kernel_approvals
      WHERE id = $1 AND tenant_id = $2
      LIMIT 1`,
    [id, tenantId],
  );
  const row = rows[0];
  if (!row) {
    await createAuditApi({ scenarioKey: 'kernel.approval', tenantId })
      .append(
        buildDeniedAudit({
          action: 'approval.view_denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_approval',
          resourceId: id,
          reason: 'not_found_or_cross_tenant',
        }),
      )
      .catch(() => undefined);
    return apiError('审批单不存在', 404, 404);
  }

  const allowed = actor.role === 'admin' || row.assignee_user_id === actor.id;
  if (!allowed) {
    await createAuditApi({ scenarioKey: row.scenario_key, tenantId })
      .append({
        category: 'denied',
        action: 'approval.view_denied',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_approval',
        resourceId: id,
        instanceId: row.instance_id,
        runId: row.run_id,
        result: 'denied',
        payload: { reason: 'not_assignee', assignee: row.assignee_user_id },
      })
      .catch(() => undefined);
    return apiError('无权查看该审批单', 403, 403);
  }

  const data = {
    approval: {
      id: row.id,
      instance_id: row.instance_id,
      scenario_key: row.scenario_key,
      step_id: row.step_id,
      run_id: row.run_id,
      node_id: row.node_id,
      status: row.status,
      prompt: row.prompt,
      assignee_user_id: row.assignee_user_id,
      assignee_rule: row.assignee_rule,
      draft_version: row.draft_version,
      deadline_at: iso(row.deadline_at),
      timeout_action: row.timeout_action,
      payload: row.payload ?? {},
      decision_comment: row.decision_comment,
      decided_by: row.decided_by,
      decided_at: iso(row.decided_at),
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    },
  };

  const masked = await maskResponse({
    tenantId,
    data,
    endpoint: `GET /api/v1/kernel/approvals/${id}`,
    actor: { id: actor.id, role: actor.role },
  });
  return apiSuccess(masked);
}
