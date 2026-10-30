import { NextRequest } from "next/server";
import { queryDb, apiError, apiSuccess } from "@/lib/db";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import { parseMonitorRange, rangeBounds } from "@/lib/llm/monitor";

// GET /api/v1/monitor/models - 按模型汇总花费（admin，数据源：本地 llm_usage_logs）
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
    const [aggRes, modelsRes] = await Promise.all([
      queryDb(
        `SELECT
           model_name AS model,
           COUNT(*)::int AS requests,
           COALESCE(SUM(cost), 0)::float AS spend,
           COALESCE(SUM(prompt_tokens), 0)::int AS prompt_tokens,
           COALESCE(SUM(completion_tokens), 0)::int AS completion_tokens,
           COALESCE(SUM(total_tokens), 0)::int AS total_tokens
         FROM public.llm_usage_logs
         WHERE created_at >= $1 AND created_at <= $2
         GROUP BY model_name
         ORDER BY spend DESC, requests DESC`,
        [from, to],
      ),
      queryDb(`SELECT COUNT(*)::int AS n FROM public.models`),
    ]);

    const list = aggRes.rows.map((r) => {
      const row = r as Record<string, unknown>;
      const prompt = Number(row.prompt_tokens) || 0;
      const completion = Number(row.completion_tokens) || 0;
      const total = Number(row.total_tokens) || 0;
      const requests = Number(row.requests) || 0;
      return {
        model: String(row.model ?? "unknown"),
        spend: Number(row.spend) || 0,
        requests,
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
        avg_tokens_per_request: requests > 0 ? total / requests : 0,
      };
    });

    return apiSuccess({
      data_source: { status: "online" as const },
      list,
      local_models: Number((modelsRes.rows[0] as Record<string, unknown>)?.n) || 0,
      range: { start_date: range.start_date, end_date: range.end_date },
    });
  } catch (err) {
    console.error("[monitor/models GET] error:", err);
    return apiError("获取模型汇总失败", 1, 500);
  }
}
