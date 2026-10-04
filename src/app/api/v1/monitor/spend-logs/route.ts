import { NextRequest } from "next/server";
import { apiError, apiSuccess } from "@/lib/db";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import {
  adminFetch,
  parseMonitorRange,
  toNumber,
  type DataSourceInfo,
} from "@/lib/litellm-admin";

// GET /api/v1/monitor/spend-logs - 花费明细分页 + 过滤（admin）
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录或会话已过期", 401, 401);
  const roleErr = requireRole(user, "admin");
  if (roleErr) return roleErr;

  const { searchParams } = new URL(req.url);
  const range = parseMonitorRange(searchParams);
  const model = searchParams.get("model") || "";
  const apiKey = searchParams.get("api_key") || "";
  const team = searchParams.get("team") || "";
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const pageSize = Math.min(100, Number(searchParams.get("page_size")) || 20);

  const gwParams: Record<string, string> = {
    start_date: range.start_date,
    end_date: range.end_date,
    page_size: String(pageSize),
    page: String(page),
  };
  if (model) gwParams.model = model;
  if (apiKey) gwParams.api_key = apiKey;
  if (team) gwParams.team = team;

  const res = await adminFetch("/spend/logs", gwParams);
  const src: DataSourceInfo = res.ok
    ? { status: "online", reason: undefined }
    : { status: "offline", reason: res.reason };

  let rows: Array<Record<string, unknown>> = [];
  let total = 0;
  if (res.ok) {
    let arr: unknown[] = [];
    const json = res.json as Record<string, unknown> | undefined;
    if (Array.isArray(json)) arr = json as unknown[];
    else if (json && Array.isArray(json.data)) arr = json.data as unknown[];
    else if (json && Array.isArray(json.results)) arr = json.results as unknown[];
    rows = (arr.filter((x) => x && typeof x === "object") as Array<Record<string, unknown>>);
    total = Number(json?.total_count ?? json?.total ?? json?.count ?? 0) || 0;
  }

  const list = rows.map((r) => ({
    time: String(r.start_time ?? r.startTime ?? r.time ?? ""),
    model: String(r.model ?? ""),
    api_key: String(r.api_key ?? r.key ?? ""),
    team: String(r.team ?? r.team_id ?? ""),
    user: String(r.user ?? ""),
    prompt_tokens: toNumber(r.prompt_tokens),
    completion_tokens: toNumber(r.completion_tokens),
    total_tokens: toNumber(r.total_tokens ?? (toNumber(r.prompt_tokens) + toNumber(r.completion_tokens))),
    spend: toNumber(r.spend ?? r.cost ?? r.total_cost),
    success: r.success ?? (r.status === "success"),
  }));

  return apiSuccess({
    data_source: src,
    list,
    total,
    page,
    page_size: pageSize,
  });
}