"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as ReTooltip,
  ResponsiveContainer,
  LineChart,
  Line,
  Cell,
} from "recharts";
import {
  Activity,
  RefreshCw,
  Database,
  ShieldOff,
  Wallet,
  Cpu,
  TrendingUp,
  CircleDollarSign,
} from "lucide-react";

type DataSource = { status: string; reason?: string; host?: string };

interface OverviewData {
  data_source: DataSource;
  range: { start_date: string; end_date: string; label: string };
  totals: {
    total_spend: number;
    total_calls: number;
    total_prompt_tokens: number;
    total_completion_tokens: number;
    total_tokens: number;
  };
  by_model: { model: string; spend: number; calls: number; tokens: number }[];
  trend: { date: string; spend: number; calls: number }[];
  by_team: { team: string; spend: number; calls: number }[];
  local: {
    virtual_keys: { total: number; enabled: number; active_budget: number; used_budget: number; over_budget: number };
    workflow_runs: { total: number; running: number; succeeded: number; failed: number };
    models: { total: number };
  };
}

interface KeyRow {
  id: string;
  name: string;
  key_prefix: string;
  team_id: string;
  team_name: string;
  monthly_budget: number;
  used_budget: number;
  budget_percent: number;
  over_budget: boolean;
  enabled: boolean;
  call_count: number;
  team_spend: number;
  team_calls: number;
}

interface SpendLogRow {
  time: string;
  model: string;
  model_name: string;
  source: string;
  team: string;
  user: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  spend: number;
  success: boolean;
}

interface ModelRow {
  model: string;
  spend: number;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  avg_tokens_per_request: number;
}

const CHART_COLORS = ["#3b82f6", "#8b5cf6", "#10b981", "#f59e0b", "#ef4444", "#06b6d4", "#ec4899", "#84cc16"];

function fmtMoney(n: number): string {
  return `$${Number(n || 0).toFixed(2)}`;
}
function fmtNum(n: number): string {
  return Number(n || 0).toLocaleString();
}
function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return `${n || 0}`;
}
function fmtDate(t: string): string {
  if (!t) return "-";
  const d = new Date(t);
  if (isNaN(d.getTime())) return t;
  return d.toLocaleString("zh-CN", { hour12: false });
}

export default function MonitorPage() {
  const [range, setRange] = useState("30d");
  const [data, setData] = useState<OverviewData | null>(null);
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [logs, setLogs] = useState<SpendLogRow[]>([]);
  const [models, setModels] = useState<ModelRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [keysSrc, setKeysSrc] = useState<DataSource | null>(null);
  const [logsSrc, setLogsSrc] = useState<DataSource | null>(null);
  const [modelsSrc, setModelsSrc] = useState<DataSource | null>(null);
  const [logPage, setLogPage] = useState(1);
  const [logTotal, setLogTotal] = useState(0);
  const LOG_PAGE_SIZE = 20;

  const fetchOverview = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetch(`/api/v1/monitor/overview?range=${range}`);
      const json = await resp.json();
      if (json.code === 0) setData(json.data as OverviewData);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, [range]);

  const fetchKeys = useCallback(async () => {
    try {
      const resp = await fetch(`/api/v1/monitor/keys?range=${range}`);
      const json = await resp.json();
      if (json.code === 0) {
        setKeys(json.data.list as KeyRow[]);
        setKeysSrc(json.data.data_source as DataSource);
      }
    } catch {
      /* ignore */
    }
  }, [range]);

  const fetchModels = useCallback(async () => {
    try {
      const resp = await fetch(`/api/v1/monitor/models?range=${range}`);
      const json = await resp.json();
      if (json.code === 0) {
        setModels(json.data.list as ModelRow[]);
        setModelsSrc(json.data.data_source as DataSource);
      }
    } catch {
      /* ignore */
    }
  }, [range]);

  const fetchLogs = useCallback(async () => {
    try {
      const resp = await fetch(
        `/api/v1/monitor/spend-logs?range=${range}&page=${logPage}&page_size=${LOG_PAGE_SIZE}`
      );
      const json = await resp.json();
      if (json.code === 0) {
        setLogs(json.data.list as SpendLogRow[]);
        setLogTotal(json.data.total as number);
        setLogsSrc(json.data.data_source as DataSource);
      }
    } catch {
      /* ignore */
    }
  }, [range, logPage]);

  useEffect(() => {
    fetchOverview();
    fetchKeys();
    fetchModels();
    fetchLogs();
    setLogPage(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range]);

  const handleRefresh = () => {
    fetchOverview();
    fetchKeys();
    fetchModels();
    fetchLogs();
  };

  const source = data?.data_source;
  const offline = source?.status !== "online";

  // 模型占比数据（用于饼图，只有在线有数据）
  const modelPie = (data?.by_model || []).slice(0, 8).map((m, i) => ({
    name: m.model,
    value: m.spend,
    color: CHART_COLORS[i % CHART_COLORS.length],
  }));
  const totalModelSpend = modelPie.reduce((s, m) => s + m.value, 0);

  const totalPagesLog = Math.max(1, Math.ceil(logTotal / LOG_PAGE_SIZE));

  return (
    <div className="flex flex-col gap-5 p-6">
      {/* 顶栏：标题 + 数据源状态 + 时间范围 + 刷新 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-semibold text-slate-100">成本监控</h1>
          <Badge
            variant="outline"
            className={
              offline
                ? "border-red-500/40 bg-red-500/10 text-red-400"
                : "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
            }
          >
            {offline ? (
              <>
                <ShieldOff className="mr-1 h-3 w-3" /> 记账不可用
              </>
            ) : (
              <>
                <Database className="mr-1 h-3 w-3" /> 本地记账
              </>
            )}
          </Badge>
          {offline && source?.reason && (
            <span className="text-xs text-slate-500">原因：{source.reason}</span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Select value={range} onValueChange={(v) => setRange(v)}>
            <SelectTrigger className="w-32 bg-slate-900">
              <SelectValue placeholder="时间范围" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="today">今日</SelectItem>
              <SelectItem value="7d">近 7 天</SelectItem>
              <SelectItem value="30d">近 30 天</SelectItem>
              <SelectItem value="this_month">本月</SelectItem>
            </SelectContent>
          </Select>
          <Button variant="outline" size="icon" onClick={handleRefresh}>
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      {/* 离线提示 */}
      {offline && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm text-amber-300">
          本地调用记账暂不可用，无法获取花费数据。以下展示本地可统计的信息（密钥预算、工作流、模型数）。
        </div>
      )}

      {/* 概览卡片（本地侧始终展示） */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4 lg:grid-cols-5">
        <OverviewCard
          label="总花费"
          value={fmtMoney(data?.totals.total_spend ?? 0)}
          icon={<CircleDollarSign className="h-4 w-4 text-blue-400" />}
        />
        <OverviewCard
          label="总调用量"
          value={fmtNum(data?.totals.total_calls ?? 0)}
          icon={<Activity className="h-4 w-4 text-violet-400" />}
        />
        <OverviewCard
          label="总 Token"
          value={fmtTokens(data?.totals.total_tokens ?? 0)}
          icon={<Cpu className="h-4 w-4 text-emerald-400" />}
        />
        <OverviewCard
          label="活跃密钥"
          value={String(data?.local.virtual_keys.enabled ?? 0)}
          icon={<Wallet className="h-4 w-4 text-amber-400" />}
        />
        <OverviewCard
          label="本地运行"
          value={String(data?.local.workflow_runs.total ?? 0)}
          icon={<TrendingUp className="h-4 w-4 text-cyan-400" />}
        />
      </div>

      {/* 图表区 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* 按天花费趋势 */}
        <Card className="bg-slate-900/60">
          <CardHeader>
            <CardTitle className="text-sm font-medium text-slate-300">按天花费趋势</CardTitle>
          </CardHeader>
          <CardContent>
            {(data?.trend || []).length > 0 ? (
              <ResponsiveContainer width="100%" height={220}>
                <LineChart data={data!.trend}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#334155" />
                  <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} tickFormatter={(v) => String(v).slice(5)} />
                  <YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} tickFormatter={(v) => `$${v}`} />
                  <ReTooltip
                    formatter={(value: unknown) => {
                      const v = Number(value);
                      return [`$ ${fmtMoney(v)}`, "花费"];
                    }}
                    contentStyle={{ background: "#1e293b", border: "1px solid #475569", borderRadius: 8 }}
                  />
                  <Line type="monotone" dataKey="spend" stroke="#3b82f6" strokeWidth={2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            ) : (
              <Empty inline />
            )}
          </CardContent>
        </Card>

        {/* 按模型花费占比 */}
        <Card className="bg-slate-900/60">
          <CardHeader>
            <CardTitle className="text-sm font-medium text-slate-300">按模型花费占比</CardTitle>
          </CardHeader>
          <CardContent>
            {modelPie.length > 0 ? (
              <ResponsiveContainer width="100%" height={220}>
                <BarChart data={modelPie}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#334155" vertical={false} />
                  <XAxis dataKey="name" tick={{ fill: "#94a3b8", fontSize: 10 }} />
                  <YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} tickFormatter={(v) => `$${v}`} />
                  <ReTooltip
                    formatter={(value: unknown) => [
                      `${fmtMoney(Number(value))} (${totalModelSpend ? ((Number(value) / totalModelSpend) * 100).toFixed(1) : 0}%)`,
                      "花费",
                    ]}
                    contentStyle={{ background: "#1e293b", border: "1px solid #475569", borderRadius: 8 }}
                  />
                  <Bar dataKey="value" radius={[4, 4, 0, 0]}>
                    {modelPie.map((entry, i) => (
                      <Cell key={i} fill={entry.color} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <Empty inline />
            )}
          </CardContent>
        </Card>
      </div>

      {/* 虚拟密钥预算表 */}
      <Card className="bg-slate-900/60">
        <CardHeader>
          <CardTitle className="text-sm font-medium text-slate-300">
            虚拟密钥预算{keysSrc && keysSrc.status !== "online" ? "（记账不可用，展示本地预算）" : ""}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {keys.length === 0 ? (
            <Empty />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>名称</TableHead>
                  <TableHead>团队</TableHead>
                  <TableHead className="text-right">月度预算</TableHead>
                  <TableHead className="text-right">已用（团队本期）</TableHead>
                  <TableHead>预算占用</TableHead>
                  <TableHead className="text-center">状态</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {keys.map((k) => (
                  <TableRow key={k.id}>
                    <TableCell>
                      <div className="font-mono text-xs">{k.name || k.key_prefix || "-"}</div>
                      <div className="font-mono text-[11px] text-slate-500">{k.key_prefix}</div>
                    </TableCell>
                    <TableCell className="text-sm text-slate-400">{k.team_name || k.team_id || "-"}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{fmtMoney(k.monthly_budget)}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{fmtMoney(k.used_budget)}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <div className="h-2 w-28 overflow-hidden rounded-full bg-slate-800">
                          <div
                            className={`h-full rounded-full ${k.over_budget ? "bg-red-500" : "bg-blue-500"}`}
                            style={{ width: `${Math.min(100, k.budget_percent)}%` }}
                          />
                        </div>
                        <span className={`text-xs font-mono ${k.over_budget ? "text-red-400" : "text-slate-400"}`}>
                          {k.budget_percent.toFixed(0)}%
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="text-center">
                      {k.over_budget ? (
                        <Badge className="border-red-500/40 bg-red-500/10 text-red-400">超支</Badge>
                      ) : k.enabled ? (
                        <Badge className="border-emerald-500/40 bg-emerald-500/10 text-emerald-400">正常</Badge>
                      ) : (
                        <Badge className="border-slate-600 bg-slate-800 text-slate-400">已禁用</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* 按模型汇总 */}
      <Card className="bg-slate-900/60">
        <CardHeader>
          <CardTitle className="text-sm font-medium text-slate-300">
            按模型汇总{modelsSrc && modelsSrc.status !== "online" ? "（记账不可用）" : ""}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {models.length === 0 ? (
            <Empty />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>模型</TableHead>
                  <TableHead className="text-right">花费</TableHead>
                  <TableHead className="text-right">请求数</TableHead>
                  <TableHead className="text-right">Prompt Tokens</TableHead>
                  <TableHead className="text-right">Completion Tokens</TableHead>
                  <TableHead className="text-right">平均 Token/请求</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {models.map((m) => (
                  <TableRow key={m.model}>
                    <TableCell className="font-mono text-sm">{m.model}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{fmtMoney(m.spend)}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{fmtNum(m.requests)}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{fmtNum(m.prompt_tokens)}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{fmtNum(m.completion_tokens)}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{fmtNum(m.avg_tokens_per_request)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* 花费明细 */}
      <Card className="bg-slate-900/60">
        <CardHeader>
          <CardTitle className="text-sm font-medium text-slate-300">
            花费明细{logsSrc && logsSrc.status !== "online" ? "（记账不可用）" : ""}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {logs.length === 0 ? (
            <Empty />
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>时间</TableHead>
                    <TableHead>模型</TableHead>
                    <TableHead>来源</TableHead>
                    <TableHead className="text-right">Token</TableHead>
                    <TableHead className="text-right">花费</TableHead>
                    <TableHead className="text-center">状态</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {logs.map((l, i) => (
                    <TableRow key={i}>
                      <TableCell className="text-xs text-slate-400">{fmtDate(l.time)}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {l.model || "-"}
                        {l.model_name && l.model_name !== l.model && (
                          <span className="ml-1 text-[11px] text-slate-500">{l.model_name}</span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-slate-400">{l.source || "other"}</TableCell>
                      <TableCell className="text-right font-mono text-xs">{fmtNum(l.total_tokens)}</TableCell>
                      <TableCell className="text-right font-mono text-sm text-emerald-400">{fmtMoney(l.spend)}</TableCell>
                      <TableCell className="text-center">
                        <Badge
                          className={
                            l.success
                              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
                              : "border-red-500/40 bg-red-500/10 text-red-400"
                          }
                        >
                          {l.success ? "成功" : "失败"}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <div className="mt-3 flex items-center justify-between">
                <span className="text-xs text-slate-500">共 {fmtNum(logTotal)} 条</span>
                <div className="flex gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={logPage <= 1}
                    onClick={() => setLogPage((p) => Math.max(1, p - 1))}
                  >
                    上一页
                  </Button>
                  <span className="px-3 text-xs text-slate-400">
                    {logPage} / {totalPagesLog}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={logPage >= totalPagesLog}
                    onClick={() => setLogPage((p) => p + 1)}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function OverviewCard({
  label,
  value,
  icon,
}: {
  label: string;
  value: string;
  icon: React.ReactNode;
}) {
  return (
    <Card className="bg-slate-900/60">
      <CardContent className="p-4">
        <div className="flex items-center justify-between text-xs text-slate-500">
          <span>{label}</span>
          {icon}
        </div>
        <div className="mt-2 text-2xl font-semibold text-slate-100">{value}</div>
      </CardContent>
    </Card>
  );
}

function Empty({ inline = false }: { inline?: boolean }) {
  if (inline) {
    return (
      <div className="flex h-[220px] items-center justify-center text-xs text-slate-500">
        （暂无数据）
      </div>
    );
  }
  return (
    <div className="flex h-24 items-center justify-center text-xs text-slate-500">
      暂无数据
    </div>
  );
}