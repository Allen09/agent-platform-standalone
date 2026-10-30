"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Store,
  Search,
  Grid3X3,
  Cpu,
  Sparkles,
  Download,
  Trash2,
  ExternalLink,
  ArrowUpDown,
  PackageOpen,
  Plus,
  ArrowLeft,
  CheckCircle2,
  TriangleAlert,
  Box,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";

interface MarketItem {
  id: string;
  kind: "skill" | "mcp_tool" | "workflow_template";
  source_id: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  icon: string;
  publisher_name: string;
  version: string;
  install_count: number;
  created_at: string;
  installed: boolean;
  used?: boolean;
  node_count?: number;
  node_types?: string[];
}

interface ItemDetail extends MarketItem {
  status: string;
  install_id: string | null;
  installed_resource_id: string | null;
  detail: {
    name?: string;
    description?: string;
    category?: string;
    tags?: string[];
    author?: string;
    version?: string;
    content_preview?: string;
    source_service?: string;
    visibility?: string;
    input_schema?: Array<{ name: string; type: string; required?: boolean; description?: string }>;
    requires_credential?: boolean;
    transport?: string;
    // workflow_template 概览（不返回全量图）
    node_count?: number;
    node_types?: string[];
    input_vars?: Array<{ name: string; type?: string; required?: boolean }>;
    publish_version?: string;
    snapshot_locked?: boolean;
  };
}

interface SourceOption {
  type: "skill" | "mcp_tool" | "workflow_template";
  id: string;
  name: string;
  category: string;
}

const KIND_LABEL: Record<string, string> = { skill: "技能", mcp_tool: "工具", workflow_template: "工作流模板" };
const KIND_ICON: Record<string, typeof Sparkles> = { skill: Sparkles, mcp_tool: Cpu, workflow_template: Box };

function fmtCount(n: number) {
  if (n >= 10000) return (n / 10000).toFixed(1) + "w";
  return String(n);
}

export default function MarketplacePage() {
  const [role, setRole] = useState<string>("member");
  const [kind, setKind] = useState<string>("all");
  const [q, setQ] = useState<string>("");
  const [tag, setTag] = useState<string>("");
  const [sort, setSort] = useState<string>("install_count");
  const [page, setPage] = useState(1);
  const [pageSize] = useState(12);
  const [total, setTotal] = useState(0);
  const [items, setItems] = useState<MarketItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const [publishOpen, setPublishOpen] = useState(false);
  const [srcKind, setSrcKind] = useState<"skill" | "mcp_tool" | "workflow_template">("skill");
  const [srcId, setSrcId] = useState<string>("");
  const [srcCategory, setSrcCategory] = useState<string>("");
  const [sources, setSources] = useState<SourceOption[]>([]);
  const [publishing, setPublishing] = useState(false);

  const [errMsg, setErrMsg] = useState("");

  const loadMe = useCallback(async () => {
    try {
      const r = await fetch("/api/v1/auth/me");
      const j = await r.json();
      if (j.code === 0) setRole(j.data.role);
    } catch {
      /* ignore */
    }
  }, []);

  const loadList = useCallback(async () => {
    setLoading(true);
    setErrMsg("");
    try {
      const query = new URLSearchParams({ page: String(page), page_size: String(pageSize), sort });
      if (kind !== "all") query.set("kind", kind);
      if (q) query.set("q", q);
      if (tag) query.set("tag", tag);
      const r = await fetch("/api/v1/marketplace/items?" + query.toString());
      const j = await r.json();
      if (j.code === 0) {
        setItems(j.data.list || []);
        setTotal(j.data.total || 0);
      } else {
        setErrMsg(j.msg || "加载失败");
      }
    } catch {
      setErrMsg("加载市场列表失败");
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, kind, q, tag, sort]);

  useEffect(() => {
    loadMe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadList]);

  // 支持从 /workflows「发布为模板」入口跳转：?kind=workflow_template&publish=1
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const k = params.get("kind");
    const wantPublish = params.get("publish") === "1";
    if (k && ["skill", "mcp_tool", "workflow_template"].includes(k)) {
      setKind(k);
      if (wantPublish) {
        setSrcKind(k as "skill" | "mcp_tool" | "workflow_template");
        setPublishOpen(true);
        loadSources(k as "skill" | "mcp_tool" | "workflow_template");
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canWrite = role === "admin" || role === "member";

  const openDetail = async (id: string) => {
    setBusy(true);
    try {
      const r = await fetch("/api/v1/marketplace/items/" + id);
      const j = await r.json();
      if (j.code === 0) {
        setDetail(j.data);
        setDetailOpen(true);
      } else {
        setErrMsg(j.msg || "加载详情失败");
      }
    } finally {
      setBusy(false);
    }
  };

  const doInstall = async (id: string, opts?: { fromCard?: boolean }) => {
    setBusy(true);
    setErrMsg("");
    try {
      const r = await fetch(`/api/v1/marketplace/items/${id}/install`, { method: "POST" });
      const j = await r.json();
      if (j.code === 0) {
        // 工作流模板：实例化后直接跳转到画布；其余安装后刷新列表
        if (j.data?.goto) {
          location.href = j.data.goto;
          return;
        }
        setDetail(null);
        setDetailOpen(false);
        await loadList();
      } else {
        setErrMsg(j.msg || "安装失败");
      }
    } finally {
      if (!opts?.fromCard) setBusy(false);
      else setBusy(false);
    }
  };

  const doUninstall = async (id: string) => {
    if (!confirm("确定卸载该市场条目？本地副本将被移除。")) return;
    setBusy(true);
    setErrMsg("");
    try {
      const r = await fetch(`/api/v1/marketplace/items/${id}/uninstall`, { method: "POST" });
      const j = await r.json();
      if (j.code === 0) {
        setDetail(null);
        setDetailOpen(false);
        await loadList();
      } else {
        setErrMsg(j.msg || "卸载失败");
      }
    } finally {
      setBusy(false);
    }
  };

  const doDelist = async (id: string) => {
    if (!confirm("确定撤销发布该条目？新用户将不可见、不可安装。")) return;
    setBusy(true);
    setErrMsg("");
    try {
      const r = await fetch(`/api/v1/marketplace/items/${id}/delist`, { method: "POST" });
      const j = await r.json();
      if (j.code === 0) {
        setDetail(null);
        setDetailOpen(false);
        await loadList();
      } else {
        setErrMsg(j.msg || "撤销失败");
      }
    } finally {
      setBusy(false);
    }
  };

  const openPublish = async () => {
    setPublishOpen(true);
    setSrcKind("skill");
    setSrcId("");
    setSrcCategory("");
    await loadSources("skill");
  };

  const loadSources = async (k: "skill" | "mcp_tool" | "workflow_template") => {
    setSources([]);
    try {
      if (k === "skill") {
        const r = await fetch("/api/v1/skills?status=published&page_size=100");
        const j = await r.json();
        if (j.code === 0) {
          const list = Array.isArray(j.data.list) ? j.data.list : Array.isArray(j.data) ? j.data : [];
          setSources(
            list.map((s: { id: string; name: string; category: string }) => ({
              type: "skill" as const,
              id: s.id,
              name: s.name,
              category: s.category || "",
            })),
          );
        }
      } else if (k === "mcp_tool") {
        const r = await fetch("/api/v1/mcp/tools");
        const j = await r.json();
        if (j.code === 0) {
          const list = Array.isArray(j.data) ? j.data : [];
          setSources(
            list.map((t: { id: string; name: string; source_service: string }) => ({
              type: "mcp_tool" as const,
              id: t.id,
              name: t.name,
              category: t.source_service || "",
            })),
          );
        }
      } else {
        // workflow_template：列出当前用户可发布的工作流
        const r = await fetch("/api/v1/workflows?page_size=100");
        const j = await r.json();
        if (j.code === 0) {
          const list = Array.isArray(j.data.list) ? j.data.list : Array.isArray(j.data) ? j.data : [];
          setSources(
            list.map((w: { id: string; name: string; description?: string }) => ({
              type: "workflow_template" as const,
              id: w.id,
              name: w.name || "未命名工作流",
              category: "",
            })),
          );
        }
      }
    } catch {
      /* ignore */
    }
  };

  const doPublish = async () => {
    if (!srcId) return;
    setPublishing(true);
    setErrMsg("");
    try {
      const r = await fetch("/api/v1/marketplace/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: srcKind, source_id: srcId, category: srcCategory || undefined, tags: [] }),
      });
      const j = await r.json();
      if (j.code === 0) {
        setPublishOpen(false);
        setKind(srcKind);
        await loadList();
      } else {
        setErrMsg(j.msg || "发布失败");
      }
    } finally {
      setPublishing(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const selectedSource = sources.find((s) => s.id === srcId);

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-500/15 text-blue-400">
            <Store className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-100">技能 · 工具 · 模板市场</h1>
            <p className="text-sm text-slate-400">发布、发现并一键安装技能、工具与工作流模板到自己的工作空间</p>
          </div>
        </div>
        {canWrite && (
          <Button onClick={openPublish}>
            <Plus className="mr-2 h-4 w-4" /> 发布到市场
          </Button>
        )}
      </div>

      <Card className="bg-slate-900/60 border-slate-800">
        <CardContent className="p-4 space-y-3">
          <div className="flex flex-wrap gap-3">
            <Input
              className="max-w-xs bg-slate-800/60 border-slate-700"
              placeholder="搜索名称 / 描述…"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setPage(1);
              }}
            />
            <div className="max-w-[220px] flex-1 min-w-[160px]">
              <Select value={tag} onValueChange={(v) => {
                setTag(v === "all" ? "" : v);
                setPage(1);
              }}>
                <SelectTrigger className="bg-slate-800/60 border-slate-700">
                  <SelectValue placeholder="标签" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部标签</SelectItem>
                  {[...new Set(items.flatMap((i) => i.tags || []))].map((t) => (
                    <SelectItem key={t} value={t}>{t}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="max-w-[160px]">
              <Select value={sort} onValueChange={(v) => { setSort(v); setPage(1); }}>
                <SelectTrigger className="bg-slate-800/60 border-slate-700">
                  <SelectValue placeholder="排序" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="install_count">最热</SelectItem>
                  <SelectItem value="created_at">最新</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <Tabs value={kind} onValueChange={(v) => { setKind(v); setPage(1); }}>
            <TabsList className="bg-slate-800/60">
              <TabsTrigger value="all"><Grid3X3 className="mr-1.5 h-4 w-4" />全部</TabsTrigger>
              <TabsTrigger value="skill"><Sparkles className="mr-1.5 h-4 w-4" />技能</TabsTrigger>
              <TabsTrigger value="mcp_tool"><Cpu className="mr-1.5 h-4 w-4" />工具</TabsTrigger>
              <TabsTrigger value="workflow_template"><Box className="mr-1.5 h-4 w-4" />工作流模板</TabsTrigger>
            </TabsList>
          </Tabs>
        </CardContent>
      </Card>

      {errMsg && (
        <div className="flex items-center gap-2 text-sm text-amber-400">
          <TriangleAlert className="h-4 w-4" /> {errMsg}
        </div>
      )}

      {loading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-40 bg-slate-800/60" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-700 py-16 text-center">
          <PackageOpen className="mb-3 h-10 w-10 text-slate-600" />
          <p className="text-slate-400">暂无符合条件的结果</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {items.map((it) => {
            const IconComp = KIND_ICON[it.kind];
            return (
              <Card
                key={it.id}
                className="group relative overflow-hidden bg-slate-900/60 border-slate-800 transition hover:border-slate-600 hover:bg-slate-800/60 cursor-pointer"
                onClick={() => openDetail(it.id)}
              >
                <CardContent className="p-4">
                  <div className="flex items-start justify-between">
                    <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-500/10 text-blue-400">
                      <IconComp className="h-5 w-5" />
                    </div>
                    <Badge className="bg-slate-800 text-slate-300 border-slate-700">
                      {KIND_LABEL[it.kind]}
                    </Badge>
                  </div>
                  <h3 className="mt-3 truncate text-base font-medium text-slate-100">{it.name || "未命名"}</h3>
                  <p className="mt-2 line-clamp-2 min-h-[2.5rem] text-sm text-slate-400">
                    {it.description || "暂无简介"}
                  </p>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {it.category && <Badge variant="outline" className="text-slate-400 border-slate-700">{it.category}</Badge>}
                    {(it.tags || []).slice(0, 2).map((t) => (
                      <Badge key={t} variant="outline" className="text-slate-500 border-slate-800">{t}</Badge>
                    ))}
                  </div>
                  <div className="mt-3 flex items-center justify-between border-t border-slate-800 pt-3">
                    <div className="flex items-center gap-1 text-xs text-slate-500">
                      <Download className="h-3.5 w-3.5" /> {fmtCount(it.install_count)}
                      <span className="ml-2 text-slate-600">
                        {it.kind === "workflow_template" ? `${it.node_count ?? 0} 节点` : `v${it.version || "1.0.0"}`}
                      </span>
                    </div>
                    {it.kind === "workflow_template" ? (
                      <Button
                        size="sm"
                        className="h-7 bg-blue-600 px-2 text-xs hover:bg-blue-500"
                        onClick={(e) => {
                          e.stopPropagation();
                          doInstall(it.id, { fromCard: true });
                        }}
                      >
                        <Download className="mr-1 h-3 w-3" /> 使用模板
                      </Button>
                    ) : it.installed ? (
                      <Badge className="bg-emerald-500/15 text-emerald-400 border-emerald-500/30">
                        <CheckCircle2 className="mr-1 h-3 w-3" />已安装
                      </Badge>
                    ) : (
                      <span className="text-xs text-slate-500">{it.publisher_name || "未知"}</span>
                    )}
                  </div>
                  {it.kind === "workflow_template" && it.used && (
                    <div className="mt-2 text-right text-[11px] text-slate-500">已使用过</div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {totalPages > 1 && (
        <Pagination>
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  if (page > 1) setPage(page - 1);
                }}
              />
            </PaginationItem>
            <span className="px-3 text-sm text-slate-400">{page} / {totalPages}</span>
            <PaginationItem>
              <PaginationNext
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  if (page < totalPages) setPage(page + 1);
                }}
              />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      )}

      {/* 详情弹窗 */}
      <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
        <DialogContent className="max-w-2xl bg-slate-900 text-slate-100 border-slate-700">
          {detail && (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <Box className="h-5 w-5 text-blue-400" />
                  {detail.name || detail.detail.name || "未命名"}
                  <Badge className="ml-1 bg-slate-800 text-slate-300 border-slate-700">{KIND_LABEL[detail.kind]}</Badge>
                </DialogTitle>
                <DialogDescription className="text-slate-400">
                  {detail.detail.description || detail.description || "暂无简介"}
                  <span className="ml-2 text-slate-500">· {detail.publisher_name || "未知"} · v{detail.version || "1.0.0"}</span>
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-4 text-sm">
                <div className="flex items-center gap-4 text-slate-400">
                  <span className="flex items-center gap-1"><Download className="h-4 w-4" /> {detail.install_count} 次安装</span>
                  <span className="text-slate-600">分类：{detail.category || detail.detail.category || "-"}</span>
                </div>

                {(detail.tags || []).length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {(detail.tags || []).map((t) => (
                      <Badge key={t} variant="outline" className="text-slate-400 border-slate-700">{t}</Badge>
                    ))}
                  </div>
                )}

                {detail.kind === "workflow_template" && (
                  <div className="space-y-3">
                    <div>
                      <div className="mb-1.5 font-medium text-slate-300">节点类型</div>
                      <div className="flex flex-wrap gap-1.5">
                        {(detail.detail.node_types || []).map((nt) => (
                          <Badge key={nt} variant="outline" className="text-slate-400 border-slate-700">{nt}</Badge>
                        ))}
                        <span className="ml-1 self-center text-xs text-slate-500">共 {detail.detail.node_count ?? 0} 个节点</span>
                      </div>
                    </div>
                    <div>
                      <div className="mb-1.5 font-medium text-slate-300">入口变量</div>
                      {(detail.detail.input_vars || []).length === 0 ? (
                        <p className="text-slate-500">无输入变量</p>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {(detail.detail.input_vars || []).map((v, i) => (
                            <Badge key={i} variant="outline" className="font-mono text-slate-400 border-slate-700">
                              {v.name}{v.required ? " *" : ""}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                    <p className="flex items-start gap-2 text-xs text-slate-500">
                      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      图结构已锁定为发布时快照，使用后生成独立副本，可自由编辑/运行，不影响源模板。
                    </p>
                  </div>
                )}

                {detail.kind === "skill" && detail.detail.content_preview && (
                  <div>
                    <div className="mb-1 font-medium text-slate-300">内容预览</div>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-950/60 p-3 text-xs text-slate-400">
                      {detail.detail.content_preview}
                    </pre>
                  </div>
                )}

                {detail.kind === "mcp_tool" && (
                  <div>
                    <div className="mb-1 font-medium text-slate-300">输入参数</div>
                    {(detail.detail.input_schema || []).length === 0 ? (
                      <p className="text-slate-500">无参数</p>
                    ) : (
                      (detail.detail.input_schema || []).map((p) => (
                        <div key={p.name} className="flex items-start justify-between rounded-lg bg-slate-950/50 px-3 py-2">
                          <div>
                            <span className="font-mono text-slate-200">{p.name}</span>
                            <span className="ml-2 text-slate-500">{p.description}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <Badge variant="outline" className="text-slate-400 border-slate-700">{p.type}</Badge>
                            {p.required && <Badge className="bg-amber-500/15 text-amber-400 border-amber-500/30">必需</Badge>}
                          </div>
                        </div>
                      ))
                    )}
                    {detail.detail.requires_credential && (
                      <p className="mt-3 flex items-center gap-2 text-amber-400">
                        <TriangleAlert className="h-4 w-4" /> 该工具依赖需凭证的连接，安装后需自行补全连接配置；发布者凭证不会共享
                      </p>
                    )}
                  </div>
                )}
              </div>

              <DialogFooter className="gap-2">
                {detail.kind === "workflow_template" ? (
                  <div className="flex w-full items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Button
                        onClick={() => doInstall(detail.id)}
                        disabled={busy}
                        className="bg-blue-600 hover:bg-blue-500"
                      >
                        <Download className="mr-2 h-4 w-4" /> 使用此模板
                      </Button>
                      {detail.used && (
                        <Badge className="bg-emerald-500/15 text-emerald-400 border-emerald-500/30">
                          <CheckCircle2 className="mr-1 h-3 w-3" />已使用过
                        </Badge>
                      )}
                    </div>
                    {canWrite && !detail.used && detail.status === "listed" && (
                      <a
                        href="#"
                        onClick={(e) => {
                          e.preventDefault();
                          doDelist(detail.id);
                        }}
                        className="text-xs text-slate-500 hover:text-amber-400"
                      >
                        撤销发布
                      </a>
                    )}
                  </div>
                ) : !detail.installed ? (
                  <Button
                    onClick={() => doInstall(detail.id)}
                    disabled={busy}
                    className="bg-blue-600 hover:bg-blue-500"
                  >
                    <Download className="mr-2 h-4 w-4" /> 安装
                  </Button>
                ) : (
                  <div className="flex items-center gap-2">
                    <Badge className="bg-emerald-500/15 text-emerald-400 border-emerald-500/30">
                      <CheckCircle2 className="mr-1 h-3 w-3" />已安装
                    </Badge>
                    <Button variant="outline" onClick={() => (detail.kind === "skill" ? (location.href = "/skills") : (location.href = "/tools"))}>
                      <ExternalLink className="mr-2 h-4 w-4" /> 打开
                    </Button>
                    <Button
                      variant="ghost"
                      className="text-slate-400 hover:text-red-400"
                      onClick={() => doUninstall(detail.id)}
                      disabled={busy}
                    >
                      <Trash2 className="mr-2 h-4 w-4" /> 卸载
                    </Button>
                  </div>
                )}
                {canWrite && !detail.installed && detail.status === "listed" && detail.kind !== "workflow_template" && (
                  <a
                    href="#"
                    onClick={(e) => {
                      e.preventDefault();
                      doDelist(detail.id);
                    }}
                    className="ml-auto text-xs text-slate-500 hover:text-amber-400"
                  >
                    撤销发布
                  </a>
                )}
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* 发布弹窗 */}
      <Dialog open={publishOpen} onOpenChange={setPublishOpen}>
        <DialogContent className="bg-slate-900 text-slate-100 border-slate-700">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ArrowUpDown className="h-5 w-5 text-blue-400" /> 发布到市场
            </DialogTitle>
            <DialogDescription className="text-slate-400">
              选择你有权发布的技能、工具或工作流，发布后其他用户可浏览并一键安装/使用
            </DialogDescription>
          </DialogHeader>

          <Tabs
            value={srcKind}
            onValueChange={(v) => {
              setSrcKind(v as "skill" | "mcp_tool" | "workflow_template");
              setSrcId("");
              setSrcCategory("");
              loadSources(v as "skill" | "mcp_tool" | "workflow_template");
            }}
          >
            <TabsList className="bg-slate-800/60">
              <TabsTrigger value="skill"><Sparkles className="mr-1.5 h-4 w-4" />技能</TabsTrigger>
              <TabsTrigger value="mcp_tool"><Cpu className="mr-1.5 h-4 w-4" />工具</TabsTrigger>
              <TabsTrigger value="workflow_template"><Box className="mr-1.5 h-4 w-4" />工作流模板</TabsTrigger>
            </TabsList>
          </Tabs>

          {srcId && (
            <div className="flex items-center gap-2 rounded-lg bg-slate-950/50 px-3 py-2">
              <ArrowLeft className="h-4 w-4 text-slate-500" />
              <span className="font-mono text-sm text-slate-200">{selectedSource?.name || srcId}</span>
            </div>
          )}

          {srcKind !== "mcp_tool" && (
            <Input
              className="max-w-xs bg-slate-800/60 border-slate-700"
              placeholder="分类（可选）"
              value={srcCategory}
              onChange={(e) => setSrcCategory(e.target.value)}
            />
          )}

          <div className="max-h-60 space-y-1.5 overflow-auto pr-1">
            {sources.length === 0 ? (
              <p className="py-4 text-center text-sm text-slate-500">
                {srcKind === "skill" && "暂无已发布的技能可上架"}
                {srcKind === "mcp_tool" && "暂无工具可上架"}
                {srcKind === "workflow_template" && "暂无工作流可上架，请先在 /workflows 创建一个工作流"}
              </p>
            ) : (
              sources.map((s) => (
                <button
                  key={s.id}
                  onClick={() => setSrcId(s.id)}
                  className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left transition ${
                    srcId === s.id ? "border-blue-500 bg-blue-500/10" : "border-slate-800 hover:border-slate-600"
                  }`}
                >
                  <span className="truncate text-sm text-slate-200">{s.name}</span>
                  <span className="ml-2 shrink-0 text-xs text-slate-500">{s.category || "-"}</span>
                </button>
              ))
            )}
          </div>

          {errMsg && !publishing && (
            <p className="flex items-center gap-1.5 text-sm text-amber-400"><TriangleAlert className="h-4 w-4" />{errMsg}</p>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setPublishOpen(false)}>取消</Button>
            <Button
              onClick={doPublish}
              disabled={!srcId || publishing}
              className="bg-blue-600 hover:bg-blue-500"
            >
              <Plus className="mr-2 h-4 w-4" /> {publishing ? "发布中…" : "确认发布"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}