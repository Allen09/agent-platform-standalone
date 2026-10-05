"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Rocket,
  Power,
  KeyRound,
  Plus,
  RefreshCw,
  Copy,
  Trash2,
  Bot,
  Check,
  ShieldAlert,
} from "lucide-react";

interface WorkflowRow {
  id: string;
  name: string;
}

interface AgentRow {
  id: string;
  name: string;
  description: string;
  workflow_id: string;
  workflow_name: string;
  status: "draft" | "published" | "unpublished";
  config: {
    input_schema?: Array<{ name: string; type?: string; required?: boolean; description?: string; default?: unknown }>;
    timeout_ms?: number;
    [key: string]: unknown;
  };
  published_version: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  key_count: number;
}

interface ApiKeyRow {
  id: string;
  name: string;
  key_prefix: string | null;
  enabled: boolean;
  expires_at: string | null;
  call_count: number;
  last_used_at: string | null;
  created_at: string;
}

interface AgentDetail extends AgentRow {
  keys: ApiKeyRow[];
}

type Role = "admin" | "member" | "viewer";

const STATUS_META: Record<string, { label: string; cls: string }> = {
  draft: { label: "草稿", cls: "border-amber-500/40 bg-amber-500/10 text-amber-400" },
  published: { label: "已发布", cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400" },
  unpublished: { label: "已下线", cls: "border-slate-500/40 bg-slate-500/10 text-slate-400" },
};

function fmtDate(t: string | null): string {
  if (!t) return "-";
  const d = new Date(t);
  if (isNaN(d.getTime())) return t;
  return d.toLocaleString("zh-CN", { hour12: false });
}

function fmtName(s: string | null | undefined): string {
  if (!s) return "-";
  return s.length > 26 ? s.slice(0, 26) + "…" : s;
}

export default function AgentsPage() {
  const [list, setList] = useState<AgentRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [workflows, setWorkflows] = useState<WorkflowRow[]>([]);
  const [role, setRole] = useState<Role>("viewer");
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<AgentRow | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3000);
  };

  const fetchList = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (keyword) params.set("keyword", keyword);
      const resp = await fetch(`/api/v1/agents?${params.toString()}`);
      const json = await resp.json();
      if (json.code === 0) setList(json.data.list as AgentRow[]);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, [statusFilter, keyword]);

  const fetchWorkflows = useCallback(async () => {
    try {
      const resp = await fetch("/api/v1/workflows?page_size=200");
      const json = await resp.json();
      if (json.code === 0) setWorkflows(json.data.list || []);
    } catch {
      /* ignore */
    }
  }, []);

  const fetchMe = useCallback(async () => {
    try {
      const resp = await fetch("/api/v1/auth/me");
      const json = await resp.json();
      if (json.code === 0) setRole(json.data.role as Role);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    fetchList();
    fetchWorkflows();
    fetchMe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchList]);

  const canWrite = role !== "viewer";

  const refresh = () => {
    fetchList();
    fetchWorkflows();
  };

  return (
    <div className="flex flex-col gap-5 p-6">
      {/* 顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Bot className="h-5 w-5 text-blue-500" />
          <h1 className="text-xl font-semibold text-slate-100">Agent 发布</h1>
        </div>
        <div className="flex items-center gap-2">
          {canWrite && (
            <Button
              size="sm"
              onClick={() => {
                setEditTarget(null);
                setCreateOpen(true);
              }}
            >
              <Plus className="mr-1 h-4 w-4" /> 新建 Agent
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={refresh}>
            <RefreshCw className="mr-1 h-4 w-4" /> 刷新
          </Button>
        </div>
      </div>

      {/* 筛选 */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          placeholder="搜索名称 / ID"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          className="w-60 bg-slate-900"
        />
        <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v === "all" ? "" : v)}>
          <SelectTrigger className="w-40 bg-slate-900">
            <SelectValue placeholder="全部状态" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            <SelectItem value="published">已发布</SelectItem>
            <SelectItem value="draft">草稿</SelectItem>
            <SelectItem value="unpublished">已下线</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* 列表 */}
      <Card className="bg-slate-900/60">
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-64">名称</TableHead>
                <TableHead>绑定工作流</TableHead>
                <TableHead>状态</TableHead>
                <TableHead className="text-right">API Key</TableHead>
                <TableHead className="text-right">发布时间</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && list.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="h-24 text-center text-slate-500">
                    加载中…
                  </TableCell>
                </TableRow>
              ) : list.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="h-24 text-center text-slate-500">
                    暂无 Agent
                  </TableCell>
                </TableRow>
              ) : (
                list.map((a) => {
                  const meta = STATUS_META[a.status] || STATUS_META.draft;
                  return (
                    <TableRow key={a.id} className="hover:bg-slate-800/40">
                      <TableCell>
                        <div className="flex flex-col">
                          <span className="font-medium text-slate-100">{a.name}</span>
                          <span className="text-xs text-slate-500">{a.id}</span>
                        </div>
                      </TableCell>
                      <TableCell className="text-slate-300">{a.workflow_name || a.workflow_id}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={meta.cls}>
                          {meta.label}
                        </Badge>
                        {a.status === "published" && a.published_version != null && (
                          <span className="ml-1 text-xs text-slate-500">v{a.published_version}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right text-slate-300">{a.key_count}</TableCell>
                      <TableCell className="text-right text-slate-400">{fmtDate(a.published_at)}</TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button variant="ghost" size="sm" onClick={() => setDetailId(a.id)}>
                            <KeyRound className="mr-1 h-4 w-4" /> 管理
                          </Button>
                          {canWrite && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setEditTarget(a);
                                setCreateOpen(true);
                              }}
                            >
                              编辑
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* 新建/编辑 */}
      {createOpen && (
        <AgentFormDialog
          target={editTarget}
          workflows={workflows}
          onClose={() => setCreateOpen(false)}
          onSaved={(msg) => {
            setCreateOpen(false);
            refresh();
            notify(msg);
          }}
        />
      )}

      {/* 详情 + Key 管理 */}
      {detailId && (
        <AgentDetailDialog
          agentId={detailId}
          canWrite={canWrite}
          onClose={() => setDetailId(null)}
          onChanged={refresh}
          onNotify={notify}
        />
      )}

      {toast && (
        <div className="fixed bottom-6 right-6 z-50 flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-sm text-emerald-400 shadow-lg backdrop-blur">
          <Check className="h-4 w-4" /> {toast}
        </div>
      )}
    </div>
  );
}

// ================= 新建 / 编辑表单 =================
function AgentFormDialog({
  target,
  workflows,
  onClose,
  onSaved,
}: {
  target: AgentRow | null;
  workflows: WorkflowRow[];
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const [name, setName] = useState(target?.name || "");
  const [description, setDescription] = useState(target?.description || "");
  const [workflowId, setWorkflowId] = useState(target?.workflow_id || "");
  const [schemaText, setSchemaText] = useState(
    target?.config?.input_schema ? JSON.stringify(target.config.input_schema, null, 2) : ""
  );
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    setErr(null);
    if (!name.trim()) {
      setErr("请输入名称");
      return;
    }
    if (!workflowId) {
      setErr("请选择绑定工作流");
      return;
    }
    let inputSchema: unknown = undefined;
    if (schemaText.trim()) {
      try {
        const parsed = JSON.parse(schemaText);
        if (parsed && Array.isArray(parsed)) inputSchema = parsed;
        else if (parsed) inputSchema = [parsed];
      } catch {
        setErr("input_schema 不是合法的 JSON 数组");
        return;
      }
    }
    const config: Record<string, unknown> = {
      ...(target?.config || {}),
    };
    if (inputSchema !== undefined) config.input_schema = inputSchema;
    setSubmitting(true);
    try {
      const url = target ? `/api/v1/agents/${target.id}` : "/api/v1/agents";
      const method = target ? "PATCH" : "POST";
      const body: Record<string, unknown> = {
        name: name.trim(),
        description,
        workflow_id: workflowId,
        config,
      };
      const resp = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await resp.json();
      if (json.code !== 0) {
        setErr(json.msg || "保存失败");
        return;
      }
      onSaved(target ? "已保存" : "创建成功");
    } catch {
      setErr("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{target ? "编辑 Agent" : "新建 Agent"}</DialogTitle>
          <DialogDescription>
            绑定一个工作流，并配置对外入参（input_schema）。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 py-2">
          <div className="flex flex-col gap-1.5">
            <Label>名称 *</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：客服问答机器人" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>描述</Label>
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Agent 用途说明"
              rows={2}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>绑定工作流 *</Label>
            <Select value={workflowId} onValueChange={setWorkflowId}>
              <SelectTrigger className="bg-slate-900">
                <SelectValue placeholder="选择工作流" />
              </SelectTrigger>
              <SelectContent>
                {workflows.map((w) => (
                  <SelectItem key={w.id} value={w.id}>
                    {w.name || w.id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>input_schema（JSON 数组，可选）</Label>
            <Textarea
              value={schemaText}
              onChange={(e) => setSchemaText(e.target.value)}
              placeholder='[{"name":"question","type":"string","required":true,"description":"用户问题"}]'
              rows={5}
              className="font-mono text-xs"
            />
          </div>
          {err && (
            <div className="flex items-center gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-400">
              <ShieldAlert className="h-4 w-4" /> {err}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button onClick={submit} disabled={submitting}>
            {submitting ? "保存中…" : target ? "保存" : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ================= 详情 + API Key 管理 =================
function AgentDetailDialog({
  agentId,
  canWrite,
  onClose,
  onChanged,
  onNotify,
}: {
  agentId: string;
  canWrite: boolean;
  onClose: () => void;
  onChanged: () => void;
  onNotify: (msg: string) => void;
}) {
  const [detail, setDetail] = useState<AgentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [cmd, setCmd] = useState<string>(`curl -X POST \\
  -H "Authorization: Bearer sk-agent-xxxx" \\
  -H "Content-Type: application/json" \\
  -d '{"question":"你好"}' \\
  ${typeof window !== "undefined" ? window.location.origin : ""}/api/v1/external/agents/${agentId}/invoke`);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetch(`/api/v1/agents/${agentId}`);
      const json = await resp.json();
      if (json.code === 0) setDetail(json.data as AgentDetail);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const publish = async () => {
    const resp = await fetch(`/api/v1/agents/${agentId}/publish`, { method: "POST" });
    const json = await resp.json();
    if (json.code === 0) {
      onNotify("发布成功");
      onChanged();
      load();
    } else {
      onNotify(json.msg || "发布失败");
    }
  };

  const unpublish = async () => {
    const resp = await fetch(`/api/v1/agents/${agentId}/unpublish`, { method: "POST" });
    const json = await resp.json();
    if (json.code === 0) {
      onNotify("已下线");
      onChanged();
      load();
    } else {
      onNotify(json.msg || "下线失败");
    }
  };

  const createKey = async () => {
    setCreating(true);
    try {
      const resp = await fetch(`/api/v1/agents/${agentId}/keys`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newKeyName || undefined }),
      });
      const json = await resp.json();
      if (json.code === 0) {
        setCreatedKey(json.data.key as string);
        setNewKeyName("");
        onNotify("API Key 已创建，请立即保存明文");
        load();
      } else {
        onNotify(json.msg || "创建失败");
      }
    } catch {
      onNotify("网络错误");
    } finally {
      setCreating(false);
    }
  };

  const toggleKey = async (key: ApiKeyRow) => {
    const resp = await fetch(`/api/v1/agents/${agentId}/keys/${key.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !key.enabled }),
    });
    const json = await resp.json();
    if (json.code === 0) {
      onNotify(key.enabled ? "已禁用" : "已启用");
      onChanged();
      load();
    } else {
      onNotify(json.msg || "操作失败");
    }
  };

  const deleteKey = async (key: ApiKeyRow) => {
    if (!window.confirm(`确认删除该 API Key「${key.name || key.key_prefix}」？该操作不可恢复。`)) return;
    const resp = await fetch(`/api/v1/agents/${agentId}/keys/${key.id}`, { method: "DELETE" });
    const json = await resp.json();
    if (json.code === 0) {
      onNotify("已删除");
      onChanged();
      load();
    } else {
      onNotify(json.msg || "删除失败");
    }
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`${label}已复制`);
    } catch {
      onNotify("复制失败");
    }
  };

  if (!detail) {
    return (
      <Dialog open onOpenChange={onClose}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Agent 详情</DialogTitle>
          </DialogHeader>
          <div className="py-8 text-center text-slate-500">加载中…</div>
        </DialogContent>
      </Dialog>
    );
  }

  const meta = STATUS_META[detail.status] || STATUS_META.draft;

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {detail.name}
            <Badge variant="outline" className={meta.cls}>
              {meta.label}
            </Badge>
          </DialogTitle>
          <DialogDescription>
            绑定工作流：{detail.workflow_name || detail.workflow_id}
            {detail.published_version != null ? ` · 发布版本 v${detail.published_version}` : " · 未发布"}
          </DialogDescription>
        </DialogHeader>

        {/* 操作区 */}
        {canWrite && (
          <div className="flex items-center gap-2">
            {detail.status === "published" ? (
              <Button size="sm" variant="outline" onClick={unpublish}>
                <Power className="mr-1 h-4 w-4" /> 下线
              </Button>
            ) : (
              <Button size="sm" onClick={publish}>
                <Rocket className="mr-1 h-4 w-4" /> 发布
              </Button>
            )}
          </div>
        )}

        {/* 调用示例 */}
        <div className="flex flex-col gap-1.5">
          <Label>调用示例（对外端点）</Label>
          <div className="relative">
            <pre className="overflow-x-auto rounded-md bg-slate-950 p-3 font-mono text-xs leading-relaxed text-emerald-300">
              {cmd}
            </pre>
            <Button
              variant="ghost"
              size="sm"
              className="absolute right-1 top-1"
              onClick={() => copy(cmd, "调用示例")}
            >
              <Copy className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* API Key 管理 */}
        <div className="flex flex-col gap-3">
          <div className="text-sm font-medium text-slate-200">API Key</div>
          {canWrite && (
            <div className="flex items-center gap-2">
              <Input
                placeholder="Key 名称（可选）"
                value={newKeyName}
                onChange={(e) => setNewKeyName(e.target.value)}
                className="w-56 bg-slate-900"
              />
              <Button size="sm" onClick={createKey} disabled={creating}>
                <Plus className="mr-1 h-4 w-4" /> 创建
              </Button>
            </div>
          )}

          {createdKey && (
            <div className="flex items-start justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
              <div className="flex flex-col gap-0.5">
                <span className="text-xs text-amber-400">新密钥（仅此一次显示，请立即保存）</span>
                <code className="break-all font-mono text-sm text-amber-200">{createdKey}</code>
              </div>
              <Button variant="ghost" size="sm" onClick={() => copy(createdKey, "密钥")}>
                <Copy className="h-4 w-4" />
              </Button>
            </div>
          )}

          <div className="overflow-hidden rounded-md border border-slate-800">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>名称 / 前缀</TableHead>
                  <TableHead>调用次数</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.keys.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="h-16 text-center text-slate-500">
                      暂无 API Key
                    </TableCell>
                  </TableRow>
                ) : (
                  detail.keys.map((k) => (
                    <TableRow key={k.id}>
                      <TableCell>
                        <div className="flex flex-col">
                          <span className="text-slate-200">{k.name || "未命名"}</span>
                          <span className="font-mono text-xs text-slate-500">{fmtName(k.key_prefix)}</span>
                          {k.expires_at && (
                            <span className="text-xs text-slate-500">过期：{fmtDate(k.expires_at)}</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-slate-300">{k.call_count}</TableCell>
                      <TableCell>
                        <Badge
                          variant="outline"
                          className={
                            k.enabled
                              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
                              : "border-red-500/40 bg-red-500/10 text-red-400"
                          }
                        >
                          {k.enabled ? "启用" : "禁用"}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        {canWrite && (
                          <div className="flex items-center justify-end gap-1">
                            <Button variant="ghost" size="sm" onClick={() => toggleKey(k)}>
                              {k.enabled ? "禁用" : "启用"}
                            </Button>
                            <Button variant="ghost" size="sm" onClick={() => deleteKey(k)}>
                              <Trash2 className="h-4 w-4 text-red-400" />
                            </Button>
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}