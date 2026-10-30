import { NextRequest } from "next/server";
import { queryDb, apiError, apiSuccess } from "@/lib/db";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import { parseMonitorRange, rangeBounds } from "@/lib/llm/monitor";

// GET /api/v1/monitor/spend-logs - 调用明细分页 + 过滤（admin，数据源：本地 llm_usage_logs）
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录或会话已过期", 401, 401);
  const roleErr = requireRole(user, "admin");
  if (roleErr) return roleErr;

  const { searchParams } = new URL(req.url);
  const range = parseMonitorRange(searchParams);
  const { from, to } = rangeBounds(range);
  const model = searchParams.get("model") || "";
  const team = searchParams.get("team") || "";
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const pageSize = Math.min(100, Number(searchParams.get("page_size")) || 20);
  const offset = (page - 1) * pageSize;

  try {
    const [listRes, countRes] = await Promise.all([
      queryDb(
        `SELECT created_at, model_name, model_alias, source, team_id, user_id,
                prompt_tokens, completion_tokens, reasoning_tokens, total_tokens,
                cost, status
         FROM public.llm_usage_logs
         WHERE created_at >= $1 AND created_at <= $2
           AND ($3::text = '' OR model_alias = $3 OR model_name = $3)
           AND ($4::text = '' OR team_id = $4)
         ORDER BY created_at DESC
         LIMIT $5 OFFSET $6`,
        [from, to, model, team, pageSize, offset],
      ),
      queryDb(
        `SELECT COUNT(*)::int AS total
         FROM public.llm_usage_logs
         WHERE created_at >= $1 AND created_at <= $2
           AND ($3::text = '' OR model_alias = $3 OR model_name = $3)
           AND ($4::text = '' OR team_id = $4)`,
        [from, to, model, team],
      ),
    ]);

    const list = listRes.rows.map((r) => {
      const row = r as Record<string, unknown>;
      const created = row.created_at;
      return {
        time: created instanceof Date ? created.toISOString() : String(created ?? ""),
        model: String(row.model_alias ?? row.model_name ?? ""),
        model_name: String(row.model_name ?? ""),
        source: String(row.source ?? "other"),
        team: String(row.team_id ?? ""),
        user: String(row.user_id ?? ""),
        prompt_tokens: Number(row.prompt_tokens) || 0,
        completion_tokens: Number(row.completion_tokens) || 0,
        reasoning_tokens: Number(row.reasoning_tokens) || 0,
        total_tokens: Number(row.total_tokens) || 0,
        spend: Number(row.cost) || 0,
        success: row.status === "success",
      };
    });

    return apiSuccess({
      data_source: { status: "online" as const },
      list,
      total: Number((countRes.rows[0] as Record<string, unknown>)?.total) || 0,
      page,
      page_size: pageSize,
    });
  } catch (err) {
    console.error("[monitor/spend-logs GET] error:", err);
    return apiError("获取调用明细失败", 1, 500);
  }
}
