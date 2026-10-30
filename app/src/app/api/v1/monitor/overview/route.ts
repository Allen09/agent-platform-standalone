import { NextRequest } from "next/server";
import { queryDb, apiError, apiSuccess, fixNumericFields } from "@/lib/db";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import { parseMonitorRange, rangeBounds } from "@/lib/llm/monitor";

// GET /api/v1/monitor/overview - 监控总览（admin，数据源：本地 llm_usage_logs）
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
    const [totalsRes, byModelRes, trendRes, byTeamRes] = await Promise.all([
      queryDb(
        `SELECT
           COUNT(*)::int AS total_calls,
           COALESCE(SUM(cost), 0)::float AS total_spend,
           COALESCE(SUM(prompt_tokens), 0)::int AS total_prompt_tokens,
           COALESCE(SUM(completion_tokens), 0)::int AS total_completion_tokens,
           COALESCE(SUM(total_tokens), 0)::int AS total_tokens
         FROM public.llm_usage_logs
         WHERE created_at >= $1 AND created_at <= $2`,
        [from, to],
      ),
      queryDb(
        `SELECT
           COALESCE(model_alias, model_name) AS model,
           COUNT(*)::int AS calls,
           COALESCE(SUM(cost), 0)::float AS spend,
           COALESCE(SUM(total_tokens), 0)::int AS tokens
         FROM public.llm_usage_logs
         WHERE created_at >= $1 AND created_at <= $2
         GROUP BY 1
         ORDER BY spend DESC, calls DESC`,
        [from, to],
      ),
      queryDb(
        `SELECT
           to_char(created_at AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS date,
           COUNT(*)::int AS calls,
           COALESCE(SUM(cost), 0)::float AS spend
         FROM public.llm_usage_logs
         WHERE created_at >= $1 AND created_at <= $2
         GROUP BY 1
         ORDER BY 1`,
        [from, to],
      ),
      queryDb(
        `SELECT
           COALESCE(team_id, 'none') AS team,
           COUNT(*)::int AS calls,
           COALESCE(SUM(cost), 0)::float AS spend
         FROM public.llm_usage_logs
         WHERE created_at >= $1 AND created_at <= $2
         GROUP BY 1
         ORDER BY spend DESC, calls DESC`,
        [from, to],
      ),
    ]);

    const local = await loadLocalStats();

    const totalsRow = totalsRes.rows[0] as Record<string, unknown>;
    const totals = {
      total_spend: Number(totalsRow.total_spend) || 0,
      total_calls: Number(totalsRow.total_calls) || 0,
      total_prompt_tokens: Number(totalsRow.total_prompt_tokens) || 0,
      total_completion_tokens: Number(totalsRow.total_completion_tokens) || 0,
      total_tokens: Number(totalsRow.total_tokens) || 0,
    };

    return apiSuccess({
      range: {
        start_date: range.start_date,
        end_date: range.end_date,
        label: searchParams.get("range") || "30d",
      },
      totals,
      by_model: byModelRes.rows.map((r) => {
        const row = r as Record<string, unknown>;
        return {
          model: String(row.model ?? "unknown"),
          spend: Number(row.spend) || 0,
          calls: Number(row.calls) || 0,
          tokens: Number(row.tokens) || 0,
        };
      }),
      trend: fillTrend(
        trendRes.rows.map((r) => {
          const row = r as Record<string, unknown>;
          return {
            date: String(row.date),
            spend: Number(row.spend) || 0,
            calls: Number(row.calls) || 0,
          };
        }),
        range,
      ),
      by_team: byTeamRes.rows.map((r) => {
        const row = r as Record<string, unknown>;
        return {
          team: String(row.team ?? "none"),
          spend: Number(row.spend) || 0,
          calls: Number(row.calls) || 0,
        };
      }),
      local,
      data_source: { status: "online" as const },
    });
  } catch (err) {
    console.error("[monitor/overview GET] error:", err);
    return apiError("获取监控总览失败", 1, 500);
  }
}

// ============ 辅助 ============

/** 给趋势补零，保证图表连续（天数过多时不补，避免无意义膨胀） */
function fillTrend(
  rows: Array<{ date: string; spend: number; calls: number }>,
  range: { start_ts: number; end_ts: number },
): Array<{ date: string; spend: number; calls: number }> {
  const map = new Map(rows.map((r) => [r.date, r]));
  const buckets = Math.max(1, Math.ceil((range.end_ts - range.start_ts) / 86400000));
  if (buckets > 60) return rows;

  for (let i = 0; i < buckets; i++) {
    const d = new Date(range.start_ts + i * 86400000);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const day = `${d.getFullYear()}-${mm}-${dd}`;
    if (!map.has(day)) map.set(day, { date: day, spend: 0, calls: 0 });
  }
  return [...map.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** 本地统计（工作流/模型/密钥预算，与调用记账无关） */
async function loadLocalStats(): Promise<{
  virtual_keys: { total: number; enabled: number; active_budget: number; used_budget: number; over_budget: number };
  workflow_runs: { total: number; running: number; succeeded: number; failed: number };
  models: { total: number };
}> {
  try {
    const vk = await queryDb(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE enabled)::int AS enabled,
         COALESCE(SUM(monthly_budget), 0)::float AS active_budget,
         COALESCE(SUM(used_budget), 0)::float AS used_budget,
         COUNT(*) FILTER (WHERE enabled AND used_budget > monthly_budget AND monthly_budget > 0)::int AS over_budget
       FROM public.virtual_keys`,
    );
    const wr = await queryDb(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status='running')::int AS running,
         COUNT(*) FILTER (WHERE status='success')::int AS succeeded,
         COUNT(*) FILTER (WHERE status IN ('failed','error'))::int AS failed
       FROM public.workflow_runs`,
    );
    const mo = await queryDb(`SELECT COUNT(*)::int AS total FROM public.models`);
    const vkRow = fixNumericFields(vk.rows[0] as Record<string, unknown>, ["active_budget", "used_budget"]) as Record<string, unknown>;
    const wrRow = wr.rows[0] as Record<string, unknown>;
    return {
      virtual_keys: {
        total: Number(vkRow.total) || 0,
        enabled: Number(vkRow.enabled) || 0,
        active_budget: Number(vkRow.active_budget) || 0,
        used_budget: Number(vkRow.used_budget) || 0,
        over_budget: Number(vkRow.over_budget) || 0,
      },
      workflow_runs: {
        total: Number(wrRow.total) || 0,
        running: Number(wrRow.running) || 0,
        succeeded: Number(wrRow.succeeded) || 0,
        failed: Number(wrRow.failed) || 0,
      },
      models: { total: Number((mo.rows[0] as Record<string, unknown>)?.total) || 0 },
    };
  } catch {
    return {
      virtual_keys: { total: 0, enabled: 0, active_budget: 0, used_budget: 0, over_budget: 0 },
      workflow_runs: { total: 0, running: 0, succeeded: 0, failed: 0 },
      models: { total: 0 },
    };
  }
}
