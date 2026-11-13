"use client";

import { useState, useEffect, useCallback } from "react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Search,
  RefreshCw,
  Download,
  ShieldAlert,
  ChevronLeft,
  ChevronRight,
  ScrollText,
} from "lucide-react";

interface AuditLog {
  id: string;
  ts: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_role: string | null;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  result: "success" | "failure";
  request_ip: string | null;
  user_agent: string | null;
  request_path: string | null;
  request_method: string | null;
  detail: unknown;
  error_msg: string | null;
}

interface Summary {
  total: number;
  failure: number;
  success: number;
  by_action: { action: string; count: number }[];
  by_actor: {
    actor_id: string;
    actor_email: string;
    count: number;
  }[];
  by_day: { day: string; count: number; failure: number }[];
}

const ACTION_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "全部动作" },
  { value: "auth.login.success", label: "登录成功" },
  { value: "auth.login.failure", label: "登录失败" },
  { value: "auth.logout", label: "退出登录" },
  { value: "auth.change_password", label: "修改密码" },
  { value: "user.*", label: "用户管理" },
  { value: "team.*", label: "团队管理" },
  { value: "workflow.*", label: "工作流操作" },
  { value: "model.*", label: "模型管理" },
  { value: "skill.*", label: "技能管理" },
  { value: "file.*", label: "文件操作" },
  { value: "permission.denied", label: "权限拒绝" },
];

function formatTime(ts: string): string {
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
      d.getHours(),
    )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return ts;
  }
}

function actionBadgeClass(action: string): string {
  if (action.startsWith("auth.")) return "bg-blue-500/15 text-blue-400 border-blue-500/30";
  if (action.startsWith("user.")) return "bg-violet-500/15 text-violet-400 border-violet-500/30";
  if (action.startsWith("team.")) return "bg-cyan-500/15 text-cyan-400 border-cyan-500/30";
  if (action.startsWith("workflow.")) return "bg-emerald-500/15 text-emerald-400 border-emerald-500/30";
  if (action.startsWith("model.")) return "bg-amber-500/15 text-amber-400 border-amber-500/30";
  if (action.startsWith("skill.")) return "bg-pink-500/15 text-pink-400 border-pink-500/30";
  if (action.startsWith("file.")) return "bg-sky-500/15 text-sky-400 border-sky-500/30";
  if (action.startsWith("permission.")) return "bg-red-500/15 text-red-400 border-red-500/30";
  return "bg-slate-500/15 text-slate-400 border-slate-500/30";
}

export default function AuditPage() {
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const pageSize = 20;

  const [keyword, setKeyword] = useState("");
  const [action, setAction] = useState("");
  const [result, setResult] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [detailLog, setDetailLog] = useState<AuditLog | null>(null);

  const buildQuery = useCallback(
    (extraPage?: number): string => {
      const p = new URLSearchParams();
      p.set("page", String(extraPage ?? page));
      p.set("page_size", String(pageSize));
      if (keyword) p.set("keyword", keyword);
      if (action) p.set("action", action);
      if (result) p.set("result", result);
      if (start) p.set("start", new Date(start).toISOString());
      if (end) p.set("end", new Date(end).toISOString());
      return p.toString();
    },
    [page, keyword, action, result, start, end],
  );

  const fetchLogs = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetch(`/api/v1/audit-logs?${buildQuery()}`);
      const json = await resp.json();
      if (json.code === 0) {
        setLogs(json.data.list as AuditLog[]);
        setTotal(json.data.total);
      }
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, [buildQuery]);

  const fetchSummary = useCallback(async () => {
    try {
      const p = new URLSearchParams();
      if (action) p.set("action", action);
      if (result) p.set("result", result);
      if (start) p.set("start", new Date(start).toISOString());
      if (end) p.set("end", new Date(end).toISOString());
      const resp = await fetch(`/api/v1/audit-logs/summary?${p.toString()}`);
      const json = await resp.json();
      if (json.code === 0) setSummary(json.data as Summary);
    } catch {
      /* ignore */
    }
  }, [action, result, start, end]);

  useEffect(() => {
    fetchLogs();
  }, [fetchLogs]);

  useEffect(() => {
    fetchSummary();
  }, [fetchSummary]);

  const handleSearch = () => {
    setPage(1);
  };

  const handleExport = () => {
    const p = new URLSearchParams();
    if (keyword) p.set("keyword", keyword);
    if (action) p.set("action", action);
    if (result) p.set("result", result);
    if (start) p.set("start", new Date(start).toISOString());
    if (end) p.set("end", new Date(end).toISOString());
    window.open(`/api/v1/audit-logs/export?${p.toString()}`, "_blank");
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-5">
      {/* 页头 */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-slate-100 flex items-center gap-2">
            <ScrollText className="h-6 w-6 text-blue-400" />
            审计日志
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            追踪关键操作、登录行为与越权访问，所有敏感字段自动脱敏
          </p>
        </div>
        <Button
          variant="outline"
          className="gap-2 border-slate-700 bg-slate-800/60 text-slate-200 hover:bg-slate-700/60"
          onClick={handleExport}
        >
          <Download className="h-4 w-4" />
          导出 CSV
        </Button>
      </div>

      {/* 统计卡片 */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-4">
          <div className="text-sm text-slate-400">记录总数</div>
          <div className="mt-2 text-3xl font-semibold text-slate-100">
            {summary?.total ?? "-"}
          </div>
        </div>
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-4">
          <div className="text-sm text-emerald-400/90">成功操作</div>
          <div className="mt-2 text-3xl font-semibold text-emerald-400">
            {summary?.success ?? "-"}
          </div>
        </div>
        <div className="rounded-lg border border-red-500/30 bg-red-500/5 p-4">
          <div className="flex items-center gap-1.5 text-sm text-red-400/90">
            <ShieldAlert className="h-4 w-4" />
            失败 / 拒绝
          </div>
          <div className="mt-2 text-3xl font-semibold text-red-400">
            {summary?.failure ?? "-"}
          </div>
        </div>
      </div>

      {/* 动作分布 */}
      {summary && summary.by_action.length > 0 && (
        <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-4">
          <div className="mb-3 text-sm font-medium text-slate-300">动作分布</div>
          <div className="flex flex-wrap gap-2">
            {summary.by_action.map((item) => (
              <Badge
                key={item.action}
                variant="outline"
                className={`${actionBadgeClass(item.action)} font-mono`}
              >
                {item.action} · {item.count}
              </Badge>
            ))}
          </div>
        </div>
      )}

      {/* 筛选栏 */}
      <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:flex-wrap">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
            <Input
              placeholder="搜索操作者 / 资源 / 动作 / 错误信息"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSearch();
              }}
              className="border-slate-700 bg-slate-800/80 pl-9 text-slate-200 placeholder:text-slate-500 focus-visible:ring-blue-500"
            />
          </div>

          <Select
            value={action}
            onValueChange={(v) => {
              setAction(v);
              setPage(1);
            }}
          >
            <SelectTrigger className="w-[160px] border-slate-700 bg-slate-800/80 text-slate-200">
              <SelectValue placeholder="动作" />
            </SelectTrigger>
            <SelectContent className="border-slate-700 bg-slate-800 text-slate-200">
              {ACTION_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={result}
            onValueChange={(v) => {
              setResult(v);
              setPage(1);
            }}
          >
            <SelectTrigger className="w-[130px] border-slate-700 bg-slate-800/80 text-slate-200">
              <SelectValue placeholder="结果" />
            </SelectTrigger>
            <SelectContent className="border-slate-700 bg-slate-800 text-slate-200">
              <SelectItem value="">全部结果</SelectItem>
              <SelectItem value="success">成功</SelectItem>
              <SelectItem value="failure">失败</SelectItem>
            </SelectContent>
          </Select>

          <Input
            type="datetime-local"
            value={start}
            onChange={(e) => {
              setStart(e.target.value);
              setPage(1);
            }}
            className="w-[200px] border-slate-700 bg-slate-800/80 text-slate-200"
          />
          <span className="text-slate-500">至</span>
          <Input
            type="datetime-local"
            value={end}
            onChange={(e) => {
              setEnd(e.target.value);
              setPage(1);
            }}
            className="w-[200px] border-slate-700 bg-slate-800/80 text-slate-200"
          />

          <div className="flex gap-2">
            <Button
              variant="outline"
              className="gap-2 border-slate-700 bg-slate-800/60 text-slate-200 hover:bg-slate-700/60"
              onClick={handleSearch}
            >
              <Search className="h-4 w-4" />
              查询
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="text-slate-400 hover:text-slate-200"
              onClick={() => {
                setKeyword("");
                setAction("");
                setResult("");
                setStart("");
                setEnd("");
                setPage(1);
              }}
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* 日志表格 */}
      <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="border-slate-700/70 hover:bg-transparent">
              <TableHead className="h-11 text-xs font-medium text-slate-400">时间</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">操作者</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">动作</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">资源</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">IP</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">结果</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={6} className="h-32 text-center text-slate-500">
                  <RefreshCw className="mx-auto h-5 w-5 animate-spin" />
                </TableCell>
              </TableRow>
            ) : logs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="h-32 text-center text-slate-500">
                  暂无审计记录
                </TableCell>
              </TableRow>
            ) : (
              logs.map((log) => (
                <TableRow
                  key={log.id}
                  onClick={() => setDetailLog(log)}
                  className="cursor-pointer border-slate-800/60 hover:bg-slate-800/40"
                >
                  <TableCell className="text-xs text-slate-400 whitespace-nowrap">
                    {formatTime(log.ts)}
                  </TableCell>
                  <TableCell>
                    <div className="text-sm text-slate-200">
                      {log.actor_email || "未登录/未知"}
                    </div>
                    {log.actor_role && (
                      <div className="text-[11px] text-slate-500">{log.actor_role}</div>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant="outline"
                      className={`${actionBadgeClass(log.action)} font-mono text-[11px]`}
                    >
                      {log.action}
                    </Badge>
                  </TableCell>
                  <TableCell className="max-w-[180px]">
                    <div className="truncate text-xs text-slate-400">
                      {log.resource_type ? `${log.resource_type}` : "-"}
                    </div>
                    <div className="truncate text-[11px] text-slate-500 font-mono">
                      {log.resource_id || ""}
                    </div>
                  </TableCell>
                  <TableCell className="text-xs text-slate-500 font-mono">
                    {log.request_ip || "-"}
                  </TableCell>
                  <TableCell>
                    {log.result === "success" ? (
                      <Badge
                        variant="outline"
                        className="border-emerald-500/30 bg-emerald-500/10 text-emerald-400 text-[11px]"
                      >
                        成功
                      </Badge>
                    ) : (
                      <Badge
                        variant="outline"
                        className="border-red-500/30 bg-red-500/10 text-red-400 text-[11px]"
                      >
                        失败
                      </Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>

        {/* 分页 */}
        <div className="flex items-center justify-between border-t border-slate-700/70 px-4 py-3">
          <div className="text-xs text-slate-500">
            共 {total} 条，第 {page} / {totalPages} 页
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="icon"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="h-8 w-8 border-slate-700 bg-slate-800/60 text-slate-300 hover:bg-slate-700/60 disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="outline"
              size="icon"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="h-8 w-8 border-slate-700 bg-slate-800/60 text-slate-300 hover:bg-slate-700/60 disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* 详情弹窗 */}
      <Dialog open={!!detailLog} onOpenChange={(open) => !open && setDetailLog(null)}>
        <DialogContent className="max-w-2xl border-slate-700 bg-slate-900 text-slate-200">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Badge
                variant="outline"
                className={`${
                  detailLog ? actionBadgeClass(detailLog.action) : ""
                } font-mono`}
              >
                {detailLog?.action}
              </Badge>
            </DialogTitle>
          </DialogHeader>
          {detailLog && (
            <div className="space-y-3 text-sm">
              <div className="grid grid-cols-3 gap-2">
                <div className="text-slate-500">时间</div>
                <div className="col-span-2 text-slate-300">{formatTime(detailLog.ts)}</div>

                <div className="text-slate-500">操作者</div>
                <div className="col-span-2 text-slate-300">
                  {detailLog.actor_email || "未登录/未知"}
                  <span className="ml-2 text-xs text-slate-500">
                    ({detailLog.actor_id || "null"})
                  </span>
                </div>

                <div className="text-slate-500">资源</div>
                <div className="col-span-2 break-all text-slate-300 font-mono text-xs">
                  {detailLog.resource_type || "-"} / {detailLog.resource_id || "-"}
                </div>

                <div className="text-slate-500">请求</div>
                <div className="col-span-2 break-all text-slate-300 font-mono text-xs">
                  {detailLog.request_method} {detailLog.request_path}
                </div>

                <div className="text-slate-500">IP / UA</div>
                <div className="col-span-2 break-all text-slate-300 text-xs">
                  {detailLog.request_ip || "-"}
                  <div className="text-slate-500 mt-0.5">{detailLog.user_agent}</div>
                </div>

                {detailLog.error_msg && (
                  <>
                    <div className="text-slate-500">错误信息</div>
                    <div className="col-span-2 break-all text-red-400 text-xs">
                      {detailLog.error_msg}
                    </div>
                  </>
                )}
              </div>

              <div>
                <div className="mb-1 text-slate-500">详情 (detail)</div>
                <pre className="max-h-72 overflow-auto rounded-md border border-slate-700/70 bg-slate-950/70 p-3 text-xs text-emerald-300/90">
                  {detailLog.detail !== null
                    ? JSON.stringify(detailLog.detail, null, 2)
                    : "null"}
                </pre>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
