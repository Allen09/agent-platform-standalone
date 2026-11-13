import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { maskResponse } from '@/kernel/masking';
import {
  instanceVisibilityClause,
  instanceVisibilityParams,
  parsePage,
  tenantOf,
  textParam,
} from '@/lib/kernel-console';

export const runtime = 'nodejs';

interface InstanceRow {
  id: string;
  scenario_key: string;
  scenario_version: string;
  state: string;
  outcome: string | null;
  initiator_user_id: string | null;
  org_unit_id: string | null;
  payload: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
  closed_at: Date | string | null;
  pending_approvals: string | number;
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/instances
 *
 * 处置面实例列表：分页 + 按状态 / 场景 / 结果过滤。
 * 可见范围：租户硬隔离 + （admin / 发起人 / 同组织），不额外放大。
 *
 * query: page, page_size, state, scenario_key, outcome
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const state = textParam(url, 'state');
  const scenarioKey = textParam(url, 'scenario_key');
  const outcome = textParam(url, 'outcome');

  const visibility = instanceVisibilityClause(1, 'i');
  const params: unknown[] = [
    ...instanceVisibilityParams(actor),
    state,
    scenarioKey,
    outcome,
  ];
  const where = `WHERE ( $5::text IS NULL OR i.state = $5 )
       AND ( $6::text IS NULL OR i.scenario_key = $6 )
       AND ( $7::text IS NULL OR i.outcome = $7 )
       AND ${visibility}`;

  const [list, total] = await Promise.all([
    queryDb<InstanceRow>(
      `SELECT i.id, i.scenario_key, i.scenario_version, i.state, i.outcome,
              i.initiator_user_id, i.org_unit_id, i.payload, i.created_at, i.updated_at,
              i.closed_at,
              COALESCE(a.pending, 0) AS pending_approvals
       FROM kernel_instances_all i
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS pending FROM kernel_approvals
         WHERE instance_id = i.id AND status = 'pending' AND tenant_id = i.tenant_id
       ) a ON TRUE
       ${where}
       ORDER BY i.created_at DESC
       LIMIT $8 OFFSET $9`,
      [...params, pageSize, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total FROM kernel_instances_all i ${where}`,
      params,
    ),
  ]);

  const data = {
    items: list.rows.map((row) => ({
      id: row.id,
      scenario_key: row.scenario_key,
      scenario_version: row.scenario_version,
      state: row.state,
      outcome: row.outcome,
      initiator_user_id: row.initiator_user_id,
      org_unit_id: row.org_unit_id,
      payload: row.payload ?? {},
      pending_approvals: Number(row.pending_approvals ?? 0),
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
      closed_at: iso(row.closed_at),
    })),
    total: Number(total.rows[0]?.total ?? 0),
    page,
    page_size: pageSize,
  };
  // 查询脱敏：payload 里命中规则字段（手机号 / 身份证 / 邮箱 / 账号）一律掩码
  const masked = await maskResponse({
    tenantId: tenantOf(actor),
    data,
    endpoint: 'GET /api/v1/kernel/instances',
    actor: { id: actor.id, role: actor.role },
  });
  return apiSuccess(masked);
}
