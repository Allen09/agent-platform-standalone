import { NextRequest } from "next/server";
import {
  ensureAuthSchema,
  getCurrentUser,
  requireRole,
} from "@/lib/auth";
import { ensureAuditSchema } from "@/lib/audit";
import { queryDb, apiError } from "@/lib/db";
import { maskResponse } from "@/kernel/masking";
import { tenantOf } from "@/lib/kernel-console";

export const runtime = "nodejs";

const MAX_EXPORT = 10000;

/** CSV 字段转义：包含逗号/引号/换行时用双引号包裹，内部引号双写 */
function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";
  // Date 直接转 ISO 字符串（避免 JSON.stringify 带多余引号）
  let s = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  s = s.replace(/\r?\n/g, " ");
  if (/[",]/.test(s)) {
    s = '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/**
 * GET /api/v1/audit-logs/export
 * 导出审计日志为 CSV（admin），最多导出 10000 条，按 ts DESC。
 * 支持与列表一致的过滤参数。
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
  const actorId = searchParams.get("actor_id");
  if (actorId) {
    conditions.push(`actor_id = $${idx++}`);
    params.push(actorId);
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

  const exportResult = await queryDb(
    `SELECT id, ts, actor_id, actor_email, actor_role,
            action, resource_type, resource_id, result,
            request_ip, user_agent, request_path, request_method, detail, error_msg
     FROM public.audit_logs
     ${where}
     ORDER BY ts DESC, id DESC
     LIMIT ${MAX_EXPORT}`,
    params,
  );

  const headers = [
    "id",
    "ts",
    "actor_id",
    "actor_email",
    "actor_role",
    "action",
    "resource_type",
    "resource_id",
    "result",
    "request_ip",
    "user_agent",
    "request_path",
    "request_method",
    "detail",
    "error_msg",
  ];

  const lines: string[] = [headers.join(",")];
  // 导出与查询共用同一脱敏通道：详情里命中规则字段一律掩码，并写 masking.applied 审计
  const maskedRows = await maskResponse({
    tenantId: tenantOf(user),
    data: exportResult.rows as Record<string, unknown>[],
    endpoint: "GET /api/v1/audit-logs/export",
    actor: { id: user.id, role: user.role },
  });
  for (const row of maskedRows) {
    lines.push(headers.map((h) => csvEscape(row[h])).join(","));
  }
  const csv = "\uFEFF" + lines.join("\r\n"); // BOM 便于 Excel 识别 UTF-8

  const filename = `audit-logs-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
