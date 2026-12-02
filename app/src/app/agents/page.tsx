"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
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
  Sparkles,
  ChevronRight,
  ChevronDown,
  Eye,
  Pencil,
  Terminal,
  Monitor,
  Ban,
  ImagePlus,
  Settings2,
} from "lucide-react";

const AGENT_NAME_MAX = 20;
const AGENT_PROMPT_MAX = 10000;
const ICON_MAX_BYTES = 100 * 1024;

interface WorkflowRow {
  id: string;
  name: string;
}

interface AgentConfigView {
  icon?: string;
  prompt?: string;
  callable?: boolean;
  mcp_servers?: string[];
  builtin_tools?: string[];
  input_schema?: Array<{ name: string; type?: string; required?: boolean; description?: string; default?: unknown }>;
  timeout_ms?: number;
  [key: string]: unknown;
}

interface AgentRow {
  id: string;
  name: string;
  description: string;
  workflow_id: string | null;
  workflow_name: string;
  status: "draft" | "published" | "unpublished";
  config: AgentConfigView;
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

interface McpConnection {
  id: string;
  name: string;
  transport: "stdio" | "sse" | "streamable_http";
  url?: string;
  command?: string;
  status: "connected" | "disconnected" | "error";
}

type Role = "admin" | "member" | "viewer";

const STATUS_META: Record<string, { label: string; cls: string }> = {
  draft: { label: "草稿", cls: "border-amber-500/40 bg-amber-500/10 text-amber-400" },
  published: { label: "已发布", cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-400" },
  unpublished: { label: "已下线", cls: "border-slate-500/40 bg-slate-500/10 text-slate-400" },
};

const BUILTIN_TOOLS: Array<{
  key: string;
  name: string;
  description: string;
  icon: typeof Eye;
  avatarCls: string;
}> = [
  { key: "read", name: "阅读", description: "对文件进行检索和查看", icon: Eye, avatarCls: "bg-sky-500/20 text-sky-300" },
  { key: "edit", name: "编辑", description: "对文件进行增删和编辑", icon: Pencil, avatarCls: "bg-emerald-500/20 text-emerald-300" },
  { key: "terminal", name: "终端", description: "在终端运行命令并获取状态和结果", icon: Terminal, avatarCls: "bg-violet-500/20 text-violet-300" },
  { key: "preview", name: "预览", description: "在生成前端结果后提供预览入口", icon: Monitor, avatarCls: "bg-amber-500/20 text-amber-300" },
];

const MCP_AVATAR_CLS = [
  "bg-sky-500/25 text-sky-300",
  "bg-emerald-500/25 text-emerald-300",
  "bg-amber-500/25 text-amber-300",
  "bg-rose-500/25 text-rose-300",
  "bg-violet-500/25 text-violet-300",
  "bg-cyan-500/25 text-cyan-300",
];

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

/** 图标：图片 data URL / emoji / 默认机器人 */
function AgentIcon({ icon, size = 40 }: { icon?: string; size?: number }) {
  const style = { width: size, height: size };
  if (icon && icon.startsWith("data:image")) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={icon} alt="智能体图标" className="rounded-lg border border-slate-700 object-cover" style={style} />
    );
  }
  if (icon) {
    return (
      <div className="flex items-center justify-center rounded-lg border border-slate-700 bg-slate-800" style={style}>
        <span style={{ fontSize: size * 0.5, lineHeight: 1 }}>{icon}</span>
      </div>
    );
  }
  return (
    <div
      className="flex items-center justify-center rounded-lg border border-slate-700 bg-gradient-to-br from-sky-500/20 to-indigo-500/20"
      style={style}
    >
      <Bot className="text-sky-400" style={{ width: size * 0.5, height: size * 0.5 }} />
    </div>
  );
}

function buildPromptTemplate(name: string): string {
  return `# 角色
你是「${name}」，一个专业、可靠的智能助手。

# 语气
简洁、友好、直接，必要时给出结构化结论。

# 工作流程
1. 理解用户目标，必要时先澄清关键信息；
2. 拆解任务，按步骤执行并说明当前进度；
3. 输出结果，并给出后续可选操作。

# 工具偏好
- 需要查阅资料时优先使用「阅读」；
- 需要产出或修改文件时使用「编辑」；
- 需要执行命令或验证时使用「终端」。

# 规则
- 不确定的信息不要编造，明确说明不确定点；
- 涉及删除、提交等高风险操作前必须先确认；
- 遵守平台与团队的权限边界。`;
}

export default function AgentsPage() {
  const [list, setList] = useState<AgentRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState("");
  const [keyword, setKeyword] = useState("");
  const [workflows, setWorkflows] = useState<WorkflowRow[]>([]);
  const [role, setRole] = useState<Role>("viewer");
  const [editing, setEditing] = useState<{ target: AgentRow | null } | null>(null);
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

  if (editing) {
    return (
      <AgentEditor
        target={editing.target}
        workflows={workflows}
        onClose={() => setEditing(null)}
        onSaved={(msg) => {
          setEditing(null);
          refresh();
          notify(msg);
        }}
      />
    );
  }

  return (
    <div className="flex flex-col gap-5 p-6">
      {/* 顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Bot className="h-5 w-5 text-blue-500" />
          <h1 className="text-xl font-semibold text-slate-100">智能体</h1>
        </div>
        <div className="flex items-center gap-2">
          {canWrite && (
            <Button size="sm" onClick={() => setEditing({ target: null })}>
              <Plus className="mr-1 h-4 w-4" /> 创建智能体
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
                <TableHead className="w-72">名称</TableHead>
                <TableHead>绑定工作流</TableHead>
                <TableHead>状态</TableHead>
                <TableHead className="text-right">API Key</TableHead>
                <TableHead className="text-right">更新时间</TableHead>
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
                    暂无智能体
                  </TableCell>
                </TableRow>
              ) : (
                list.map((a) => {
                  const meta = STATUS_META[a.status] || STATUS_META.draft;
                  return (
                    <TableRow key={a.id} className="hover:bg-slate-800/40">
                      <TableCell>
                        <div className="flex items-center gap-3">
                          <AgentIcon icon={a.config?.icon} size={34} />
                          <div className="flex flex-col">
                            <span className="font-medium text-slate-100">{a.name}</span>
                            <span className="text-xs text-slate-500">{a.id}</span>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="text-slate-300">
                        {a.workflow_name || a.workflow_id || <span className="text-slate-500">—</span>}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge variant="outline" className={meta.cls}>
                            {meta.label}
                          </Badge>
                          {a.status === "published" && a.published_version != null && (
                            <span className="text-xs text-slate-500">v{a.published_version}</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-slate-300">{a.key_count}</TableCell>
                      <TableCell className="text-right text-slate-400">{fmtDate(a.updated_at)}</TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button variant="ghost" size="sm" onClick={() => setDetailId(a.id)}>
                            <KeyRound className="mr-1 h-4 w-4" /> 管理
                          </Button>
                          {canWrite && (
                            <Button variant="ghost" size="sm" onClick={() => setEditing({ target: a })}>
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

// ================= 创建 / 编辑智能体 =================
function AgentEditor({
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
  const cfg = target?.config || {};
  const [icon, setIcon] = useState(cfg.icon || "");
  const [name, setName] = useState(target?.name || "");
  const [prompt, setPrompt] = useState(cfg.prompt || "");
  const [callable, setCallable] = useState(Boolean(cfg.callable));
  const [mcpSelected, setMcpSelected] = useState<string[]>(cfg.mcp_servers || []);
  const [builtinSelected, setBuiltinSelected] = useState<string[]>(
    cfg.builtin_tools ?? BUILTIN_TOOLS.map((t) => t.key),
  );
  const [connections, setConnections] = useState<McpConnection[]>([]);
  const [expandedMcp, setExpandedMcp] = useState<string | null>(null);
  const [workflowId, setWorkflowId] = useState(target?.workflow_id || "");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [schemaText, setSchemaText] = useState(
    cfg.input_schema ? JSON.stringify(cfg.input_schema, null, 2) : "",
  );
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [mcpDialogOpen, setMcpDialogOpen] = useState(false);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [mcpFormErr, setMcpFormErr] = useState<string | null>(null);
  const [mcpForm, setMcpForm] = useState<{
    name: string;
    transport: McpConnection["transport"];
    url: string;
    command: string;
  }>({ name: "", transport: "sse", url: "", command: "" });
  const fileRef = useRef<HTMLInputElement>(null);

  const loadConnections = useCallback(async () => {
    try {
      const resp = await fetch("/api/v1/mcp/connections");
      const json = await resp.json();
      if (json.code === 0) setConnections((json.data || []) as McpConnection[]);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    loadConnections();
  }, [loadConnections]);

  const createMcpConnection = async () => {
    setMcpFormErr(null);
    const name = mcpForm.name.trim();
    if (!name) {
      setMcpFormErr("请输入连接名称");
      return;
    }
    const isStdio = mcpForm.transport === "stdio";
    if (isStdio && !mcpForm.command.trim()) {
      setMcpFormErr("stdio 连接需要填写启动命令");
      return;
    }
    if (!isStdio && !mcpForm.url.trim()) {
      setMcpFormErr("请填写 MCP Server 地址");
      return;
    }
    setMcpSaving(true);
    try {
      const resp = await fetch("/api/v1/mcp/connections", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          transport: mcpForm.transport,
          url: isStdio ? "" : mcpForm.url.trim(),
          command: isStdio ? mcpForm.command.trim() : "",
          auth_type: "none",
        }),
      });
      const json = await resp.json();
      if (json.code !== 0) {
        setMcpFormErr(json.msg || "创建失败");
        return;
      }
      const conn = json.data as McpConnection;
      setConnections((prev) => [...prev, conn]);
      setMcpSelected((prev) => (prev.includes(conn.id) ? prev : [...prev, conn.id]));
      setMcpDialogOpen(false);
      setMcpForm({ name: "", transport: "sse", url: "", command: "" });
    } catch {
      setMcpFormErr("网络错误");
    } finally {
      setMcpSaving(false);
    }
  };

  const pickIcon = (file: File | undefined) => {
    setErr(null);
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setErr("请选择图片文件");
      return;
    }
    if (file.size > ICON_MAX_BYTES) {
      setErr("图标不能超过 100KB");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setIcon(String(reader.result || ""));
    reader.onerror = () => setErr("读取图片失败");
    reader.readAsDataURL(file);
  };

  const generatePrompt = () => {
    if (!name.trim()) {
      setErr("请先填写名称，再生成提示词");
      return;
    }
    if (prompt.trim() && !window.confirm("将用模板覆盖当前提示词，是否继续？")) return;
    setPrompt(buildPromptTemplate(name.trim()));
  };

  const toggleMcp = (id: string) => {
    setMcpSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const toggleBuiltin = (key: string) => {
    setBuiltinSelected((prev) =>
      prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key],
    );
  };

  const allBuiltinChecked = BUILTIN_TOOLS.every((t) => builtinSelected.includes(t.key));
  const toggleAllBuiltin = () => {
    setBuiltinSelected(allBuiltinChecked ? [] : BUILTIN_TOOLS.map((t) => t.key));
  };

  const submit = async () => {
    setErr(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setErr("请输入名称");
      return;
    }
    if (trimmedName.length > AGENT_NAME_MAX) {
      setErr(`名称不能超过 ${AGENT_NAME_MAX} 个字符`);
      return;
    }
    if (prompt.length > AGENT_PROMPT_MAX) {
      setErr(`提示词不能超过 ${AGENT_PROMPT_MAX} 个字符`);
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
      icon,
      prompt,
      callable,
      mcp_servers: mcpSelected,
      builtin_tools: builtinSelected,
    };
    if (inputSchema !== undefined) config.input_schema = inputSchema;
    else delete config.input_schema;

    setSubmitting(true);
    try {
      const url = target ? `/api/v1/agents/${target.id}` : "/api/v1/agents";
      const method = target ? "PATCH" : "POST";
      const body: Record<string, unknown> = {
        name: trimmedName,
        workflow_id: workflowId || null,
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
    <div className="flex flex-col gap-5 p-6">
      {/* 顶部：面包屑 + 智能生成 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Bot className="h-5 w-5 text-blue-500" />
          <button
            type="button"
            onClick={onClose}
            className="text-xl font-semibold text-slate-400 hover:text-slate-200"
          >
            智能体
          </button>
          <ChevronRight className="h-4 w-4 text-slate-600" />
          <h1 className="text-xl font-semibold text-slate-100">
            {target ? "编辑智能体" : "创建智能体"}
          </h1>
        </div>
        <Button variant="outline" size="sm" onClick={generatePrompt}>
          <Sparkles className="mr-1 h-4 w-4 text-emerald-400" /> 智能生成
        </Button>
      </div>

      <div className="flex max-w-4xl flex-col gap-6">
        {/* 图标 + 名称 */}
        <div className="flex items-start gap-4">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="group relative mt-6 h-20 w-20 flex-shrink-0 overflow-hidden rounded-xl focus:outline-none"
            title="点击更换图标"
          >
            <AgentIcon icon={icon} size={80} />
            <span className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/55 text-[10px] text-white opacity-0 transition-opacity group-hover:opacity-100">
              <ImagePlus className="h-5 w-5" />
              更换图标
            </span>
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              pickIcon(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <div className="flex flex-1 flex-col gap-1.5">
            <Label>
              名称<span className="text-red-400">*</span>
            </Label>
            <div className="relative">
              <Input
                value={name}
                maxLength={AGENT_NAME_MAX}
                onChange={(e) => setName(e.target.value)}
                placeholder="请输入智能体名称"
                className="bg-slate-900 pr-16"
              />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-500">
                {name.length}/{AGENT_NAME_MAX}
              </span>
            </div>
          </div>
        </div>

        {/* 提示词 */}
        <div className="flex flex-col gap-1.5">
          <Label>提示词</Label>
          <div className="relative">
            <Textarea
              value={prompt}
              maxLength={AGENT_PROMPT_MAX}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="请输入智能体的角色、语气、工作流程、工具偏好及规则规范等。（选填）"
              rows={10}
              className="min-h-[220px] resize-y bg-slate-900 pb-8"
            />
            <span className="pointer-events-none absolute bottom-2 right-3 text-xs text-slate-500">
              {prompt.length}/{AGENT_PROMPT_MAX}
            </span>
          </div>
        </div>

        {/* 可被调用 */}
        <div className="flex flex-col gap-1.5">
          <Label>可被其他智能体调用</Label>
          <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/50 px-4 py-3">
            <div className="flex flex-col gap-0.5">
              <span className="text-sm text-slate-200">可被其他智能体调用</span>
              <span className="text-xs text-slate-500">
                开启后，内置智能体和自定义智能体可在工作流中通过 agent_call 调用它
              </span>
            </div>
            <Switch checked={callable} onCheckedChange={setCallable} />
          </div>
        </div>

        {/* 工具 */}
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-1.5">
            <Label>工具</Label>
          </div>

          {/* MCP Servers */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm text-slate-300">
              <input
                type="checkbox"
                className="h-4 w-4 accent-sky-500"
                checked={connections.length > 0 && mcpSelected.length === connections.length}
                onChange={(e) =>
                  setMcpSelected(e.target.checked ? connections.map((c) => c.id) : [])
                }
                disabled={connections.length === 0}
              />
              工具 - MCP
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setMcpFormErr(null);
                setMcpDialogOpen(true);
              }}
            >
              <Plus className="mr-1 h-4 w-4" /> 添加 MCP Servers
            </Button>
          </div>

          <div className="overflow-hidden rounded-lg border border-slate-800">
            {connections.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
                <span className="text-sm text-slate-500">暂无 MCP Server 连接</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setMcpFormErr(null);
                    setMcpDialogOpen(true);
                  }}
                >
                  <Plus className="mr-1 h-4 w-4" /> 添加 MCP Server
                </Button>
              </div>
            ) : (
              connections.map((conn, i) => {
                const disabled = conn.status === "error";
                const checked = mcpSelected.includes(conn.id);
                return (
                  <div key={conn.id} className="border-b border-slate-800 last:border-b-0">
                    <div className="flex items-center gap-3 px-4 py-3">
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-sky-500"
                        checked={checked}
                        disabled={disabled}
                        onChange={() => toggleMcp(conn.id)}
                      />
                      <span
                        className={`flex h-5 w-5 items-center justify-center rounded text-[11px] font-semibold uppercase ${
                          MCP_AVATAR_CLS[i % MCP_AVATAR_CLS.length]
                        }`}
                      >
                        {conn.name.slice(0, 1)}
                      </span>
                      <span className={`flex-1 text-sm ${disabled ? "text-slate-500" : "text-slate-200"}`}>
                        {conn.name}
                      </span>
                      {disabled && (
                        <span className="flex items-center gap-1 text-xs text-slate-500">
                          <Ban className="h-3.5 w-3.5" /> 已禁用
                        </span>
                      )}
                      <button
                        type="button"
                        className="text-slate-500 hover:text-slate-300"
                        onClick={() =>
                          setExpandedMcp(expandedMcp === conn.id ? null : conn.id)
                        }
                      >
                        <ChevronDown
                          className={`h-4 w-4 transition-transform ${
                            expandedMcp === conn.id ? "rotate-180" : ""
                          }`}
                        />
                      </button>
                    </div>
                    {expandedMcp === conn.id && (
                      <div className="space-y-1 bg-slate-950/40 px-11 py-2 text-xs text-slate-400">
                        <div>传输方式：{conn.transport}</div>
                        {(conn.url || conn.command) && (
                          <div className="break-all">
                            {conn.url ? `地址：${conn.url}` : `命令：${conn.command}`}
                          </div>
                        )}
                        <div>
                          状态：
                          {conn.status === "connected"
                            ? "已连接"
                            : conn.status === "error"
                              ? "异常（已禁用）"
                              : "未连接"}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {/* 内置工具 */}
          <div className="overflow-hidden rounded-lg border border-slate-800">
            <div className="flex items-center gap-3 border-b border-slate-800 px-4 py-3">
              <input
                type="checkbox"
                className="h-4 w-4 accent-sky-500"
                checked={allBuiltinChecked}
                onChange={toggleAllBuiltin}
              />
              <span className="text-sm text-slate-300">工具 - 内置</span>
            </div>
            {BUILTIN_TOOLS.map((tool) => {
              const Icon = tool.icon;
              const checked = builtinSelected.includes(tool.key);
              return (
                <label
                  key={tool.key}
                  className="flex cursor-pointer items-center gap-3 border-b border-slate-800 px-4 py-3 last:border-b-0 hover:bg-slate-800/30"
                >
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-sky-500"
                    checked={checked}
                    onChange={() => toggleBuiltin(tool.key)}
                  />
                  <span className={`flex h-6 w-6 items-center justify-center rounded ${tool.avatarCls}`}>
                    <Icon className="h-3.5 w-3.5" />
                  </span>
                  <span className="text-sm text-slate-200">{tool.name}</span>
                  <span className="ml-auto text-xs text-slate-500">{tool.description}</span>
                </label>
              );
            })}
          </div>
        </div>

        {/* 添加 MCP Server */}
        <Dialog
          open={mcpDialogOpen}
          onOpenChange={(v) => {
            setMcpDialogOpen(v);
            if (!v) setMcpFormErr(null);
          }}
        >
          <DialogContent className="border-slate-800 bg-slate-900">
            <DialogHeader>
              <DialogTitle>添加 MCP Server</DialogTitle>
              <DialogDescription>
                创建连接后会自动勾选到当前智能体，无需跳转工具页。
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>
                  连接名称<span className="text-red-400">*</span>
                </Label>
                <Input
                  value={mcpForm.name}
                  onChange={(e) => setMcpForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="如：filesystem"
                  className="bg-slate-950"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>传输方式</Label>
                <Select
                  value={mcpForm.transport}
                  onValueChange={(v) =>
                    setMcpForm((p) => ({ ...p, transport: v as McpConnection["transport"] }))
                  }
                >
                  <SelectTrigger className="bg-slate-950">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sse">SSE</SelectItem>
                    <SelectItem value="streamable_http">Streamable HTTP</SelectItem>
                    <SelectItem value="stdio">stdio（本地命令）</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {mcpForm.transport === "stdio" ? (
                <div className="flex flex-col gap-1.5">
                  <Label>
                    启动命令<span className="text-red-400">*</span>
                  </Label>
                  <Input
                    value={mcpForm.command}
                    onChange={(e) => setMcpForm((p) => ({ ...p, command: e.target.value }))}
                    placeholder="npx -y @modelcontextprotocol/server-filesystem /data"
                    className="bg-slate-950 font-mono text-xs"
                  />
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  <Label>
                    Server 地址<span className="text-red-400">*</span>
                  </Label>
                  <Input
                    value={mcpForm.url}
                    onChange={(e) => setMcpForm((p) => ({ ...p, url: e.target.value }))}
                    placeholder="https://example.com/mcp"
                    className="bg-slate-950 font-mono text-xs"
                  />
                </div>
              )}
              {mcpFormErr && (
                <div className="text-xs text-red-400">{mcpFormErr}</div>
              )}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setMcpDialogOpen(false)}>
                取消
              </Button>
              <Button onClick={createMcpConnection} disabled={mcpSaving}>
                {mcpSaving ? "创建中…" : "创建并添加"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 高级设置：对外 API */}
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="flex w-fit items-center gap-1.5 text-sm text-slate-400 hover:text-slate-200"
          >
            <Settings2 className="h-4 w-4" />
            高级设置（对外 API，可选）
            <ChevronDown className={`h-4 w-4 transition-transform ${advancedOpen ? "rotate-180" : ""}`} />
          </button>
          {advancedOpen && (
            <div className="flex flex-col gap-4 rounded-lg border border-slate-800 bg-slate-900/40 p-4">
              <div className="flex flex-col gap-1.5">
                <Label>绑定工作流</Label>
                <Select
                  value={workflowId || "__none__"}
                  onValueChange={(v) => setWorkflowId(v === "__none__" ? "" : v)}
                >
                  <SelectTrigger className="bg-slate-900">
                    <SelectValue placeholder="不绑定工作流" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">不绑定（仅对话使用）</SelectItem>
                    {workflows.map((w) => (
                      <SelectItem key={w.id} value={w.id}>
                        {w.name || w.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="text-xs text-slate-500">
                  绑定工作流后可发布为对外 API；不绑定则该智能体仅在对话界面中使用。
                </span>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label>input_schema（JSON 数组，可选）</Label>
                <Textarea
                  value={schemaText}
                  onChange={(e) => setSchemaText(e.target.value)}
                  placeholder='[{"name":"question","type":"string","required":true,"description":"用户问题"}]'
                  rows={4}
                  className="font-mono text-xs"
                />
              </div>
            </div>
          )}
        </div>

        {err && (
          <div className="flex items-center gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-400">
            <ShieldAlert className="h-4 w-4" /> {err}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-slate-800 pt-4">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button onClick={submit} disabled={submitting}>
            {submitting ? "保存中…" : target ? "保存" : "创建"}
          </Button>
        </div>
      </div>
    </div>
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

  if (loading && !detail) {
    return (
      <Dialog open onOpenChange={onClose}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>智能体详情</DialogTitle>
          </DialogHeader>
          <div className="py-8 text-center text-slate-500">加载中…</div>
        </DialogContent>
      </Dialog>
    );
  }

  if (!detail) {
    return (
      <Dialog open onOpenChange={onClose}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>智能体详情</DialogTitle>
          </DialogHeader>
          <div className="py-8 text-center text-slate-500">加载失败</div>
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
            <AgentIcon icon={detail.config?.icon} size={28} />
            {detail.name}
            <Badge variant="outline" className={meta.cls}>
              {meta.label}
            </Badge>
          </DialogTitle>
          <DialogDescription>
            {detail.workflow_id
              ? `绑定工作流：${detail.workflow_name || detail.workflow_id}`
              : "未绑定工作流（仅对话使用）"}
            {detail.published_version != null ? ` · 发布版本 v${detail.published_version}` : " · 未发布为对外 API"}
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
              <Button size="sm" onClick={publish} disabled={!detail.workflow_id}>
                <Rocket className="mr-1 h-4 w-4" /> 发布
              </Button>
            )}
            {!detail.workflow_id && (
              <span className="text-xs text-slate-500">未绑定工作流，无法发布为对外 API</span>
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
