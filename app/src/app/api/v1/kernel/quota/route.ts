import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { quotaWindowStart, tenantOf, textParam } from '@/lib/kernel-console';

export const runtime = 'nodejs';

interface PolicyRow {
  id: string;
  scenario_key: string;
  metric: string;
  scope_type: string;
  scope_key: string;
  window_kind: string;
  limit_amount: string | number;
  action: string;
}

interface UsageRow {
  policy_id: string;
  scope_key: string;
  scope_type: string;
  window_start: Date | string;
  reserved: string | number;
  consumed: string | number;
}

/**
 * GET /api/v1/kernel/quota
 *
 * 配额用量（当前窗口）：直接读 kernel_quota_policies / kernel_quota_usage。
 * 用量按租户隔离：只统计本租户窗口内的预扣与结算，策略本身是平台级定义。
 * - admin：看到本租户全部作用域；
 * - 普通用户 / viewer：只看与自己相关的用户/组织作用域，不暴露他人用量。
 *
 * query: scenario_key
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const scenarioKey = textParam(url, 'scenario_key');

  const policies = await queryDb<PolicyRow>(
    `SELECT id, scenario_key, metric, scope_type, scope_key, window_kind, limit_amount, action
     FROM kernel_quota_policies
     WHERE ( $1::text IS NULL OR scenario_key = $1 )
     ORDER BY scenario_key ASC, metric ASC, scope_type ASC`,
    [scenarioKey],
  );

  const isAdmin = actor.role === 'admin';
  const tenantId = tenantOf(actor);
  const visiblePolicies = policies.rows.filter((policy) => {
    if (isAdmin) return true;
    if (policy.scope_type === 'user') return true;
    return policy.scope_type === 'org' && Boolean(actor.team_id);
  });

  const usage =
    visiblePolicies.length > 0
      ? await queryDb<UsageRow>(
          `SELECT policy_id, scope_key, scope_type, window_start, reserved, consumed
           FROM kernel_quota_usage
           WHERE policy_id = ANY($1::text[]) AND tenant_id = $2`,
          [visiblePolicies.map((policy) => policy.id), tenantId],
        )
      : { rows: [] as UsageRow[] };

  const items: Array<Record<string, unknown>> = [];
  for (const policy of visiblePolicies) {
    const start = quotaWindowStart(policy.window_kind);
    const startIso = start.toISOString();
    const rows = usage.rows.filter((row) => {
      if (row.policy_id !== policy.id) return false;
      if (new Date(row.window_start).toISOString() !== startIso) return false;
      if (isAdmin) return true;
      if (policy.scope_type === 'user') return row.scope_key === actor.id;
      return row.scope_key === actor.team_id;
    });
    const limit = Number(policy.limit_amount);
    const base = {
      policy_id: policy.id,
      scenario_key: policy.scenario_key,
      metric: policy.metric,
      scope_type: policy.scope_type,
      window: policy.window_kind,
      window_start: startIso,
      limit,
      action: policy.action,
    };

    if (rows.length === 0) {
      items.push({
        ...base,
        scope_key: null,
        reserved: 0,
        consumed: 0,
        used: 0,
        remaining: limit,
      });
      continue;
    }
    for (const row of rows) {
      const reserved = Number(row.reserved ?? 0);
      const consumed = Number(row.consumed ?? 0);
      items.push({
        ...base,
        scope_key: row.scope_key,
        reserved,
        consumed,
        used: reserved + consumed,
        remaining: Math.max(limit - reserved - consumed, 0),
      });
    }
  }

  return apiSuccess({ items, total: items.length });
}
