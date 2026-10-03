import { NextRequest } from "next/server";
import {
  ensureAuthSchema,
  getCurrentUser,
  requireRole,
} from "@/lib/auth";
import { ensureAuditSchema } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";

export const runtime = "nodejs";

interface AuditFilters {
  where: string;
  params: unknown[];
}

/** 根据查询参数构造安全的 WHERE 子句（全部参数化） */
function buildFilters(req: NextRequest): AuditFilters {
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

  const actorId = searchParams.get("actor_id");
  if (actorId) {
    conditions.push(`actor_id = $${idx++}`);
    params.push(actorId);
  }

  const action = searchParams.get("action");
  if (action) {
    // 支持前缀通配：以 * 结尾时按前缀匹配，否则精确匹配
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

  const resourceId = searchParams.get("resource_id");
  if (resourceId) {
    conditions.push(`resource_id = $${idx++}`);
    params.push(resourceId);
  }

  const result = searchParams.get("result");
  if (result === "success" || result === "failure") {
    conditions.push(`result = $${idx++}`);
    params.push(result);
  }

  const keyword = searchParams.get("keyword");
  if (keyword) {
    conditions.push(
      `(actor_email ILIKE $${idx} OR resource_id ILIKE $${idx} OR action ILIKE $${idx} OR error_msg ILIKE $${idx})`,
    );
    params.push(`%${keyword}%`);
    idx++;
  }

  return {
    where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    params,
  };
}

// GET /api/v1/audit-logs - 审计日志分页列表（admin）
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录或会话已过期", 401, 401);
  const roleErr = requireRole(user, "admin");
  if (roleErr) return roleErr;

  await ensureAuditSchema();

  const { searchParams } = new URL(req.url);
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const pageSize = Math.min(100, Number(searchParams.get("page_size")) || 20);

  const { where, params } = buildFilters(req);

  const countResult = await queryDb(
    `SELECT COUNT(*)::int AS total FROM public.audit_logs ${where}`,
    params,
  );
  const total = (countResult.rows[0] as { total: number })?.total || 0;

  const offset = (page - 1) * pageSize;
  const listParams = [...params, pageSize, offset];
  const listIdx = params.length + 1;
  const listResult = await queryDb(
    `SELECT id, ts, actor_id, actor_email, actor_role,
            action, resource_type, resource_id, result,
            request_ip, user_agent, request_path, request_method, detail, error_msg
     FROM public.audit_logs
     ${where}
     ORDER BY ts DESC, id DESC
     LIMIT $${listIdx} OFFSET $${listIdx + 1}`,
    listParams,
  );

  return apiSuccess({
    list: listResult.rows,
    total,
    page,
    page_size: pageSize,
  });
}
