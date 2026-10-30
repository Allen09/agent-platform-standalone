import { NextRequest } from "next/server";
import {
  ensureAuthSchema,
  getCurrentUser,
  requireRole,
} from "@/lib/auth";
import { ensureAuditSchema } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";

export const runtime = "nodejs";

/**
 * GET /api/v1/audit-logs/summary
 * 审计统计（admin）：
 *   - total: 总数
 *   - failure: 失败记录数
 *   - by_action: 按 action 分组计数（Top 20）
 *   - by_actor: 按操作者分组计数（Top 10）
 *   - by_day: 按天分组计数（近 30 天）
 *
 * 查询参数：start / end / action / resource_type / result（与列表一致的过滤）
 */
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录或会话已过期", 401, 401);
  const roleErr = requireRole(user, "admin");
  if (roleErr) return roleErr;

  await ensureAuditSchema();

  const { searchParams } = new URL(req.url);
  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  const start = searchParams.get("start");
  const end = searchParams.get("end");
  if (start) {
    conditions.push(`ts >= $${idx++}`);
    params.push(start);
  }
  if (end) {
    conditions.push(`ts <= $${idx++}`);
    params.push(end);
  }
  const action = searchParams.get("action");
  if (action) {
    if (action.endsWith("*")) {
      conditions.push(`action LIKE $${idx++}`);
      params.push(action.slice(0, -1) + "%");
    } else {
      conditions.push(`action = $${idx++}`);
      params.push(action);
    }
  }
  const resourceType = searchParams.get("resource_type");
  if (resourceType) {
    conditions.push(`resource_type = $${idx++}`);
    params.push(resourceType);
  }
  const result = searchParams.get("result");
  if (result === "success" || result === "failure") {
    conditions.push(`result = $${idx++}`);
    params.push(result);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  // by_day 固定只看近 30 天；在已有 WHERE 基础上追加无占位符条件
  const dayCondition = conditions.length > 0
    ? `WHERE ${conditions.join(" AND ")} AND ts > NOW() - INTERVAL '30 days'`
    : `WHERE ts > NOW() - INTERVAL '30 days'`;

  const totalResult = await queryDb(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE result = 'failure')::int AS failure
     FROM public.audit_logs ${where}`,
    params,
  );
  const totals = totalResult.rows[0] as { total: number; failure: number };

  const byActionResult = await queryDb(
    `SELECT action, COUNT(*)::int AS count
     FROM public.audit_logs ${where}
     GROUP BY action
     ORDER BY count DESC
     LIMIT 20`,
    params,
  );

  const byActorResult = await queryDb(
    `SELECT
       COALESCE(actor_id, 'anonymous') AS actor_id,
       COALESCE(actor_email, '未登录/未知') AS actor_email,
       COUNT(*)::int AS count
     FROM public.audit_logs ${where}
     GROUP BY actor_id, actor_email
     ORDER BY count DESC
     LIMIT 10`,
    params,
  );

  const byDayResult = await queryDb(
    `SELECT to_char(date_trunc('day', ts), 'YYYY-MM-DD') AS day,
            COUNT(*)::int AS count,
            COUNT(*) FILTER (WHERE result='failure')::int AS failure
     FROM public.audit_logs ${dayCondition}
     GROUP BY day
     ORDER BY day ASC`,
    params,
  );

  return apiSuccess({
    total: totals.total,
    failure: totals.failure,
    success: totals.total - totals.failure,
    by_action: byActionResult.rows,
    by_actor: byActorResult.rows,
    by_day: byDayResult.rows,
  });
}
