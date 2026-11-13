import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { maskResponse } from '@/kernel/masking';
import { parsePage, tenantOf, textParam } from '@/lib/kernel-console';

export const runtime = 'nodejs';

interface PendingApprovalRow {
  id: string;
  instance_id: string;
  scenario_key: string;
  step_id: string;
  run_id: string;
  node_id: string;
  prompt: string | null;
  assignee_user_id: string | null;
  assignee_rule: string | null;
  draft_version: number;
  deadline_at: Date | string | null;
  timeout_action: string;
  payload: Record<string, unknown>;
  created_at: Date | string;
  instance_state: string;
  instance_outcome: string | null;
  initiator_user_id: string | null;
  org_unit_id: string | null;
  instance_payload: Record<string, unknown>;
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/approvals/pending
 *
 * 我的审批待办：直接读内核审批事实表（kernel_approvals），不经过工作流旧表。
 * 租户硬隔离：只读本租户的审批单（admin 也不能跨租户）。
 * - 普通用户 / viewer：只看 assignee_user_id = 自己；
 * - admin：看全量待办（处置面需要总览），响应里带 assignee_user_id 便于区分。
 *
 * query: page, page_size, scenario_key
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const scenarioKey = textParam(url, 'scenario_key');

  const params: unknown[] = [tenantOf(actor), actor.role, actor.id, scenarioKey];
  const where = `WHERE a.status = 'pending'
       AND a.tenant_id = $1
       AND i.tenant_id = a.tenant_id
       AND ( $2 = 'admin' OR a.assignee_user_id = $3 )
       AND ( $4::text IS NULL OR a.scenario_key = $4 )`;

  const [list, total] = await Promise.all([
    queryDb<PendingApprovalRow>(
      `SELECT a.id, a.instance_id, a.scenario_key, a.step_id, a.run_id, a.node_id,
              a.prompt, a.assignee_user_id, a.assignee_rule, a.draft_version,
              a.deadline_at, a.timeout_action, a.payload, a.created_at,
              i.state AS instance_state, i.outcome AS instance_outcome,
              i.initiator_user_id, i.org_unit_id, i.payload AS instance_payload
       FROM kernel_approvals a
       JOIN kernel_instances i ON i.id = a.instance_id
       ${where}
       ORDER BY a.created_at ASC
       LIMIT $5 OFFSET $6`,
      [...params, pageSize, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total
       FROM kernel_approvals a
       JOIN kernel_instances i ON i.id = a.instance_id
       ${where}`,
      params,
    ),
  ]);

  const data = {
    items: list.rows.map((row) => ({
      id: row.id,
      instance_id: row.instance_id,
      scenario_key: row.scenario_key,
      step_id: row.step_id,
      run_id: row.run_id,
      node_id: row.node_id,
      prompt: row.prompt,
      assignee_user_id: row.assignee_user_id,
      assignee_rule: row.assignee_rule,
      draft_version: row.draft_version,
      deadline_at: iso(row.deadline_at),
      timeout_action: row.timeout_action,
      payload: row.payload ?? {},
      created_at: iso(row.created_at),
      instance: {
        state: row.instance_state,
        outcome: row.instance_outcome,
        initiator_user_id: row.initiator_user_id,
        org_unit_id: row.org_unit_id,
        payload: row.instance_payload ?? {},
      },
    })),
    total: Number(total.rows[0]?.total ?? 0),
    page,
    page_size: pageSize,
  };
  const masked = await maskResponse({
    tenantId: tenantOf(actor),
    data,
    endpoint: 'GET /api/v1/kernel/approvals/pending',
    actor: { id: actor.id, role: actor.role },
  });
  return apiSuccess(masked);
}
