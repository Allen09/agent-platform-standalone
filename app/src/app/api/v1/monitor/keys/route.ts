import { NextRequest } from "next/server";
import { queryDb, apiError, apiSuccess } from "@/lib/db";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import { parseMonitorRange, rangeBounds } from "@/lib/llm/monitor";

// GET /api/v1/monitor/keys - 虚拟密钥预算 + 团队本期花费（admin，数据源：本地 llm_usage_logs）
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录或会话已过期", 401, 401);
  const roleErr = requireRole(user, "admin");
  if (roleErr) return roleErr;

  const { searchParams } = new URL(req.url);
  const range = parseMonitorRange(searchParams);
  const { from, to } = rangeBounds(range);

  try {
    // 本期花费按团队聚合（本地记账没有 API Key 维度，只能归到团队）
    const [vkRes, teamSpendRes] = await Promise.all([
      queryDb(
        `SELECT vk.*, t.name AS team_name FROM public.virtual_keys vk
         LEFT JOIN public.teams t ON t.id = vk.team_id
         ORDER BY vk.created_at DESC`,
      ),
      queryDb(
        `SELECT team_id, COALESCE(SUM(cost), 0)::float AS spend, COUNT(*)::int AS calls
         FROM public.llm_usage_logs
         WHERE created_at >= $1 AND created_at <= $2 AND team_id IS NOT NULL
         GROUP BY team_id`,
        [from, to],
      ),
    ]);

    const teamSpend = new Map<string, { spend: number; calls: number }>();
    for (const r of teamSpendRes.rows) {
      const row = r as Record<string, unknown>;
      teamSpend.set(String(row.team_id), {
        spend: Number(row.spend) || 0,
        calls: Number(row.calls) || 0,
      });
    }

    const keys = vkRes.rows.map((row) => {
      const r = row as Record<string, unknown>;
      const prefix = String(r.key ?? "").slice(0, 16);
      const monthlyBudget = Number(r.monthly_budget) || 0;
      const localUsed = Number(r.used_budget) || 0;
      const team = teamSpend.get(String(r.team_id ?? "")) || { spend: 0, calls: 0 };
      const usedBudget = Math.max(localUsed, team.spend);
      return {
        id: String(r.id),
        name: String(r.name ?? ""),
        key_prefix: prefix,
        team_id: String(r.team_id ?? ""),
        team_name: String(r.team_name ?? ""),
        monthly_budget: monthlyBudget,
        used_budget: usedBudget,
        budget_percent: monthlyBudget > 0 ? Math.min(100, (usedBudget / monthlyBudget) * 100) : 0,
        over_budget: monthlyBudget > 0 && usedBudget > monthlyBudget,
        enabled: Boolean(r.enabled),
        expires_at: r.expires_at ? String(r.expires_at) : null,
        call_count: Number(r.call_count) || 0,
        team_spend: team.spend,
        team_calls: team.calls,
      };
    });

    return apiSuccess({
      data_source: { status: "online" as const },
      list: keys,
      range: { start_date: range.start_date, end_date: range.end_date },
    });
  } catch (err) {
    console.error("[monitor/keys GET] error:", err);
    return apiError("获取密钥预算失败", 1, 500);
  }
}
