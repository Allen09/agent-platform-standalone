"use client";

import { useCallback, useEffect, useState } from "react";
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
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";

interface FileRow {
  id: string;
  owner_type: string;
  owner_id: string | null;
  filename: string;
  mime: string;
  size_bytes: number;
  storage_kind: string;
  status: string;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
}

interface QuotaInfo {
  limits: { ownerBytes: number; ownerCount: number; totalBytes: number };
  usage: { ownerBytes: number; ownerCount: number; totalBytes: number; totalCount: number };
}

interface ListMeta {
  ttl_days: number;
  max_upload_mb: number;
}

interface StorageStats {
  groups: Array<{ status: string; count: number; bytes: number }>;
  byKind: Array<{ kind: string; count: number; bytes: number }>;
  defaultKind: string;
  readyCount: number;
  readyBytes: number;
  expiredCount: number;
  expiredBytes: number;
  orphanCount: number;
  orphanBytes: number;
}

const PAGE_SIZE = 20;

const STATUS_LABELS: Record<string, string> = {
  ready: "可用",
  expired: "已过期",
  deleted: "已删除",
};

const STATUS_CLASSES: Record<string, string> = {
  ready: "border-emerald-500/30 bg-emerald-500/10 text-emerald-400",
  expired: "border-amber-500/30 bg-amber-500/10 text-amber-400",
  deleted: "border-slate-600 bg-slate-600/10 text-slate-400",
};

const OWNER_LABELS: Record<string, string> = {
  user: "用户",
  agent: "Agent",
  workflow_run: "工作流",
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : Number(value.toFixed(1))} ${units[unit]}`;
}

function formatTime(ts: string | null): string {
  if (!ts) return "-";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}`;
}

/** 距离过期的剩余天数（负数表示已过期） */
function daysLeft(expiresAt: string | null): number | null {
  if (!expiresAt) return null;
  const diff = Date.parse(expiresAt) - Date.now();
  if (Number.isNaN(diff)) return null;
  return Math.ceil(diff / (24 * 60 * 60 * 1000));
}

function mimeLabel(mime: string): string {
  if (mime.startsWith("image/")) return "图片";
  if (mime === "application/pdf") return "PDF";
  if (mime.startsWith("text/")) return "文本";
  if (mime.includes("wordprocessingml")) return "Word";
  if (mime.includes("spreadsheetml")) return "Excel";
  if (mime === "application/json") return "JSON";
  return mime;
}

function usagePercent(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
}

export default function FilesPage() {
  const [role, setRole] = useState<string | null>(null);
  const [files, setFiles] = useState<FileRow[]>([]);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [meta, setMeta] = useState<ListMeta | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);

  const [keyword, setKeyword] = useState("");
  const [status, setStatus] = useState("ready");
  const [scope, setScope] = useState<"mine" | "all">("mine");
  const [ownerType, setOwnerType] = useState("");

  const [deleteTarget, setDeleteTarget] = useState<FileRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [stats, setStats] = useState<StorageStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [purging, setPurging] = useState<"dry" | "run" | null>(null);

  const isAdmin = role === "admin";

  useEffect(() => {
    fetch("/api/v1/auth/me")
      .then((r) => r.json())
      .then((data) => {
        if (data.code === 0) {
          setRole(data.data.role);
          if (data.data.role === "admin") setScope("all");
        }
      })
      .catch(() => setRole("member"));
  }, []);

  const buildQuery = useCallback(
    (extraPage?: number): string => {
      const p = new URLSearchParams();
      p.set("page", String(extraPage ?? page));
      p.set("page_size", String(PAGE_SIZE));
      p.set("status", status);
      p.set("scope", scope);
      if (keyword.trim()) p.set("keyword", keyword.trim());
      if (ownerType) p.set("owner_type", ownerType);
      return p.toString();
    },
    [page, status, scope, keyword, ownerType],
  );

  const fetchFiles = useCallback(async () => {
    if (!role) return;
    setLoading(true);
    try {
      const resp = await fetch(`/api/v1/files?${buildQuery()}`);
      const json = await resp.json();
      if (json.code === 0) {
        setFiles(json.data.list as FileRow[]);
        setTotal(json.data.total);
        setQuota(json.data.quota as QuotaInfo);
        setMeta(json.data.meta as ListMeta);
      } else {
        toast.error(json.msg || "读取文件列表失败");
      }
    } catch {
      toast.error("读取文件列表失败");
    } finally {
      setLoading(false);
    }
  }, [role, buildQuery]);

  useEffect(() => {
    fetchFiles();
  }, [fetchFiles]);

  const fetchStats = useCallback(async (scanOrphans: boolean) => {
    setStatsLoading(true);
    try {
      const resp = await fetch(
        `/api/v1/files/purge${scanOrphans ? "?scan_orphans=1" : ""}`,
      );
      const json = await resp.json();
      if (json.code === 0) setStats(json.data as StorageStats);
      else toast.error(json.msg || "读取存储概览失败");
    } catch {
      toast.error("读取存储概览失败");
    } finally {
      setStatsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isAdmin) fetchStats(false);
  }, [isAdmin, fetchStats]);

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const resp = await fetch(`/api/v1/files/${deleteTarget.id}`, { method: "DELETE" });
      const json = await resp.json();
      if (json.code === 0) {
        toast.success(`已删除 ${deleteTarget.filename}`);
        setDeleteTarget(null);
        fetchFiles();
      } else {
        toast.error(json.msg || "删除失败");
      }
    } catch {
      toast.error("删除失败");
    } finally {
      setDeleting(false);
    }
  };

  const runPurge = async (dryRun: boolean) => {
    setPurging(dryRun ? "dry" : "run");
    try {
      const resp = await fetch("/api/v1/files/purge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dry_run: dryRun, include_orphans: true }),
      });
      const json = await resp.json();
      if (json.code === 0) {
        toast.success(json.msg || "清理完成");
        fetchStats(false);
        fetchFiles();
      } else {
        toast.error(json.msg || "执行清理失败");
      }
    } catch {
      toast.error("执行清理失败");
    } finally {
      setPurging(null);
      setConfirmPurge(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-5">
      {/* 页头 */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-slate-100">
            <FolderOpen className="h-6 w-6 text-sky-400" />
            文件管理
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            管理上传的图片 / 文档 / 文本文件，到期文件由后台任务自动清理
          </p>
        </div>
        <Button
          variant="outline"
          className="gap-2 border-slate-700 bg-slate-800/60 text-slate-200 hover:bg-slate-700/60"
          onClick={fetchFiles}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          刷新
        </Button>
      </div>

      {/* 配额用量 */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-4">
          <div className="flex items-center gap-1.5 text-sm text-slate-400">
            <HardDrive className="h-4 w-4" />
            我的已用空间
          </div>
          <div className="mt-2 text-2xl font-semibold text-slate-100">
            {quota ? formatBytes(quota.usage.ownerBytes) : "-"}
            <span className="ml-1 text-sm font-normal text-slate-500">
              / {quota && quota.limits.ownerBytes > 0 ? formatBytes(quota.limits.ownerBytes) : "不限"}
            </span>
          </div>
          <Progress
            value={usagePercent(quota?.usage.ownerBytes ?? 0, quota?.limits.ownerBytes ?? 0)}
            className="mt-3 h-1.5 bg-slate-800"
          />
        </div>

        <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-4">
          <div className="flex items-center gap-1.5 text-sm text-slate-400">
            <FolderOpen className="h-4 w-4" />
            我的文件数
          </div>
          <div className="mt-2 text-2xl font-semibold text-slate-100">
            {quota ? quota.usage.ownerCount : "-"}
            <span className="ml-1 text-sm font-normal text-slate-500">
              / {quota && quota.limits.ownerCount > 0 ? quota.limits.ownerCount : "不限"}
            </span>
          </div>
          <Progress
            value={usagePercent(quota?.usage.ownerCount ?? 0, quota?.limits.ownerCount ?? 0)}
            className="mt-3 h-1.5 bg-slate-800"
          />
        </div>

        <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-4">
          <div className="flex items-center gap-1.5 text-sm text-slate-400">
            <Database className="h-4 w-4" />
            平台已用总量
          </div>
          <div className="mt-2 text-2xl font-semibold text-slate-100">
            {quota ? formatBytes(quota.usage.totalBytes) : "-"}
            <span className="ml-1 text-sm font-normal text-slate-500">
              / {quota && quota.limits.totalBytes > 0 ? formatBytes(quota.limits.totalBytes) : "不限"}
            </span>
          </div>
          <div className="mt-3 text-xs text-slate-500">
            共 {quota ? quota.usage.totalCount : "-"} 个可用文件 · 保留 {meta ? meta.ttl_days : "-"} 天 ·
            单文件上限 {meta ? meta.max_upload_mb : "-"}MB
          </div>
        </div>
      </div>

      {/* 管理员：存储概览与清理 */}
      {isAdmin && (
        <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-4">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-medium text-slate-300">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              存储概览
              {stats && (
                <Badge
                  variant="outline"
                  className="border-sky-500/30 bg-sky-500/10 font-mono text-[11px] text-sky-400"
                >
                  新上传写入 {stats.defaultKind}
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="gap-1.5 border-slate-700 bg-slate-800/60 text-slate-200 hover:bg-slate-700/60"
                onClick={() => fetchStats(true)}
                disabled={statsLoading}
              >
                {statsLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                扫描孤儿
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="border-slate-700 bg-slate-800/60 text-slate-200 hover:bg-slate-700/60"
                onClick={() => runPurge(true)}
                disabled={!!purging}
              >
                {purging === "dry" ? "预演中..." : "预演清理"}
              </Button>
              <Button
                size="sm"
                className="gap-1.5 bg-amber-600 text-white hover:bg-amber-500"
                onClick={() => setConfirmPurge(true)}
                disabled={!!purging}
              >
                {purging === "run" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                立即清理
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <div className="rounded-md border border-slate-700/60 bg-slate-950/40 p-3">
              <div className="text-xs text-slate-500">可用文件</div>
              <div className="mt-1 text-lg font-semibold text-slate-100">
                {stats ? stats.readyCount : "-"}
              </div>
              <div className="text-xs text-slate-500">{stats ? formatBytes(stats.readyBytes) : "-"}</div>
            </div>
            <div className="rounded-md border border-slate-700/60 bg-slate-950/40 p-3">
              <div className="text-xs text-slate-500">已过期记录</div>
              <div className="mt-1 text-lg font-semibold text-amber-400">
                {stats ? stats.expiredCount : "-"}
              </div>
              <div className="text-xs text-slate-500">{stats ? formatBytes(stats.expiredBytes) : "-"}</div>
            </div>
            <div className="rounded-md border border-slate-700/60 bg-slate-950/40 p-3">
              <div className="text-xs text-slate-500">磁盘孤儿文件</div>
              <div className="mt-1 text-lg font-semibold text-red-400">
                {stats ? stats.orphanCount : "-"}
              </div>
              <div className="text-xs text-slate-500">{stats ? formatBytes(stats.orphanBytes) : "-"}</div>
            </div>
            <div className="rounded-md border border-slate-700/60 bg-slate-950/40 p-3">
              <div className="text-xs text-slate-500">存储类型分布</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {stats && stats.byKind.length > 0 ? (
                  stats.byKind.map((k) => (
                    <Badge
                      key={k.kind}
                      variant="outline"
                      className="border-slate-600 bg-slate-800/60 font-mono text-[11px] text-slate-300"
                    >
                      {k.kind} · {k.count}
                    </Badge>
                  ))
                ) : (
                  <span className="text-sm text-slate-500">无</span>
                )}
              </div>
              <div className="text-xs text-slate-500">孤儿扫描仅统计本地磁盘</div>
            </div>
          </div>
        </div>
      )}

      {/* 筛选栏 */}
      <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:flex-wrap lg:items-center">
          <div className="relative min-w-[200px] flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
            <Input
              placeholder="搜索文件名"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setPage(1);
              }}
              className="border-slate-700 bg-slate-800/80 pl-9 text-slate-200 placeholder:text-slate-500 focus-visible:ring-sky-500"
            />
          </div>

          <Select
            value={status}
            onValueChange={(v) => {
              setStatus(v);
              setPage(1);
            }}
          >
            <SelectTrigger className="w-[130px] border-slate-700 bg-slate-800/80 text-slate-200">
              <SelectValue placeholder="状态" />
            </SelectTrigger>
            <SelectContent className="border-slate-700 bg-slate-800 text-slate-200">
              <SelectItem value="ready">可用</SelectItem>
              <SelectItem value="expired">已过期</SelectItem>
              <SelectItem value="deleted">已删除</SelectItem>
              <SelectItem value="all">全部状态</SelectItem>
            </SelectContent>
          </Select>

          {isAdmin && (
            <>
              <Select
                value={scope}
                onValueChange={(v) => {
                  setScope(v as "mine" | "all");
                  setPage(1);
                }}
              >
                <SelectTrigger className="w-[120px] border-slate-700 bg-slate-800/80 text-slate-200">
                  <SelectValue placeholder="范围" />
                </SelectTrigger>
                <SelectContent className="border-slate-700 bg-slate-800 text-slate-200">
                  <SelectItem value="all">全部文件</SelectItem>
                  <SelectItem value="mine">我的文件</SelectItem>
                </SelectContent>
              </Select>

              <Select
                value={ownerType || "all"}
                onValueChange={(v) => {
                  setOwnerType(v === "all" ? "" : v);
                  setPage(1);
                }}
              >
                <SelectTrigger className="w-[130px] border-slate-700 bg-slate-800/80 text-slate-200">
                  <SelectValue placeholder="来源" />
                </SelectTrigger>
                <SelectContent className="border-slate-700 bg-slate-800 text-slate-200">
                  <SelectItem value="all">全部来源</SelectItem>
                  <SelectItem value="user">用户</SelectItem>
                  <SelectItem value="agent">Agent</SelectItem>
                </SelectContent>
              </Select>
            </>
          )}

          <div className="flex gap-2">
            <Button
              variant="outline"
              className="gap-2 border-slate-700 bg-slate-800/60 text-slate-200 hover:bg-slate-700/60"
              onClick={() => setPage(1)}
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
                setStatus("ready");
                setOwnerType("");
                setPage(1);
              }}
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* 文件表格 */}
      <div className="overflow-hidden rounded-lg border border-slate-700/70 bg-slate-900/60">
        <Table>
          <TableHeader>
            <TableRow className="border-slate-700/70 hover:bg-transparent">
              <TableHead className="h-11 text-xs font-medium text-slate-400">文件名</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">大小</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">类型</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">状态</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">存储</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">来源</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">上传时间</TableHead>
              <TableHead className="text-xs font-medium text-slate-400">过期</TableHead>
              <TableHead className="text-right text-xs font-medium text-slate-400">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={9} className="h-32 text-center text-slate-500">
                  <Loader2 className="mx-auto h-5 w-5 animate-spin" />
                </TableCell>
              </TableRow>
            ) : files.length === 0 ? (
              <TableRow>
                <TableCell colSpan={9} className="h-32 text-center text-slate-500">
                  暂无文件，上传的文件会出现在这里
                </TableCell>
              </TableRow>
            ) : (
              files.map((file) => {
                const left = daysLeft(file.expires_at);
                return (
                  <TableRow key={file.id} className="border-slate-800/60 hover:bg-slate-800/40">
                    <TableCell className="max-w-[260px]">
                      <div className="truncate text-sm text-slate-200" title={file.filename}>
                        {file.filename}
                      </div>
                      <div className="truncate font-mono text-[11px] text-slate-500">{file.id}</div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-slate-400">
                      {formatBytes(file.size_bytes)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-slate-400">
                      {mimeLabel(file.mime)}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant="outline"
                        className={`text-[11px] ${STATUS_CLASSES[file.status] ?? "border-slate-600 text-slate-400"}`}
                      >
                        {STATUS_LABELS[file.status] ?? file.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-mono text-[11px] text-slate-400">
                      {file.storage_kind}
                    </TableCell>
                    <TableCell className="text-xs text-slate-400">
                      {OWNER_LABELS[file.owner_type] ?? file.owner_type}
                      {isAdmin && file.owner_id && (
                        <div className="truncate font-mono text-[10px] text-slate-500">
                          {file.owner_id}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-slate-400">
                      {formatTime(file.created_at)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs">
                      {left === null ? (
                        <span className="text-slate-500">-</span>
                      ) : left < 0 ? (
                        <span className="text-red-400">已过期</span>
                      ) : left <= 2 ? (
                        <span className="text-amber-400">{left} 天后</span>
                      ) : (
                        <span className="text-slate-400">{left} 天后</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-slate-400 hover:text-sky-400"
                          title="下载"
                          onClick={() => window.open(`/api/v1/files/${file.id}?download=1`, "_blank")}
                        >
                          <Download className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-slate-400 hover:text-red-400"
                          title="删除"
                          disabled={file.status !== "ready"}
                          onClick={() => setDeleteTarget(file)}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>

        {/* 分页 */}
        <div className="flex items-center justify-between border-t border-slate-700/70 px-4 py-3">
          <div className="text-xs text-slate-500">
            共 {total} 个，第 {page} / {totalPages} 页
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

      {/* 删除确认 */}
      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent className="border-slate-700 bg-slate-900 text-slate-200">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-slate-100">
              <TriangleAlert className="h-5 w-5 text-red-400" />
              删除文件
            </AlertDialogTitle>
            <AlertDialogDescription className="text-slate-400">
              删除后 <span className="font-mono text-slate-300">{deleteTarget?.filename}</span>{" "}
              将从存储中移除，引用该文件的工作流运行会失败。此操作不可撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700">
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 text-white hover:bg-red-500"
              onClick={(e) => {
                e.preventDefault();
                handleDelete();
              }}
              disabled={deleting}
            >
              {deleting ? "删除中..." : "确认删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 立即清理确认 */}
      <AlertDialog open={confirmPurge} onOpenChange={setConfirmPurge}>
        <AlertDialogContent className="border-slate-700 bg-slate-900 text-slate-200">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-slate-100">
              <TriangleAlert className="h-5 w-5 text-amber-400" />
              立即执行文件清理
            </AlertDialogTitle>
            <AlertDialogDescription className="text-slate-400">
              将删除所有已过期文件及其存储对象，并回收磁盘孤儿文件。建议先「预演清理」确认数量。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700">
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-amber-600 text-white hover:bg-amber-500"
              onClick={(e) => {
                e.preventDefault();
                runPurge(false);
              }}
              disabled={!!purging}
            >
              {purging === "run" ? "清理中..." : "确认清理"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
