// LiteLLM 管理（Admin/成本）API 封装
// 服务端专用，不要在前端组件中导入。
// 提供：超时控制、短时内存缓存、网关离线优雅降级（绝不 500 / 白屏 / 泄露 master key）。
import { getBaseUrl } from "./litellm";

const REQUEST_TIMEOUT_MS = 12000; // 12s 超时
const CACHE_TTL_MS = 30000; // 30s 内存缓存

export type DataSourceStatus = "online" | "offline";

export interface DataSourceInfo {
  status: DataSourceStatus;
  reason?: string; // 可读原因（已脱敏，不回传内部错误/密钥）
  host?: string;
}

export interface AdminFetchResult {
  ok: boolean;
  status: DataSourceStatus;
  reason?: string;
  json?: unknown;
  fromCache?: boolean;
}

// 进程级短时缓存（与项目 litellm.ts 风格一致），避免仪表盘频繁打网关
interface CacheEntry {
  value: AdminFetchResult;
  expireAt: number;
}
const cache = new Map<string, CacheEntry>();

function getMasterKey(): string {
  return process.env.LITELLM_MASTER_KEY || "";
}

function describeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "(unknown)";
  }
}

/** 按 URL 做短时缓存 */
function cacheGet(key: string): AdminFetchResult | null {
  const hit = cache.get(key);
  if (hit && hit.expireAt > Date.now()) return hit.value;
  return null;
}
function cacheSet(key: string, value: AdminFetchResult): void {
  cache.set(key, { value, expireAt: Date.now() + CACHE_TTL_MS });
}

/**
 * 核心：带鉴权 + 超时 + 降级的管理 API 请求。
 * 仅暴露 ok / status / reason / 解析后的 json，master key 与内部堆栈永不外泄。
 */
export async function adminFetch(
  path: string,
  params?: Record<string, string>,
  opts: { useCache?: boolean; bypassCache?: boolean } = {},
): Promise<AdminFetchResult> {
  const { useCache = true, bypassCache = false } = opts;
  const baseUrl = await getBaseUrl();
  if (!baseUrl) {
    return { ok: false, status: "offline", reason: "网关地址未配置" };
  }
  const masterKey = getMasterKey();

  let url = baseUrl.replace(/\/+$/, "") + path;
  if (params && Object.keys(params).length > 0) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") qs.set(k, v);
    }
    const s = qs.toString();
    if (s) url += "?" + s;
  }

  const cacheKey = url;
  if (useCache && !bypassCache) {
    const hit = cacheGet(cacheKey);
    if (hit) return { ...hit, fromCache: true };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${masterKey}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    const contentType = res.headers.get("content-type") || "";
    const text = await res.text();

    // 非 JSON（如 cpolar 404 HTML / 隧道失效）视为离线，原因可读
    if (!contentType.includes("application/json") && !contentType.includes("json")) {
      const result: AdminFetchResult = {
        ok: false,
        status: "offline",
        reason: `网关返回非 JSON（地址失效或隧道未启动）：${describeHost(url)} HTTP ${res.status}`,
      };
      if (useCache) cacheSet(cacheKey, result);
      return result;
    }

    // 鉴权失败也按离线处理（原因是鉴权失败，不细报）
    if (res.status === 401 || res.status === 403) {
      const result: AdminFetchResult = {
        ok: false,
        status: "offline",
        reason: "网关鉴权失败（Master Key 无效或未配置）",
      };
      if (useCache) cacheSet(cacheKey, result);
      return result;
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      const result: AdminFetchResult = {
        ok: false,
        status: "offline",
        reason: `网关返回了无法解析的内容（可能地址失效）：${describeHost(url)}`,
      };
      if (useCache) cacheSet(cacheKey, result);
      return result;
    }

    if (!res.ok) {
      const result: AdminFetchResult = {
        ok: false,
        status: "offline",
        reason: `网关请求失败（HTTP ${res.status}）`,
      };
      if (useCache) cacheSet(cacheKey, result);
      return result;
    }

    const result: AdminFetchResult = { ok: true, status: "online", json };
    if (useCache) cacheSet(cacheKey, result);
    return result;
  } catch (e: unknown) {
    clearTimeout(timer);
    const aborted = (e as { name?: string })?.name === "AbortError";
    const result: AdminFetchResult = {
      ok: false,
      status: "offline",
      reason: aborted ? "网关连接超时" : `网关连接失败：${describeHost(url)}`,
    };
    if (useCache) cacheSet(cacheKey, result);
    return result;
  }
}

/** 解析管理 API 返回的 spend（不同端点字段略有差异） */
export function toNumber(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 探活：用 /global/spend/report 充当在线/离线状态判定（带缓存）。
 * 若该端点不可用，回退探测 /health/liveness。
 */
export async function getDataSourceStatus(bypassCache = false): Promise<DataSourceInfo> {
  const probe = bypassCache
    ? await adminFetch("/global/spend/report", { start_date: _daysAgo(30), end_date: _today() }, { bypassCache: true })
    : await adminFetch("/global/spend/report", { start_date: _daysAgo(30), end_date: _today() });
  if (probe.ok) {
    const baseUrl = await getBaseUrl();
    return { status: "online", host: baseUrl ? describeHost(baseUrl) : undefined };
  }
  // 回退：health/liveness
  const health = bypassCache
    ? await adminFetch("/health/liveness", undefined, { bypassCache: true, useCache: false })
    : await adminFetch("/health/liveness", undefined, { useCache: false });
  if (health.ok) return { status: "online", reason: probe.reason, host: health.json ? undefined : undefined };
  return { status: "offline", reason: probe.reason || health.reason };
}

// ============ 时间工具 ============
function _dateStr(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function _today(): string {
  return _dateStr(new Date());
}
function _daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return _dateStr(d);
}

/**
 * 解析统一时间范围参数。
 * 支持 range=today/7d/30d/this_month 或显式 start_time/end_time（ISO 或 YYYY-MM-DD）。
 * 默认 30d。返回 { start_date, end_date }（LiteLLM 管理端点用 YYYY-MM-DD）。
 */
export function parseMonitorRange(params: URLSearchParams): {
  start_date: string;
  end_date: string;
  start_ts: number;
  end_ts: number;
} {
  const range = params.get("range") || "30d";
  let start: Date;
  let end = new Date();

  switch (range) {
    case "today": {
      const now = new Date();
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      break;
    }
    case "7d":
      start = new Date(Date.now() - 7 * 86400000);
      break;
    case "this_month": {
      const now = new Date();
      start = new Date(now.getFullYear(), now.getMonth(), 1);
      break;
    }
    case "30d":
    default:
      start = new Date(Date.now() - 30 * 86400000);
      break;
  }

  const rawStart = params.get("start_time");
  const rawEnd = params.get("end_time");
  if (rawStart) {
    const d = new Date(rawStart);
    if (!isNaN(d.getTime())) start = d;
  }
  if (rawEnd) {
    const d = new Date(rawEnd);
    if (!isNaN(d.getTime())) end = d;
  }

  return {
    start_date: _dateStr(new Date(Math.min(start.getTime(), end.getTime()))),
    end_date: _dateStr(new Date(Math.max(start.getTime(), end.getTime()))),
    start_ts: start.getTime(),
    end_ts: end.getTime(),
  };
}

// ============ 各指标骨架（供接口层组装，结构与网关无关，离线可空） ============

export interface MonitorTotals {
  total_spend: number;
  total_calls: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  total_tokens: number;
}

export type Rule = { ok: boolean; reason?: string; host?: string };

/** 组装统一返回骨架：接口必定 200，含 data_source 状态与健壮的空数据。 */
export function buildMonitorPayload<T>(rule: Rule, data: T) {
  return {
    data_source: { status: rule.ok ? "online" : "offline", reason: rule.reason, host: rule.host },
    data,
  };
}