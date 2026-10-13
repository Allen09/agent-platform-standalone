"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Users,
  Plus,
  Pencil,
  Trash2,
  Bot,
  Crown,
  Play,
  ClipboardList,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";

interface Team {
  id: string;
  name: string;
  description: string | null;
  coordinator_workflow_id: string | null;
  config: Record<string, unknown> | null;
  member_count: number;
  is_default: boolean;
  created_at: string;
}

interface Member {
  id: string;
  agent_id: string;
  agent_name: string;
  agent_status: string;
  role: "coordinator" | "member";
  added_at: string;
}

interface AgentOption {
  id: string;
  name: string;
  status: string;
  workflow_id?: string | null;
}

interface WorkflowOption {
  id: string;
  name: string;
  status?: string;
}

interface BlackboardOp {
  id: string;
  op: string;
  key: string;
  value: unknown;
  by_node: string | null;
  by_agent: string | null;
  created_at: string;
}

interface RunDetail {
  id: string;
  workflow_id: string;
  status: string;
  trigger_input: unknown;
  final_output: unknown;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
  team_id: string | null;
  root_run_id: string | null;
  run_kind: string;
  node_runs?: Array<{
    node_id: string;
    node_name?: string;
    node_type?: string;
    status: string;
    output?: unknown;
    error?: string | null;
    agent_id?: string | null;
    agent_name?: string | null;
    agent_instance_id?: string | null;
    caller_node_run_id?: string | null;
    started_at: string;
  }>;
  children?: RunDetail[];
  blackboard_ops?: BlackboardOp[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function apiJson(url: string, options?: RequestInit): Promise<{ code: number; msg: string; data?: any }> {
  const res = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options?.headers || {}) },
  });
  return res.json();
}

export default function TeamsPage() {
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Team | null>(null);
  const [form, setForm] = useState({ name: "", description: "" });
  const [submitting, setSubmitting] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Team | null>(null);

  const [detailTeam, setDetailTeam] = useState<Team | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowOption[]>([]);
  const [addAgentId, setAddAgentId] = useState("");
  const [addRole, setAddRole] = useState<"coordinator" | "member">("member");

  const [runInput, setRunInput] = useState('{\n  "query": "hello"\n}');
  const [runOpen, setRunOpen] = useState(false);
  const [runDetail, setRunDetail] = useState<RunDetail | null>(null);
  const [runLoading, setRunLoading] = useState(false);

  const loadTeams = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/v1/teams");
      const data = await res.json();
      if (data.code === 0) {
        setTeams(data.data || []);
      } else {
        toast.error(data.msg || "加载失败");
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadTeams();
    fetch("/api/v1/agents?page_size=200")
      .then((r) => r.json())
      .then((d) => setAgents(d?.data?.list || []))
      .catch(() => undefined);
    fetch("/api/v1/workflows?page_size=200")
      .then((r) => r.json())
      .then((d) => setWorkflows(d?.data?.list || d?.data || []))
      .catch(() => undefined);
  }, [loadTeams]);

  const openCreate = () => {
    setEditing(null);
    setForm({ name: "", description: "" });
    setFormOpen(true);
  };

  const openEdit = (t: Team) => {
    setEditing(t);
    setForm({ name: t.name, description: t.description || "" });
    setFormOpen(true);
  };

  const handleSubmit = async () => {
    if (!form.name.trim()) {
      toast.error("团队名称不能为空");
      return;
    }
    setSubmitting(true);
    try {
      const url = editing ? `/api/v1/teams/${editing.id}` : "/api/v1/teams";
      const res = await apiJson(url, {
        method: editing ? "PUT" : "POST",
        body: JSON.stringify(form),
      });
      if (res.code === 0) {
        toast.success(editing ? "已更新" : "团队已创建");
        setFormOpen(false);
        loadTeams();
      } else {
        toast.error(res.msg);
      }
    } catch {
      toast.error("网络错误");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      const res = await apiJson(`/api/v1/teams/${deleteTarget.id}`, { method: "DELETE" });
      if (res.code === 0) {
        toast.success("团队已删除（成员 Agent 保留）");
        setDeleteTarget(null);
        loadTeams();
      } else {
        toast.error(res.msg);
      }
    } catch {
      toast.error("网络错误");
    }
  };

  const openDetail = async (t: Team) => {
    setDetailTeam(t);
    setMembers([]);
    try {
      const res = await fetch(`/api/v1/teams/${t.id}/members`);
      const d = await res.json();
      if (d.code === 0) setMembers(d.data || []);
      else toast.error(d.msg);
    } catch {
      toast.error("网络错误");
    }
  };

  const addMember = async () => {
    if (!detailTeam || !addAgentId) return;
    const res = await apiJson(`/api/v1/teams/${detailTeam.id}/members`, {
      method: "POST",
      body: JSON.stringify({ agent_id: addAgentId, role: addRole }),
    });
    if (res.code === 0) {
      toast.success("成员已添加");
      setAddAgentId("");
      openDetail(detailTeam);
      loadTeams();
    } else {
      toast.error(res.msg);
    }
  };

  const removeMember = async (agentId: string) => {
    if (!detailTeam) return;
    const res = await apiJson(`/api/v1/teams/${detailTeam.id}/members/${agentId}`, {
      method: "DELETE",
    });
    if (res.code === 0) {
      toast.success("成员已移除");
      openDetail(detailTeam);
      loadTeams();
    } else {
      toast.error(res.msg);
    }
  };

  const setCoordinatorWorkflow = async (workflowId: string) => {
    if (!detailTeam) return;
    const res = await apiJson(`/api/v1/teams/${detailTeam.id}`, {
      method: "PUT",
      body: JSON.stringify({ coordinator_workflow_id: workflowId || null }),
    });
    if (res.code === 0) {
      toast.success("协调工作流已设置");
      const updated = { ...detailTeam, coordinator_workflow_id: workflowId || null };
      setDetailTeam(updated);
      loadTeams();
    } else {
      toast.error(res.msg);
    }
  };

  const startRun = async () => {
    if (!detailTeam) return;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = runInput.trim() ? JSON.parse(runInput) : {};
    } catch {
      toast.error("输入不是合法 JSON");
      return;
    }
    setRunLoading(true);
    try {
      const res = await apiJson(`/api/v1/teams/${detailTeam.id}/runs`, {
        method: "POST",
        body: JSON.stringify({ input: parsed }),
      });
      if (res.code !== 0 || !res.data?.run_id) {
        toast.error(res.msg || "发起失败");
        return;
      }
      const runId: string = res.data.run_id;
      toast.success("团队协作运行已发起");
      setRunOpen(true);
      await pollRun(runId);
    } catch {
      toast.error("网络错误");
    } finally {
      setRunLoading(false);
    }
  };

  const pollRun = async (runId: string) => {
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const res = await fetch(`/api/v1/workflows/runs/${runId}`);
        const d = await res.json();
        if (d.code === 0) {
          setRunDetail(d.data as RunDetail);
          if (["success", "failed", "cancelled"].includes((d.data as RunDetail).status)) return;
        }
      } catch {
        // ignore
      }
    }
  };

  const memberAgentIds = new Set(members.map((m) => m.agent_id));

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Users className="h-6 w-6 text-blue-400" />
            多智能体团队
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            编排多个 Agent，通过协调工作流（agent_call）与共享黑板完成团队协作。
          </p>
        </div>
        <Button onClick={openCreate}>
          <Plus className="h-4 w-4 mr-1" />
          新建团队
        </Button>
      </div>

      {loading ? (
        <div className="text-slate-500 text-sm">加载中…</div>
      ) : teams.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="py-12 text-center text-slate-500">
            暂无团队，点击右上角创建第一个多智能体团队。
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {teams.map((t) => (
            <Card
              key={t.id}
              className="bg-slate-900 border-slate-800 hover:border-slate-700 transition cursor-pointer"
              onClick={() => openDetail(t)}
            >
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between">
                  <CardTitle className="text-base flex items-center gap-2">
                    {t.name}
                    {t.is_default && <Badge variant="secondary">默认</Badge>}
                  </CardTitle>
                  <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                    <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openEdit(t)}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    {!t.is_default && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-red-400 hover:text-red-300"
                        onClick={() => setDeleteTarget(t)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
                <CardDescription className="line-clamp-2 min-h-[20px]">
                  {t.description || "无描述"}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2 text-xs">
                <div className="flex items-center gap-2 text-slate-400">
                  <Bot className="h-3.5 w-3.5" />
                  {t.member_count} 个成员 Agent
                </div>
                <div className="flex items-center gap-2 text-slate-400 font-mono">
                  <Crown className="h-3.5 w-3.5 text-amber-400" />
                  {t.coordinator_workflow_id || "未设置协调工作流"}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* 新建/编辑 */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="bg-slate-900 border-slate-800">
          <DialogHeader>
            <DialogTitle>{editing ? "编辑团队" : "新建团队"}</DialogTitle>
            <DialogDescription>团队是多个 Agent 的协作分组，需 member 以上权限。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label>名称</Label>
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="mt-1 bg-slate-800 border-slate-700"
                placeholder="例如：内容生产团队"
              />
            </div>
            <div>
              <Label>描述</Label>
              <Textarea
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                className="mt-1 bg-slate-800 border-slate-700"
                rows={3}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>
              取消
            </Button>
            <Button onClick={handleSubmit} disabled={submitting}>
              {submitting ? "提交中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认 */}
      <Dialog open={!!deleteTarget} onOpenChange={(v) => !v && setDeleteTarget(null)}>
        <DialogContent className="bg-slate-900 border-slate-800">
          <DialogHeader>
            <DialogTitle>删除团队</DialogTitle>
            <DialogDescription>
              删除团队「{deleteTarget?.name}」将级联移除其成员关系，但不会删除任何 Agent。确认继续？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button variant="destructive" onClick={handleDelete}>
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 团队详情：成员/协调工作流/发起运行 */}
      <Dialog open={!!detailTeam} onOpenChange={(v) => !v && setDetailTeam(null)}>
        <DialogContent className="bg-slate-900 border-slate-800 max-w-3xl">
          {detailTeam && (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  {detailTeam.name}
                  <Badge variant="outline" className="font-mono">
                    {detailTeam.id}
                  </Badge>
                </DialogTitle>
                <DialogDescription>{detailTeam.description || "无描述"}</DialogDescription>
              </DialogHeader>

              <div className="space-y-4">
                <div className="grid grid-cols-[1fr_auto] gap-2 items-end">
                  <div>
                    <Label className="text-xs">协调工作流（coordinator，可选，最多一个）</Label>
                    <Select
                      value={detailTeam.coordinator_workflow_id || "none"}
                      onValueChange={(v) => setCoordinatorWorkflow(v === "none" ? "" : v)}
                    >
                      <SelectTrigger className="mt-1 bg-slate-800 border-slate-700 font-mono text-xs">
                        <SelectValue placeholder="未设置" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">未设置</SelectItem>
                        {workflows.map((w) => (
                          <SelectItem key={w.id} value={w.id}>
                            {w.name} ({w.id})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <Button
                    onClick={() => {
                      setRunDetail(null);
                      setRunOpen(false);
                      setRunOpen(true);
                    }}
                    disabled={!detailTeam.coordinator_workflow_id}
                  >
                    <Play className="h-4 w-4 mr-1" />
                    发起协作运行
                  </Button>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <Label className="text-xs">成员（{members.length}，至少 1 个，coordinator 至多 1 个）</Label>
                  </div>
                  <div className="flex gap-2 mb-2">
                    <Select value={addAgentId} onValueChange={setAddAgentId}>
                      <SelectTrigger className="flex-1 bg-slate-800 border-slate-700">
                        <SelectValue placeholder="选择 Agent" />
                      </SelectTrigger>
                      <SelectContent>
                        {agents
                          .filter((a) => !memberAgentIds.has(a.id))
                          .map((a) => (
                            <SelectItem key={a.id} value={a.id}>
                              {a.name} ({a.id})
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                    <Select value={addRole} onValueChange={(v) => setAddRole(v as "coordinator" | "member")}>
                      <SelectTrigger className="w-32 bg-slate-800 border-slate-700">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="member">member</SelectItem>
                        <SelectItem value="coordinator">coordinator</SelectItem>
                      </SelectContent>
                    </Select>
                    <Button onClick={addMember} disabled={!addAgentId}>
                      <Plus className="h-4 w-4" />
                    </Button>
                  </div>
                  <ScrollArea className="h-48 rounded border border-slate-800">
                    <div className="divide-y divide-slate-800">
                      {members.length === 0 && (
                        <div className="p-4 text-xs text-slate-500">暂无成员</div>
                      )}
                      {members.map((m) => (
                        <div key={m.id} className="flex items-center justify-between px-3 py-2 text-sm">
                          <div className="flex items-center gap-2">
                            <Bot className="h-4 w-4 text-slate-400" />
                            <span>{m.agent_name}</span>
                            <span className="font-mono text-xs text-slate-500">{m.agent_id}</span>
                            {m.role === "coordinator" && (
                              <Badge className="bg-amber-500/20 text-amber-300 border-amber-500/30">
                                <Crown className="h-3 w-3 mr-1" />
                                coordinator
                              </Badge>
                            )}
                            <Badge variant="outline" className="text-[10px]">
                              {m.agent_status}
                            </Badge>
                          </div>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-red-400"
                            onClick={() => removeMember(m.agent_id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* 发起运行 & 运行详情 */}
      <Dialog open={runOpen} onOpenChange={setRunOpen}>
        <DialogContent className="bg-slate-900 border-slate-800 max-w-3xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RefreshCw className={`h-4 w-4 ${runLoading ? "animate-spin" : ""}`} />
              团队协作运行
            </DialogTitle>
            <DialogDescription>
              同步执行协调工作流；其内部 agent_call 节点会调用各成员 Agent，并可在下方查看黑板轨迹与子运行。
            </DialogDescription>
          </DialogHeader>

          {!runDetail && (
            <div className="space-y-2">
              <Label className="text-xs">运行输入（JSON）</Label>
              <Textarea
                value={runInput}
                onChange={(e) => setRunInput(e.target.value)}
                rows={6}
                className="font-mono text-xs bg-slate-800 border-slate-700"
              />
              <DialogFooter>
                <Button onClick={startRun} disabled={runLoading}>
                  {runLoading ? "执行中…" : "开始运行"}
                </Button>
              </DialogFooter>
            </div>
          )}

          {runDetail && <RunView run={runDetail} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function statusBadge(status: string) {
  const map: Record<string, string> = {
    success: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
    failed: "bg-red-500/15 text-red-300 border-red-500/30",
    running: "bg-blue-500/15 text-blue-300 border-blue-500/30",
  };
  return map[status] || "bg-slate-500/15 text-slate-300 border-slate-500/30";
}

function RunView({ run }: { run: RunDetail }) {
  const ops = run.blackboard_ops || [];
  const children = run.children || [];
  return (
    <ScrollArea className="max-h-[70vh]">
      <div className="space-y-4 pr-3">
        <div className="flex items-center gap-2">
          <Badge className={statusBadge(run.status)}>{run.status}</Badge>
          <span className="font-mono text-xs text-slate-500">{run.id}</span>
          <span className="text-[10px] text-slate-500">{run.run_kind}</span>
        </div>

        {run.error_message && (
          <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2">
            {run.error_message}
          </div>
        )}

        <div>
          <div className="text-xs font-medium text-slate-300 mb-1">最终输出</div>
          <pre className="text-[11px] font-mono bg-slate-800/60 border border-slate-800 rounded p-2 overflow-auto max-h-40 whitespace-pre-wrap">
            {JSON.stringify(run.final_output, null, 2)}
          </pre>
        </div>

        <div>
          <div className="text-xs font-medium text-slate-300 mb-1">
            节点执行（含 agent_call / 成员 Agent 标记）
          </div>
          <div className="space-y-1">
            {(run.node_runs || []).map((n) => (
              <div
                key={`${n.node_id}-${n.started_at}`}
                className="flex items-center gap-2 text-xs bg-slate-800/40 rounded px-2 py-1"
              >
                <Badge className={statusBadge(n.status)}>{n.status}</Badge>
                <span className="font-mono">{n.node_id}</span>
                <span className="text-slate-400">{n.node_type}</span>
                {n.agent_name && (
                  <Badge variant="outline" className="text-[10px] border-sky-500/40 text-sky-300">
                    <Bot className="h-3 w-3 mr-1" />
                    {n.agent_name}
                  </Badge>
                )}
                {n.error && <span className="text-red-300 truncate">{n.error}</span>}
              </div>
            ))}
          </div>
        </div>

        {children.length > 0 && (
          <div>
            <div className="text-xs font-medium text-slate-300 mb-1">成员 Agent 子运行（{children.length}）</div>
            <div className="space-y-2">
              {children.map((c) => (
                <div key={c.id} className="rounded border border-slate-800 p-2">
                  <RunView run={c} />
                </div>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="text-xs font-medium text-slate-300 mb-1 flex items-center gap-1">
            <ClipboardList className="h-3.5 w-3.5 text-yellow-400" />
            黑板轨迹（{ops.length}）
          </div>
          {ops.length === 0 ? (
            <div className="text-[11px] text-slate-500">本次运行无黑板操作</div>
          ) : (
            <div className="space-y-1">
              {ops.map((op) => (
                <div key={op.id} className="text-[11px] font-mono bg-slate-800/40 rounded px-2 py-1 flex gap-2">
                  <Badge className="bg-yellow-500/15 text-yellow-300 border-yellow-500/30 text-[10px]">
                    {op.op}
                  </Badge>
                  <span className="text-slate-300">{op.key}</span>
                  <span className="text-slate-500 truncate">
                    {typeof op.value === "string" ? op.value : JSON.stringify(op.value)}
                  </span>
                  {op.by_agent && <span className="ml-auto text-sky-400">@{op.by_agent}</span>}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </ScrollArea>
  );
}
