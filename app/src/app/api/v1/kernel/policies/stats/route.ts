import { getCurrentUser, requireRole } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

function parseTime(value: string | null, fallback: Date): Date {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

interface DecisionRow {
  decision: string;
  gate: string;
  policy_key: string | null;
  policy_version: string | null;
  n: number;
}

/**
 * GET /api/v1/kernel/policies/stats
 *
 * 策略闸门聚合（租户硬隔离，admin 也不能跨租户）：
 *   - 总求值次数与三态分布（allow / require_approval / reject）；
 *   - 按 gate（scenario_start / tool）与策略 key 分组；
 *   - 最近拒绝/需确认的原因（constraint_note + hits）。
 *
 * 数据源是 kernel_audit_events(action='policy.gated')，不引入第二套计数表。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const roleErr = requireRole(actor, 'admin');
  if (roleErr) return roleErr;

  const url = new URL(request.url);
  const now = new Date();
  const from = parseTime(url.searchParams.get('from'), new Date(now.getTime() - 24 * 3600 * 1000));
  const to = parseTime(url.searchParams.get('to'), now);
  const scenarioKey = (url.searchParams.get('scenario_key') ?? '').trim() || null;
  const tenantId = tenantOf(actor);

  const params = [tenantId, from.toISOString(), to.toISOString(), scenarioKey];

  const [byDecision, recent] = await Promise.all([
    queryDb<DecisionRow>(
      `SELECT COALESCE(payload->>'decision', 'unknown') AS decision,
              COALESCE(payload->>'gate', 'unknown') AS gate,
              payload->>'policy_key' AS policy_key,
              payload->>'policy_version' AS policy_version,
              COUNT(*)::int AS n
       FROM kernel_audit_events
       WHERE tenant_id = $1
         AND action = 'policy.gated'
         AND created_at >= $2
         AND created_at <= $3
         AND ($4::text IS NULL OR scenario_key = $4)
       GROUP BY 1, 2, 3, 4
       ORDER BY n DESC`,
      params,
    ),
    queryDb<Record<string, unknown>>(
      `SELECT seq, scenario_key, instance_id, resource_id AS tool,
              payload->>'gate' AS gate,
              payload->>'decision' AS decision,
              payload->>'policy_key' AS policy_key,
              payload->>'policy_version' AS policy_version,
              payload->>'safety_level' AS safety_level,
              payload->>'approval_required_by' AS approval_required_by,
              payload->'constraint_note' AS constraint_note,
              payload->'hits' AS hits,
              payload->>'input_digest' AS input_digest,
              created_at
       FROM kernel_audit_events
       WHERE tenant_id = $1
         AND action = 'policy.gated'
         AND created_at >= $2
         AND created_at <= $3
         AND ($4::text IS NULL OR scenario_key = $4)
         AND COALESCE(payload->>'decision', 'allow') <> 'allow'
       ORDER BY seq DESC
       LIMIT 20`,
      params,
    ),
  ]);

  const decisions = { allow: 0, require_approval: 0, reject: 0 };
  const byGate: Record<string, number> = {};
  const byPolicy: Record<string, { total: number; allow: number; require_approval: number; reject: number }> = {};

  for (const row of byDecision.rows) {
    const n = Number(row.n) || 0;
    if (row.decision === 'allow' || row.decision === 'require_approval' || row.decision === 'reject') {
      decisions[row.decision] += n;
    }
    byGate[row.gate] = (byGate[row.gate] ?? 0) + n;
    const key = row.policy_key ? `${row.policy_key}@${row.policy_version ?? '?'}` : '(unbound)';
    const bucket = (byPolicy[key] ??= { total: 0, allow: 0, require_approval: 0, reject: 0 });
    bucket.total += n;
    if (row.decision === 'allow' || row.decision === 'require_approval' || row.decision === 'reject') {
      bucket[row.decision] += n;
    }
  }

  const total = decisions.allow + decisions.require_approval + decisions.reject;
  return apiSuccess({
    range: { from: from.toISOString(), to: to.toISOString() },
    tenant_id: tenantId,
    scenario_key: scenarioKey,
    totals: {
      evaluations: total,
      ...decisions,
      rejection_rate: total > 0 ? Number((decisions.reject / total).toFixed(4)) : 0,
      approval_rate: total > 0 ? Number((decisions.require_approval / total).toFixed(4)) : 0,
    },
    by_gate: byGate,
    by_policy: byPolicy,
    recent_non_allow: recent.rows,
  });
}
