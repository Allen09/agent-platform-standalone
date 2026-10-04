import { NextRequest } from "next/server";
import { queryDb, apiError, apiSuccess } from "@/lib/db";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import {
  adminFetch,
  parseMonitorRange,
  toNumber,
  type DataSourceInfo,
} from "@/lib/litellm-admin";

// GET /api/v1/monitor/models - 按模型汇总花费（admin）
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录或会话已过期", 401, 401);
  const roleErr = requireRole(user, "admin");
  if (roleErr) return roleErr;

  const { searchParams } = new URL(req.url);
  const range = parseMonitorRange(searchParams);

  const res = await adminFetch(
    "/global/spend/models",
    { start_date: range.start_date, end_date: range.end_date },
  );
  const src: DataSourceInfo = res.ok
    ? { status: "online", reason: undefined }
    : { status: "offline", reason: res.reason };

  let list: Array<{ model: string; spend: number; requests: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; avg_tokens_per_request: number }> = [];

  if (res.ok) {
    // 优先 /global/spend/models
    let arr: unknown[] = [];
    const raw = res.json as Record<string, unknown> | undefined;
    if (Array.isArray(raw)) arr = raw as unknown[];
    else if (raw && Array.isArray(raw.data)) arr = raw.data as unknown[];
    const rawList = (arr.filter((x) => x && typeof x === "object") as Array<Record<string, unknown>>)
      .map((r) => ({
        model: String(r.model ?? ""),
        spend: toNumber(r.spend ?? r.total_spend ?? r.cost),
        requests: toNumber(r.total_requests ?? r.calls),
        prompt_tokens: toNumber(r.prompt_tokens),
        completion_tokens: toNumber(r.completion_tokens),
        total_tokens: toNumber(r.total_tokens ?? (toNumber(r.prompt_tokens) + toNumber(r.completion_tokens))),
      }));

    // 若 spend/models 为空，回退从 spend/logs 聚合
    if (rawList.length === 0) {
      const logs = await adminFetch(
        "/spend/logs",
        { start_date: range.start_date, end_date: range.end_date, page_size: "1000" },
      );
      const agg = new Map<string, { spend: number; requests: number; pt: number; ct: number }>();
      if (logs.ok) {
        let larr: unknown[] = [];
        const lj = logs.json as Record<string, unknown> | undefined;
        if (Array.isArray(lj)) larr = lj as unknown[];
        else if (lj && Array.isArray(lj.data)) larr = lj.data as unknown[];
        for (const it of larr) {
          const r = it as Record<string, unknown>;
          const m = String(r.model ?? "unknown");
          const a = agg.get(m) || { spend: 0, requests: 0, pt: 0, ct: 0 };
          a.spend += toNumber(r.spend ?? r.cost);
          a.requests += 1;
          a.pt += toNumber(r.prompt_tokens);
          a.ct += toNumber(r.completion_tokens);
          agg.set(m, a);
        }
      }
      for (const [model, a] of agg) {
        rawList.push({ model, spend: a.spend, requests: a.requests, prompt_tokens: a.pt, completion_tokens: a.ct, total_tokens: a.pt + a.ct });
      }
    }

    list = rawList
      .map((x) => ({
        model: x.model,
        spend: x.spend,
        requests: x.requests,
        prompt_tokens: x.prompt_tokens,
        completion_tokens: x.completion_tokens,
        total_tokens: x.total_tokens,
        avg_tokens_per_request: x.requests > 0 ? x.total_tokens / x.requests : 0,
      }))
      .sort((a, b) => b.spend - a.spend);
  }

  // 附带本地模型数（离线仍可展示）
  let localModels = 0;
  try {
    const r = await queryDb(`SELECT COUNT(*)::int AS n FROM public.models`);
    localModels = Number((r.rows[0] as Record<string, unknown>)?.n) || 0;
  } catch {
    /* ignore */
  }

  return apiSuccess({
    data_source: src,
    list,
    local_models: localModels,
    range: { start_date: range.start_date, end_date: range.end_date },
  });
}