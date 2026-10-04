import { NextRequest } from "next/server";
import { queryDb, apiError, apiSuccess } from "@/lib/db";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import {
  adminFetch,
  parseMonitorRange,
  toNumber,
  type DataSourceInfo,
} from "@/lib/litellm-admin";

// GET /api/v1/monitor/keys - 虚拟密钥花费聚合 + 本地预算结合（admin）
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录或会话已过期", 401, 401);
  const roleErr = requireRole(user, "admin");
  if (roleErr) return roleErr;

  const { searchParams } = new URL(req.url);
  const range = parseMonitorRange(searchParams);

  // 网关侧：各 key 花费
  const res = await adminFetch(
    "/global/spend/keys",
    { start_date: range.start_date, end_date: range.end_date },
  );
  const src: DataSourceInfo = res.ok
    ? { status: "online", reason: undefined }
    : { status: "offline", reason: res.reason };

  const gwByPrefix = new Map<string, { spend: number; calls: number }>();
  if (res.ok) {
    const raw = res.json as Record<string, unknown> | undefined;
    let arr: unknown[] = [];
    if (Array.isArray(raw)) arr = raw as unknown[];
    else if (raw && Array.isArray(raw.data)) arr = raw.data as unknown[];

    // 尝试聚合 spend/logs 拿调用量
    const spendLogs = await adminFetch(
      "/spend/logs",
      { start_date: range.start_date, end_date: range.end_date, page_size: "1000" },
    );
    const keyAgg = new Map<string, { spend: number; calls: number }>();
    if (spendLogs.ok) {
      let logs: unknown[] = [];
      const sj = spendLogs.json as Record<string, unknown> | undefined;
      if (Array.isArray(sj)) logs = sj as unknown[];
      else if (sj && Array.isArray(sj.data)) logs = sj.data as unknown[];
      for (const it of logs) {
        const r = it as Record<string, unknown>;
        // 先取 key 前缀（sk-）或 token 字段
        const keyId = String(r.api_key ?? r.key ?? r.key_alias ?? "");
        const kk = keyAgg.get(keyId) || { spend: 0, calls: 0 };
        kk.spend += toNumber(r.spend ?? r.cost);
        kk.calls += 1;
        keyAgg.set(keyId, kk);
      }
    }

    // 合并 /global/spend/keys 的花费到 keyAgg
    for (const it of arr) {
      const r = it as Record<string, unknown>;
      const kk = String(r.api_key ?? r.key ?? r.token ?? String(r.key_id ?? r.id ?? ""));
      const agg = keyAgg.get(kk) || { spend: 0, calls: 0 };
      agg.spend = Math.max(agg.spend, toNumber(r.spend ?? r.total_spend ?? r.cost));
      keyAgg.set(kk, agg);
    }
    for (const [k, v] of keyAgg) gwByPrefix.set(k, v);
  }

  // 本地 virtual_keys（含预算）
  const vk = await queryDb(
    `SELECT vk.*, t.name AS team_name FROM public.virtual_keys vk
     LEFT JOIN public.teams t ON t.id = vk.team_id
     ORDER BY vk.created_at DESC`,
  );

  const keys = vk.rows.map((row) => {
    const r = row as Record<string, unknown>;
    const prefix = String(r.key ?? "").slice(0, 16);
    const gw = gwByPrefix.get(prefix) || { spend: 0, calls: 0 };
    const monthlyBudget = toNumber(r.monthly_budget);
    const usedBudget = Math.max(toNumber(r.used_budget), gw.spend);
    const enabled = Boolean(r.enabled);
    const over_budget = monthlyBudget > 0 && usedBudget > monthlyBudget;
    return {
      id: String(r.id),
      name: String(r.name ?? ""),
      key_prefix: prefix,
      team_id: String(r.team_id ?? ""),
      team_name: String(r.team_name ?? ""),
      monthly_budget: monthlyBudget,
      used_budget: usedBudget,
      budget_percent: monthlyBudget > 0 ? Math.min(100, (usedBudget / monthlyBudget) * 100) : 0,
      over_budget,
      enabled,
      expires_at: r.expires_at ? String(r.expires_at) : null,
      call_count: Number(r.call_count) || 0,
      gateway_spend: gw.spend,
    };
  });

  return apiSuccess({
    data_source: src,
    list: keys,
    range: { start_date: range.start_date, end_date: range.end_date },
  });
}