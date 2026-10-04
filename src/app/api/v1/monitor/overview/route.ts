import { NextRequest } from "next/server";
import { queryDb, apiError, apiSuccess, fixNumericFields } from "@/lib/db";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import {
  adminFetch,
  parseMonitorRange,
  toNumber,
  type DataSourceInfo,
} from "@/lib/litellm-admin";

// GET /api/v1/monitor/overview - 监控总览（admin）
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录或会话已过期", 401, 401);
  const roleErr = requireRole(user, "admin");
  if (roleErr) return roleErr;

  const { searchParams } = new URL(req.url);
  const range = parseMonitorRange(searchParams);

  // 1) 网关数据（可离线降级）
  const sourceProbe = await adminFetch(
    "/global/spend/report",
    { start_date: range.start_date, end_date: range.end_date },
  );
  const src: DataSourceInfo = sourceProbe.ok
    ? { status: "online", reason: undefined }
    : { status: "offline", reason: sourceProbe.reason };

  // 尝试聚合 spend/logs 作为明细口径（若 /global/spend/report 不可用则整体视为离线）
  let gatewayTotals = { total_spend: 0, total_calls: 0, total_prompt_tokens: 0, total_completion_tokens: 0, total_tokens: 0 };
  let byModel: Array<{ model: string; spend: number; calls: number; tokens: number }> = [];
  let trend: Array<{ date: string; spend: number; calls: number }> = [];
  let byTeam: Array<{ team: string; spend: number; calls: number }> = [];
  let byKey: Array<{ key: string; spend: number; calls: number }> = [];

  if (src.status === "online") {
    const spendLogs = await adminFetch(
      "/spend/logs",
      { start_date: range.start_date, end_date: range.end_date, page_size: "1000" },
    );
    if (spendLogs.ok) {
      const logs = normalizeLogs(spendLogs.json);
      const agg = aggregateLogs(logs, range);
      gatewayTotals = agg.totals;
      byModel = agg.byModel;
      trend = agg.trend;
      byTeam = agg.byTeam;
      byKey = agg.byKey;
      // 若 report 有更权威的总花费，以其覆盖（可选）
      const report = sourceProbe.json as Record<string, unknown> | undefined;
      const reportTotal = report ? toNumber(report.total_spend ?? report.total_cost ?? report.spend) : 0;
      if (reportTotal > 0) gatewayTotals.total_spend = reportTotal;
    } else {
      src.status = "offline";
      src.reason = spendLogs.reason || src.reason;
    }
  }

  // 2) 本地统计（不依赖网关，离线仍展示）
  const local = await loadLocalStats();

  const data = {
    range: { start_date: range.start_date, end_date: range.end_date, label: searchParams.get("range") || "30d" },
    gateway: gatewayTotals,
    by_model: byModel,
    trend,
    by_team: byTeam,
    by_key: byKey,
    local,
    data_source: src,
  };

  return apiSuccess(data);
}

// ============ 辅助 ============

function normalizeLogs(raw: unknown): Array<Record<string, unknown>> {
  // spend/logs 响应可能是 { data: [...] } 或数组
  let arr: unknown[] = [];
  if (Array.isArray(raw)) arr = raw;
  else if (raw && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    if (Array.isArray(r.data)) arr = r.data as unknown[];
    else if (Array.isArray(r.results)) arr = r.results as unknown[];
  }
  return arr.filter((x) => x && typeof x === "object") as Array<Record<string, unknown>>;
}

function daysBetween(start_ts: number, end_ts: number): number {
  const day = 86400000;
  return Math.max(1, Math.ceil((end_ts - start_ts) / day));
}

function toDateKeyField(row: Record<string, unknown>): { day: string; ts: number } {
  const st = row.start_time ?? row.startTime ?? row.time ?? row.created_at;
  if (st) {
    const d = new Date(st as string);
    if (!isNaN(d.getTime())) {
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      return { day: `${d.getFullYear()}-${mm}-${dd}`, ts: d.getTime() };
    }
  }
  return { day: "unknown", ts: 0 };
}

/** 从 spend/logs 聚合出法定结构（与网关真实字段解耦，主用 start_time/spend/...） */
function aggregateLogs(
  logs: Array<Record<string, unknown>>,
  range: { start_ts: number; end_ts: number },
): {
  totals: { total_spend: number; total_calls: number; total_prompt_tokens: number; total_completion_tokens: number; total_tokens: number };
  byModel: Array<{ model: string; spend: number; calls: number; tokens: number }>;
  trend: Array<{ date: string; spend: number; calls: number }>;
  byTeam: Array<{ team: string; spend: number; calls: number }>;
  byKey: Array<{ key: string; spend: number; calls: number }>;
} {
  const totals = {
    total_spend: 0,
    total_calls: 0,
    total_prompt_tokens: 0,
    total_completion_tokens: 0,
    total_tokens: 0,
  };
  const modelMap = new Map<string, { spend: number; calls: number; tokens: number }>();
  const teamMap = new Map<string, { spend: number; calls: number }>();
  const keyMap = new Map<string, { spend: number; calls: number }>();
  const trendMap = new Map<string, { spend: number; calls: number }>();
  const buckets = daysBetween(range.start_ts, range.end_ts);

  for (const row of logs) {
    const spend = toNumber(row.spend ?? row.cost ?? row.total_cost);
    const pt = toNumber(row.prompt_tokens);
    const ct = toNumber(row.completion_tokens);
    const tokens = pt + ct;
    const model = String(row.model || "unknown");
    const team = String(row.team ?? row.team_id ?? "none") || "none";
    const key = String(row.api_key ?? row.key ?? "unknown") || "unknown";

    totals.total_spend += spend;
    totals.total_calls += 1;
    totals.total_prompt_tokens += pt;
    totals.total_completion_tokens += ct;
    totals.total_tokens += tokens;

    const m = modelMap.get(model) || { spend: 0, calls: 0, tokens: 0 };
    m.spend += spend; m.calls += 1; m.tokens += tokens;
    modelMap.set(model, m);

    const t = teamMap.get(team) || { spend: 0, calls: 0 };
    t.spend += spend; t.calls += 1;
    teamMap.set(team, t);

    const k = keyMap.get(key) || { spend: 0, calls: 0 };
    k.spend += spend; k.calls += 1;
    keyMap.set(key, k);

    const { day } = toDateKeyField(row);
    const d = trendMap.get(day) || { spend: 0, calls: 0 };
    d.spend += spend; d.calls += 1;
    trendMap.set(day, d);
  }

  // trend 补零（保证图表连续）
  if (buckets <= 60) {
    for (let i = 0; i < buckets; i++) {
      const d = new Date(range.start_ts + i * 86400000);
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      const day = `${d.getFullYear()}-${mm}-${dd}`;
      if (!trendMap.has(day)) trendMap.set(day, { spend: 0, calls: 0 });
    }
  }

  return {
    totals,
    byModel: [...modelMap.entries()]
      .map(([model, v]) => ({ model, spend: v.spend, calls: v.calls, tokens: v.tokens }))
      .sort((a, b) => b.spend - a.spend),
    trend: [...trendMap.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, v]) => ({ date, spend: v.spend, calls: v.calls })),
    byTeam: [...teamMap.entries()]
      .map(([team, v]) => ({ team, spend: v.spend, calls: v.calls }))
      .sort((a, b) => b.spend - a.spend),
    byKey: [...keyMap.entries()]
      .map(([key, v]) => ({ key, spend: v.spend, calls: v.calls }))
      .sort((a, b) => b.spend - a.spend),
  };
}

/** 本地统计（不依赖网关） */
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