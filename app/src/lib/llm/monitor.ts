// 成本监控数据源：本地 llm_usage_logs（不再依赖 LiteLLM 管理 API）
// 服务端专用。

export interface MonitorRange {
  /** YYYY-MM-DD */
  start_date: string;
  /** YYYY-MM-DD */
  end_date: string;
  /** 毫秒时间戳（含） */
  start_ts: number;
  /** 毫秒时间戳（含） */
  end_ts: number;
}

function dateStr(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * 解析时间范围参数。
 * 支持 range=today/7d/30d/this_month 或显式 start_time/end_time（ISO 或 YYYY-MM-DD）。
 * 默认 30d。
 */
export function parseMonitorRange(params: URLSearchParams): MonitorRange {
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

  const startDate = new Date(Math.min(start.getTime(), end.getTime()));
  const endDate = new Date(Math.max(start.getTime(), end.getTime()));

  return {
    start_date: dateStr(startDate),
    end_date: dateStr(endDate),
    start_ts: startDate.getTime(),
    end_ts: endDate.getTime(),
  };
}

/** SQL 查询用的 ISO 边界（与时间范围一致） */
export function rangeBounds(range: MonitorRange): { from: string; to: string } {
  return {
    from: new Date(range.start_ts).toISOString(),
    to: new Date(range.end_ts).toISOString(),
  };
}
