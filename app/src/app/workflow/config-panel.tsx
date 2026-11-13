'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import {
  Settings,
  FileText,
  MessageSquarePlus,
  Plus,
  Trash2,
  Copy,
  Ban,
  Edit3,
  AlertTriangle,
  RotateCcw,
  Shield,
  Upload,
  Loader2,
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Slider } from '@/components/ui/slider';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { useWorkflowStore } from './workflow-store';
import { AgentCallConfig, BlackboardConfig } from './node-config-extras';
import type { InputVar, SwitchCase, ErrorStrategy, ModelAlias, MCPTool, Skill } from '@/lib/types';
import { apiGet } from '@/lib/api';

function safeStringify(v: unknown): string {
  if (v === undefined || v === null) return '';
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return '';
  }
}

function safeParseJSON(text: string, fallback: Record<string, unknown>): Record<string, unknown> {
  const t = text.trim();
  if (!t) return {};
  try {
    const parsed = JSON.parse(t);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : fallback;
  } catch {
    return fallback;
  }
}

/** 文件上传节点展示用：字节数转可读文本 */
function formatBytes(bytes?: number): string {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0B';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  const mb = n / 1024 / 1024;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)}MB`;
}

/** 文件上传节点的上传限制/清理机制提示（默认值与后端 env 默认一致，取到接口后覆盖） */
interface UploadMeta {
  ttlDays: number;
  maxUploadMb: number;
  ownerCount: number;
  ownerBytes: number;
  totalBytes: number;
}

function fmtLimitBytes(bytes: number): string {
  return bytes > 0 ? `${Math.round(bytes / 1024 / 1024)}MB` : '不限';
}

/** 允许上传的扩展名（与后端 files.ts 白名单一致） */
const UPLOAD_ACCEPT = '.png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.md,.markdown,.csv,.json,.docx,.xlsx';

export function ConfigPanel() {
  const {
    selectedNodeId,
    nodes,
    edges,
    updateNodeData,
    deleteNode,
    duplicateNode,
    toggleNodeDisabled,
    renameNode,
  } = useWorkflowStore();
  const node = nodes.find((n) => n.id === selectedNodeId);
  const [tab, setTab] = useState('params');

  // 加载平台上所有启用的模型别名，供 LLM 节点 Select 使用
  const [modelAliases, setModelAliases] = useState<ModelAlias[]>([]);
  useEffect(() => {
    apiGet<ModelAlias[]>('/model-aliases').then((res) => {
      if (res.code === 0) {
        setModelAliases((res.data || []).filter((a) => a.enabled));
      }
    }).catch(() => {});
  }, []);

  // 加载所有启用的 MCP 工具，供 Tool 节点 Select 使用
  const [mcpTools, setMcpTools] = useState<MCPTool[]>([]);
  useEffect(() => {
    apiGet<MCPTool[]>('/mcp/tools').then((res) => {
      if (res.code === 0) {
        const list = (res.data as MCPTool[]) || [];
        setMcpTools(list.filter((t) => t.status === 'enabled'));
      }
    }).catch(() => {});
  }, []);

  // 加载所有已发布技能，供 Skill 节点 Select 使用
  const [skills, setSkills] = useState<Skill[]>([]);
  useEffect(() => {
    apiGet<{ list: Skill[] }>('/skills').then((res) => {
      if (res.code === 0) {
        const list = (res.data?.list ?? []) as Skill[];
        setSkills(list.filter((s) => s.status === 'published'));
      }
    }).catch(() => {});
  }, []);

  // 机理模型节点：可选已发布模型
  interface MechanismOption {
    id: string;
    code: string;
    name: string;
    process_code?: string;
    published_version?: number | null;
    kind?: string;
  }
  const [mechanismModels, setMechanismModels] = useState<MechanismOption[]>([]);
  useEffect(() => {
    apiGet<{ list: MechanismOption[] }>('/mechanism-models?status=published&page_size=100')
      .then((res) => {
        if (res.code === 0) setMechanismModels(res.data?.list ?? []);
      })
      .catch(() => {});
  }, []);

  // 机理 / hybrid 节点：可选数据源（仅启用中）
  interface DataSourceOption {
    id: string;
    name: string;
    provider: string;
    enabled?: boolean;
  }
  const [dataSources, setDataSources] = useState<DataSourceOption[]>([]);
  useEffect(() => {
    apiGet<DataSourceOption[]>('/mechanism-data-sources')
      .then((res) => {
        if (res.code === 0) setDataSources((res.data ?? []).filter((d) => d.enabled !== false));
      })
      .catch(() => {});
  }, []);

  // 机理模型节点：pinned 策略下的已发布版本
  interface MechanismVersionOption {
    id: string;
    version: number;
    status: string;
  }
  const selectedMechanismId = String(node?.data.mechanism_model_id ?? '');
  const [mechanismVersions, setMechanismVersions] = useState<MechanismVersionOption[]>([]);
  useEffect(() => {
    if (!selectedMechanismId) {
      setMechanismVersions([]);
      return;
    }
    apiGet<MechanismVersionOption[]>(`/mechanism-models/${selectedMechanismId}/versions`)
      .then((res) => {
        if (res.code === 0) {
          setMechanismVersions((res.data ?? []).filter((v) => v.status === 'published'));
        }
      })
      .catch(() => setMechanismVersions([]));
  }, [selectedMechanismId]);

  // 文件上传节点：上传限制/清理机制提示数据（取 /files 的 meta 与配额，取不到时用后端默认值）
  const [uploadMeta, setUploadMeta] = useState<UploadMeta>({
    ttlDays: 7,
    maxUploadMb: 20,
    ownerCount: 500,
    ownerBytes: 1024 * 1024 * 1024,
    totalBytes: 10240 * 1024 * 1024,
  });
  useEffect(() => {
    apiGet<{
      meta?: { ttl_days?: number; max_upload_mb?: number };
      quota?: { limits?: { ownerBytes?: number; ownerCount?: number; totalBytes?: number } };
    }>('/files', { page_size: 1 })
      .then((res) => {
        if (res.code !== 0 || !res.data) return;
        const meta = res.data.meta;
        const limits = res.data.quota?.limits;
        setUploadMeta((prev) => ({
          ttlDays: Number(meta?.ttl_days) > 0 ? Number(meta?.ttl_days) : prev.ttlDays,
          maxUploadMb: Number(meta?.max_upload_mb) > 0 ? Number(meta?.max_upload_mb) : prev.maxUploadMb,
          ownerCount: Number.isFinite(limits?.ownerCount) ? Number(limits?.ownerCount) : prev.ownerCount,
          ownerBytes: Number.isFinite(limits?.ownerBytes) ? Number(limits?.ownerBytes) : prev.ownerBytes,
          totalBytes: Number.isFinite(limits?.totalBytes) ? Number(limits?.totalBytes) : prev.totalBytes,
        }));
      })
      .catch(() => {});
  }, []);

  // 文件上传节点的上传状态
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');

  const handleUploadFile = useCallback(
    async (file: File) => {
      if (!selectedNodeId) return;
      setIsUploading(true);
      setUploadError('');
      try {
        const fd = new FormData();
        fd.append('file', file);
        const res = await fetch('/api/v1/files', { method: 'POST', body: fd });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || json.code !== 0 || !json.data) {
          throw new Error((json && json.msg) || `上传失败（HTTP ${res.status}）`);
        }
        const f = json.data as {
          file_id: string;
          filename: string;
          mime: string;
          size_bytes: number;
          expires_at?: string;
        };
        updateNodeData(selectedNodeId, {
          upload_file_id: f.file_id,
          upload_filename: f.filename,
          upload_mime: f.mime,
          upload_size_bytes: f.size_bytes,
          upload_expires_at: f.expires_at,
        });
      } catch (e) {
        setUploadError(e instanceof Error ? e.message : String(e));
      } finally {
        setIsUploading(false);
      }
    },
    [selectedNodeId, updateNodeData],
  );

  const clearUploadedFile = useCallback(() => {
    if (!selectedNodeId) return;
    updateNodeData(selectedNodeId, {
      upload_file_id: undefined,
      upload_filename: undefined,
      upload_mime: undefined,
      upload_size_bytes: undefined,
      upload_expires_at: undefined,
    });
    setUploadError('');
  }, [selectedNodeId, updateNodeData]);

  const handleDelete = useCallback(() => {
    if (selectedNodeId && confirm('确定删除此节点？')) {
      deleteNode(selectedNodeId);
    }
  }, [selectedNodeId, deleteNode]);

  // 数据源自带值：保留原始文本，非法 JSON 时给出明确错误而不是静默回退
  const [sourceValuesText, setSourceValuesText] = useState('');
  const [sourceValuesError, setSourceValuesError] = useState('');
  useEffect(() => {
    const raw = (node?.data as Record<string, unknown> | undefined)?.mechanism_source_values;
    setSourceValuesText(safeStringify(raw ?? {}));
    setSourceValuesError('');
  }, [selectedNodeId]);

  const handleDuplicate = useCallback(() => {
    if (selectedNodeId) {
      duplicateNode(selectedNodeId);
    }
  }, [selectedNodeId, duplicateNode]);

  // 输入变量管理（直接基于节点 data.input_vars，不使用本地 state）
  const currentInputVars = (node?.data as unknown as Record<string, unknown>)?.input_vars as InputVar[] || [];
  const updateInputVar = (index: number, field: keyof InputVar, value: string | boolean) => {
    if (!selectedNodeId) return;
    const next = currentInputVars.map((v, i) => i === index ? { ...v, [field]: value } : v);
    updateNodeData(selectedNodeId, { input_vars: next });
  };
  const addInputVar = () => {
    if (!selectedNodeId) return;
    const newVar: InputVar = { name: `var_${currentInputVars.length + 1}`, type: 'string', required: false, default_value: '' };
    updateNodeData(selectedNodeId, { input_vars: [...currentInputVars, newVar] });
  };
  const removeInputVar = (index: number) => {
    if (!selectedNodeId) return;
    const next = currentInputVars.filter((_, i) => i !== index);
    updateNodeData(selectedNodeId, { input_vars: next });
  };

  // switch case 管理
  const updateSwitchCase = (index: number, field: keyof SwitchCase, value: string) => {
    if (!node?.data.switch_cases) return;
    const newCases = [...node.data.switch_cases];
    (newCases[index] as unknown as Record<string, unknown>)[field] = value;
    updateNodeData(selectedNodeId!, { switch_cases: newCases });
  };
  const addSwitchCase = () => {
    const cases = node?.data.switch_cases || [];
    const newCase: SwitchCase = {
      id: `case_${Date.now()}`,
      label: `分支 ${cases.length + 1}`,
      value: String(cases.length + 1),
    };
    updateNodeData(selectedNodeId!, { switch_cases: [...cases, newCase] });
  };
  const removeSwitchCase = (index: number) => {
    if (!node?.data.switch_cases) return;
    const newCases = node.data.switch_cases.filter((_, i) => i !== index);
    updateNodeData(selectedNodeId!, { switch_cases: newCases });
  };

  if (!node) {
    return (
      <div className="w-full bg-slate-900/50 flex items-center justify-center h-full">
        <div className="text-center text-slate-500">
          <Settings className="h-8 w-8 mx-auto mb-2 opacity-50" />
          <p className="text-sm">选择一个节点</p>
          <p className="text-xs mt-1">查看和编辑配置</p>
        </div>
      </div>
    );
  }

  const nodeType = node.type;
  // 机理节点与 hybrid 节点互斥选择：mechanism_model 只列普通机理模型，hybrid_model 只列 hybrid 模型
  const visibleMechanismModels = mechanismModels.filter((m) =>
    nodeType === 'hybrid_model' ? m.kind === 'hybrid' : (m.kind ?? 'mechanism') === 'mechanism',
  );
  const data = node.data;
  const status = data._status || 'idle';
  // 数据源自带值仅 manual/workflow 生效；http 等由远端拉取，输入框隐藏并给出说明
  const nodeDataSourceId = String(data.mechanism_data_source_id ?? '').trim();
  const nodeDataSourceProvider = dataSources.find((d) => d.id === nodeDataSourceId)?.provider ?? '';
  const sourceValuesEnabled =
    nodeDataSourceProvider === 'manual' || nodeDataSourceProvider === 'workflow';

  const handleSourceValuesChange = (text: string) => {
    setSourceValuesText(text);
    const t = text.trim();
    if (!t) {
      setSourceValuesError('');
      updateNodeData(node.id, { mechanism_source_values: {} });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(t);
    } catch {
      setSourceValuesError('必须是合法 JSON');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setSourceValuesError('必须是 JSON 对象（变量编码 → 值）');
      return;
    }
    setSourceValuesError('');
    updateNodeData(node.id, { mechanism_source_values: parsed as Record<string, unknown> });
  };

  return (
    <div className="w-full bg-slate-900/50 flex flex-col h-full">
      {/* 头部 */}
      <div className="p-3 border-b border-slate-800">
        <div className="flex items-center gap-2 mb-2">
          <Badge variant="outline" className="bg-slate-800 text-xs">
            {nodeType}
          </Badge>
          {data.disabled && <Badge variant="secondary" className="text-xs">已禁用</Badge>}
          {status !== 'idle' && (
            <Badge
              className={
                status === 'running' ? 'bg-blue-500/20 text-blue-400 text-xs' :
                status === 'success' ? 'bg-emerald-500/20 text-emerald-400 text-xs' :
                status === 'error' ? 'bg-red-500/20 text-red-400 text-xs' :
                status === 'pending_human' ? 'bg-amber-500/20 text-amber-400 text-xs' :
                'text-xs'
              }
            >
              {status === 'running' ? '执行中' : status === 'success' ? '成功' : status === 'error' ? '失败' : status === 'pending_human' ? '等待审批' : status}
            </Badge>
          )}
          {/* Node ID — 可复制 */}
          <button
            type="button"
            onClick={() => {
              navigator.clipboard?.writeText(node.id);
              const el = document.getElementById('wf-copied-tip');
              if (el) { el.style.opacity = '1'; setTimeout(() => { el.style.opacity = '0' }, 1200); }
            }}
            title="点击复制 node_id"
            className="ml-auto flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-800/80 border border-slate-700 hover:border-slate-500 hover:bg-slate-700/60 transition-all group"
          >
            <span className="text-[10px] text-slate-500 mr-0.5">ID</span>
            <span className="text-xs font-mono text-slate-300 select-all">{node.id}</span>
            <Copy className="h-3 w-3 text-slate-500 group-hover:text-slate-300 transition-colors" />
          </button>
          <span id="wf-copied-tip" className="fixed top-3 right-3 z-[9999] px-3 py-1.5 rounded-md bg-emerald-500/90 text-white text-xs opacity-0 transition-opacity pointer-events-none shadow-lg">
            ✓ 已复制
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Input
            value={data.label}
            onChange={(e) => renameNode(node.id, e.target.value)}
            className="h-8 text-sm font-medium bg-slate-800 border-slate-700"
          />
        </div>
      </div>

      {/* Tab 内容 */}
      <Tabs value={tab} onValueChange={setTab} className="flex-1 flex flex-col overflow-hidden">
        <TabsList className="mx-3 mt-2 h-8 bg-slate-800/50">
          <TabsTrigger value="params" className="h-7 text-xs">参数</TabsTrigger>
          <TabsTrigger value="settings" className="h-7 text-xs">设置</TabsTrigger>
          <TabsTrigger value="remark" className="h-7 text-xs">备注</TabsTrigger>
        </TabsList>

        <div className="flex-1 overflow-y-auto">
          {/* ========== 参数 Tab ========== */}
          <TabsContent value="params" className="p-3 space-y-4 m-0">
            {/* Start: 输入变量 */}
            {nodeType === 'start' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <Label className="text-xs font-medium text-slate-300">输入变量</Label>
                  <Button variant="ghost" size="sm" className="h-6 text-xs gap-1" onClick={addInputVar}>
                    <Plus className="h-3 w-3" /> 添加
                  </Button>
                </div>
                {currentInputVars.map((v: InputVar, i: number) => (
                  <div key={i} className="p-2 rounded-md bg-slate-800/50 border border-slate-700/50 space-y-2">
                    <div className="flex items-center gap-2">
                      <Input
                        value={v.name}
                        onChange={(e) => updateInputVar(i, 'name', e.target.value)}
                        className="h-7 text-xs bg-slate-900 border-slate-700 flex-1"
                        placeholder="变量名"
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-red-400 hover:text-red-300 hover:bg-red-500/10"
                        onClick={() => removeInputVar(i)}
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    </div>
                    <div className="flex items-center gap-2">
                      <Select value={v.type} onValueChange={(val) => updateInputVar(i, 'type', val)}>
                        <SelectTrigger className="h-7 text-xs bg-slate-900 border-slate-700 flex-1">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="string">string</SelectItem>
                          <SelectItem value="number">number</SelectItem>
                          <SelectItem value="boolean">boolean</SelectItem>
                          <SelectItem value="object">object</SelectItem>
                          <SelectItem value="file">file</SelectItem>
                          <SelectItem value="file_list">file_list</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={v.required}
                        onCheckedChange={(c) => updateInputVar(i, 'required', c)}
                        className="scale-75 data-[state=checked]:bg-blue-500"
                      />
                      <span className="text-xs text-slate-400">必填</span>
                    </div>
                    <div>
                      <Input
                        value={String(v.default_value ?? '')}
                        onChange={(e) => updateInputVar(i, 'default_value', e.target.value)}
                        className="h-7 text-xs bg-slate-900 border-slate-700"
                        placeholder="默认值"
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* End: 输出表达式 */}
            {nodeType === 'end' && (
              <div className="space-y-3">
                <div>
                  <Label className="text-xs font-medium text-slate-300">输出表达式</Label>
                  <Textarea
                    value={data.output_expr || ''}
                    onChange={(e) => updateNodeData(node.id, { output_expr: e.target.value })}
                    className="h-20 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                    placeholder="{{start.query}}"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    {'{{'}<span className="font-mono text-slate-400">节点ID</span>.字段{'}}'} —
                    节点ID 就是节点左上角的英文标识（如 start、llm_xxx、tool_xxx）
                  </p>
                </div>
              </div>
            )}

            {/* 文件上传节点 */}
            {nodeType === 'file_upload' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">上传文件</Label>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={UPLOAD_ACCEPT}
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) void handleUploadFile(f);
                    }}
                  />
                  {data.upload_file_id ? (
                    <div className="mt-1.5 p-2.5 rounded-md bg-slate-800/60 border border-slate-700/60 space-y-1.5">
                      <div className="flex items-center gap-2">
                        <FileText className="h-3.5 w-3.5 text-teal-400 shrink-0" />
                        <span className="text-xs text-slate-200 truncate flex-1">
                          {data.upload_filename || '已上传文件'}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6 text-red-400 hover:text-red-300 hover:bg-red-500/10"
                          onClick={clearUploadedFile}
                          title="移除引用（不会删除服务器文件）"
                        >
                          <Trash2 className="h-3 w-3" />
                        </Button>
                      </div>
                      <div className="flex items-center gap-1.5 text-[10px] text-slate-500 font-mono">
                        <span>{data.upload_mime || '-'}</span>
                        <span>·</span>
                        <span>{formatBytes(data.upload_size_bytes)}</span>
                        {data.upload_expires_at && (
                          <>
                            <span>·</span>
                            <span>到期 {String(data.upload_expires_at).slice(0, 10)}</span>
                          </>
                        )}
                      </div>
                      <button
                        type="button"
                        title="点击复制 file_id"
                        onClick={() => navigator.clipboard?.writeText(String(data.upload_file_id))}
                        className="block w-full text-left text-[10px] font-mono text-slate-500 hover:text-slate-300 truncate"
                      >
                        file_id: {data.upload_file_id}
                      </button>
                    </div>
                  ) : (
                    <p className="text-[10px] text-slate-500 mt-1.5">尚未上传文件，运行时会报错</p>
                  )}
                  <div className="mt-2 flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs gap-1"
                      disabled={isUploading}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {isUploading ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Upload className="h-3 w-3" />
                      )}
                      {isUploading ? '上传中…' : data.upload_file_id ? '更换文件' : '选择文件并上传'}
                    </Button>
                    {data.upload_file_id && (
                      <span className="text-[10px] text-slate-500">替换后旧文件仍保留在 /files 页面</span>
                    )}
                  </div>
                  {uploadError && <p className="text-[10px] text-red-400 mt-1">{uploadError}</p>}
                  <p className="text-[10px] text-slate-500 mt-1.5">
                    节点输出 file_id（另含 filename / mime / size_bytes / expires_at），下游用{' '}
                    {'{{'}<span className="font-mono text-slate-400">节点ID</span>.file_id{'}}'} 引用，
                    例如「文件解析」的待解析文件或 LLM 节点的图片附件
                  </p>
                </div>

                <div className="rounded-md border border-amber-500/25 bg-amber-500/5 p-2.5 space-y-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-300">
                    <AlertTriangle className="h-3.5 w-3.5" /> 上传限制
                  </div>
                  <ul className="text-[10px] text-slate-400 leading-relaxed space-y-1 list-disc pl-3.5">
                    <li>
                      允许格式：PNG / JPEG / GIF / WEBP / PDF / TXT / MD / CSV / JSON / DOCX / XLSX
                      （按文件真实内容校验，扩展名仅作参考）
                    </li>
                    <li>
                      单文件上限 {uploadMeta.maxUploadMb}MB；单个用户配额{' '}
                      {uploadMeta.ownerCount === 0 ? '不限' : `${uploadMeta.ownerCount} 个`} /{' '}
                      {fmtLimitBytes(uploadMeta.ownerBytes)}，平台总量 {fmtLimitBytes(uploadMeta.totalBytes)}
                      （0 表示不限）
                    </li>
                    <li>仅 member 及以上角色可上传，超出限制会返回 413 并记入审计</li>
                  </ul>

                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-300 pt-1">
                    <RotateCcw className="h-3.5 w-3.5" /> 清理机制
                  </div>
                  <ul className="text-[10px] text-slate-400 leading-relaxed space-y-1 list-disc pl-3.5">
                    <li>
                      文件默认保留 {uploadMeta.ttlDays} 天（FILE_TTL_DAYS），到期由后台清理任务自动回收
                    </li>
                    <li>
                      工作流只保存 file_id，不保存文件内容；文件被清理或过期后，本节点运行会报「文件已过期」，需重新上传
                    </li>
                    <li>
                      「移除文件」仅解除节点引用，服务器文件请到 /files 页面删除；管理员可在该页执行过期/孤儿文件清理
                    </li>
                  </ul>
                </div>
              </div>
            )}

            {/* 文件解析节点 */}
            {nodeType === 'file_parse' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">待解析文件</Label>
                  <Input
                    value={data.file_source || ''}
                    onChange={(e) => updateNodeData(node.id, { file_source: e.target.value })}
                    className="h-8 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5"
                    placeholder="{{start_1.photo}}"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    引用 Start 节点类型为 file 的变量；支持 PDF / DOCX / XLSX / 纯文本；可传数组或逗号分隔的多个
                    file_id，多个文件按「【文件名】」依次拼接
                  </p>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">输出变量名</Label>
                  <Input
                    value={data.parse_output_name || 'text'}
                    onChange={(e) => updateNodeData(node.id, { parse_output_name: e.target.value })}
                    className="h-8 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5"
                    placeholder="text"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    解析文本写入该变量，下游可直接 {'{{'}text{'}}'} 引用；节点输出另含
                    filename / mime / kind / pages / chars / truncated（多文件时含 files 与 file_count）
                  </p>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">最大字符数</Label>
                  <Input
                    type="number"
                    value={String(data.parse_max_chars ?? '')}
                    onChange={(e) =>
                      updateNodeData(node.id, {
                        parse_max_chars: e.target.value === '' ? undefined : Number(e.target.value),
                      })
                    }
                    className="h-8 text-xs bg-slate-800 border-slate-700 mt-1.5"
                    placeholder="200000"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">多个文件时按总长度截断并标记 truncated，默认 20 万字符</p>
                </div>
              </div>
            )}

            {/* LLM 节点 */}
            {nodeType === 'llm' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">模型别名</Label>
                  <Select value={data.model_alias || ''} onValueChange={(v) => updateNodeData(node.id, { model_alias: v })}>
                      <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                        <SelectValue placeholder="选择模型别名" />
                      </SelectTrigger>
                      <SelectContent>
                        {modelAliases.length === 0 && (
                          <SelectItem value="__none__" disabled>
                            暂无启用的别名
                          </SelectItem>
                        )}
                        {modelAliases.map((a) => (
                          <SelectItem key={a.id} value={a.alias}>
                            {a.alias}
                            {a.description && (
                              <span className="ml-2 text-[10px] text-muted-foreground">
                                — {a.description}
                              </span>
                            )}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">提示词</Label>
                  <Textarea
                    value={data.prompt || ''}
                    onChange={(e) => updateNodeData(node.id, { prompt: e.target.value })}
                    className="h-32 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                    placeholder="你是一个有用的助手..."
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    支持 {'{{'}<span className="font-mono text-slate-400">节点ID</span>.字段{'}}'} 变量引用
                    ；节点ID 即节点左上角的英文标识（如 start、llm_xxx）
                  </p>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">图片附件</Label>
                  <Input
                    value={String(data.attach_files ?? '')}
                    onChange={(e) => updateNodeData(node.id, { attach_files: e.target.value })}
                    className="h-8 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5"
                    placeholder="{{start_1.photo}}"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    引用 Start 节点中类型为 file / file_list 的变量；仅支持图片（PNG/JPEG/GIF/WEBP），
                    会以多模态消息发送给模型
                  </p>
                </div>
                <div>
                  <div className="flex items-center justify-between">
                    <Label className="text-xs font-medium text-slate-300">温度</Label>
                    <span className="text-xs text-slate-400 font-mono">{data.temperature ?? 0.7}</span>
                  </div>
                  <Slider
                    value={[data.temperature ?? 0.7]}
                    min={0}
                    max={2}
                    step={0.1}
                    onValueChange={([v]) => updateNodeData(node.id, { temperature: v })}
                    className="mt-2"
                  />
                </div>
              </div>
            )}

            {/* Tool 节点 */}
            {nodeType === 'tool' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">MCP 工具</Label>
                  <Select value={data.tool_id || ''} onValueChange={(v) => updateNodeData(node.id, { tool_id: v })}>
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue placeholder={mcpTools.length === 0 ? '暂无可用工具' : '选择 MCP 工具'} />
                    </SelectTrigger>
                    <SelectContent>
                      {mcpTools.length === 0 ? (
                        <SelectItem value="__none__" disabled>暂无启用的工具</SelectItem>
                      ) : (
                        mcpTools.map((t) => (
                          <SelectItem key={t.id} value={t.id}>
                            <span className="font-medium">{t.name}</span>
                            <span className="ml-2 text-[10px] text-slate-500">{t.description || t.source_service}</span>
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">参数映射</Label>
                  <div className="mt-1.5 space-y-1.5">
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] text-slate-500 w-24 truncate">参数名</span>
                      <span className="text-[10px] text-slate-500 flex-1">值 / 表达式</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <Input className="h-7 text-xs bg-slate-800 border-slate-700 w-24" defaultValue="query" readOnly />
                      <Input
                        className="h-7 text-xs font-mono bg-slate-800 border-slate-700 flex-1"
                        placeholder="{{start_1.query}}"
                        value={(data.param_mapping?.query as string) || ''}
                        onChange={(e) =>
                          updateNodeData(node.id, {
                            param_mapping: { ...(data.param_mapping || {}), query: e.target.value },
                          })
                        }
                      />
                    </div>
                  </div>
                  <Button variant="ghost" size="sm" className="h-6 text-xs gap-1 mt-2 w-full">
                    <Plus className="h-3 w-3" /> 添加参数映射
                  </Button>
                </div>
              </div>
            )}

            {/* 机理模型节点 */}
            {(nodeType === 'mechanism_model' || nodeType === 'hybrid_model') && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">
                    {nodeType === 'hybrid_model' ? 'Hybrid 模型（大模型 + 机理）' : '机理模型'}
                  </Label>
                  <Select
                    value={data.mechanism_model_id || ''}
                    onValueChange={(v) => updateNodeData(node.id, { mechanism_model_id: v })}
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue placeholder={visibleMechanismModels.length === 0 ? '暂无已发布模型' : (nodeType === 'hybrid_model' ? '选择 hybrid 模型' : '选择机理模型')} />
                    </SelectTrigger>
                    <SelectContent>
                      {visibleMechanismModels.length === 0 ? (
                        <SelectItem value="__none__" disabled>暂无已发布模型</SelectItem>
                      ) : (
                        visibleMechanismModels.map((m) => (
                          <SelectItem key={m.id} value={m.id}>
                            <span className="font-mono text-xs">{m.code}</span>
                            <span className="ml-2 text-[10px] text-slate-500">
                              {m.name}
                              {m.process_code ? ` · ${m.process_code}` : ''}
                            </span>
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                  <p className="text-[10px] text-slate-500 mt-1">
                    {nodeType === 'hybrid_model'
                      ? 'hybrid 节点只显示已发布的 hybrid 模型；执行会按版本内编排先机理后 LLM 或先 LLM 后机理试算'
                      : '仅显示已发布且启用的普通机理模型；保存工作流时会再次校验模型存在且已发布'}
                  </p>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">版本策略</Label>
                  <Select
                    value={data.version_policy || 'latest_published'}
                    onValueChange={(v) =>
                      updateNodeData(node.id, { version_policy: v as 'latest_published' | 'pinned' })
                    }
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="latest_published">跟随最新发布版（应用灰度）</SelectItem>
                      <SelectItem value="pinned">固定版本</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {data.version_policy === 'pinned' && (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">固定版本</Label>
                    <Select
                      value={String(data.pinned_version ?? '')}
                      onValueChange={(v) => updateNodeData(node.id, { pinned_version: Number(v) })}
                    >
                      <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                        <SelectValue placeholder="选择已发布版本" />
                      </SelectTrigger>
                      <SelectContent>
                        {mechanismVersions.length === 0 ? (
                          <SelectItem value="__none__" disabled>暂无已发布版本</SelectItem>
                        ) : (
                          mechanismVersions.map((v) => (
                            <SelectItem key={v.id} value={String(v.version)}>
                              v{v.version}
                            </SelectItem>
                          ))
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div>
                  <Label className="text-xs font-medium text-slate-300">数据源（可选）</Label>
                  <Select
                    value={String(data.mechanism_data_source_id ?? '') || '__none__'}
                    onValueChange={(v) => {
                      // 切换数据源时清空自带值，避免沿用上一个 provider 的取值
                      updateNodeData(node.id, {
                        mechanism_data_source_id: v === '__none__' ? '' : v,
                        mechanism_source_values: {},
                      });
                      setSourceValuesText('');
                      setSourceValuesError('');
                    }}
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue placeholder="不使用数据源" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">不使用数据源</SelectItem>
                      {dataSources.length === 0 ? (
                        <SelectItem value="__none_enabled__" disabled>暂无启用中的数据源</SelectItem>
                      ) : (
                        dataSources.map((d) => (
                          <SelectItem key={d.id} value={d.id}>
                            <span className="text-xs">{d.name}</span>
                            <span className="ml-2 text-[10px] text-slate-500">{d.provider}</span>
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                  <p className="text-[10px] text-slate-500 mt-1">
                    选中后运行期先拉取数据源值铺底；输入变量映射/参数覆盖优先于数据源值
                  </p>
                </div>
                {String(data.mechanism_data_source_id ?? '').trim() !== '' && (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">数据源查询参数（JSON，可选）</Label>
                    <Textarea
                      value={safeStringify(data.mechanism_source_query ?? {})}
                      onChange={(e) =>
                        updateNodeData(node.id, {
                          mechanism_source_query: safeParseJSON(e.target.value, {}) as Record<string, unknown>,
                        })
                      }
                      className="h-16 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                      placeholder={'{"batch_no": "B2026-1104-01"}'}
                    />
                    <p className="text-[10px] text-slate-500 mt-1">
                      作为数据源请求参数（GET 拼 query，POST 作为请求体）；留空则不传
                    </p>
                  </div>
                )}
                {nodeDataSourceId !== '' && sourceValuesEnabled && (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">数据源自带值（JSON，可选）</Label>
                    <Textarea
                      value={sourceValuesText}
                      onChange={(e) => handleSourceValuesChange(e.target.value)}
                      data-testid="mechanism-source-values"
                      className="h-16 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                      placeholder={'{"temperature": 1600, "heat_loss_coef": 0.05}'}
                    />
                    {sourceValuesError ? (
                      <p className="text-[10px] text-red-400 mt-1" data-testid="mechanism-source-values-error">
                        {sourceValuesError}
                      </p>
                    ) : (
                      <p className="text-[10px] text-slate-500 mt-1">
                        变量编码 → 值；workflow 数据源优先按 field_mapping 从节点上下文取值，取不到时用它兜底
                      </p>
                    )}
                  </div>
                )}
                {nodeDataSourceId !== '' && !sourceValuesEnabled && (
                  <p className="text-[10px] text-slate-500" data-testid="mechanism-source-values-disabled-hint">
                    该数据源由远端拉取，此处不生效
                  </p>
                )}
                <div>
                  <Label className="text-xs font-medium text-slate-300">输入变量映射（JSON）</Label>
                  <Textarea
                    value={safeStringify(data.mechanism_input_mapping ?? {})}
                    onChange={(e) =>
                      updateNodeData(node.id, {
                        mechanism_input_mapping: safeParseJSON(e.target.value, {}) as Record<string, string>,
                      })
                    }
                    className="h-24 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                    placeholder={'{"temperature": "{{start_1.temperature}}"}'}
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    键为模型输入变量编码，值为表达式（如 {'{{start_1.temperature}}'}）
                  </p>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">参数覆盖（JSON，可选）</Label>
                  <Textarea
                    value={safeStringify(data.mechanism_params ?? {})}
                    onChange={(e) =>
                      updateNodeData(node.id, {
                        mechanism_params: safeParseJSON(e.target.value, {}) as Record<string, string | number>,
                      })
                    }
                    className="h-20 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                    placeholder={'{"heat_loss_coef": 0.05}'}
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    键为模型参数编码，覆盖版本中配置的参数默认值
                  </p>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">产线（用于灰度，可选）</Label>
                  <Input
                    value={String(data.line_id ?? '')}
                    onChange={(e) => updateNodeData(node.id, { line_id: e.target.value })}
                    className="h-8 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5"
                    placeholder="line-1"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    填写后运行期按该产线命中灰度版本；留空则走最新发布版
                  </p>
                </div>
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="text-xs font-medium text-slate-300">严格量纲校验</Label>
                    <p className="text-[10px] text-slate-500 mt-0.5">
                      开启后单位不匹配直接失败，关闭时仅返回告警
                    </p>
                  </div>
                  <Switch
                    checked={Boolean(data.strict_unit)}
                    onCheckedChange={(v) => updateNodeData(node.id, { strict_unit: v })}
                  />
                </div>
              </div>
            )}

            {/* Skill 节点 */}
            {nodeType === 'skill' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">技能</Label>
                  <Select value={data.skill_id || ''} onValueChange={(v) => updateNodeData(node.id, { skill_id: v })}>
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue placeholder={skills.length === 0 ? '暂无已发布技能' : '选择技能'} />
                    </SelectTrigger>
                    <SelectContent>
                      {skills.length === 0 ? (
                        <SelectItem value="__none__" disabled>暂无已发布技能</SelectItem>
                      ) : (
                        skills.map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            <span className="font-medium">{s.name}</span>
                            <span className="ml-2 text-[10px] text-slate-500">v{s.version} · {s.description.slice(0, 24)}</span>
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">优先级</Label>
                  <Input
                    type="number"
                    value={data.skill_priority ?? 10}
                    onChange={(e) => updateNodeData(node.id, { skill_priority: Number(e.target.value) })}
                    className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">数字越大优先级越高</p>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">注入位置</Label>
                  <Select
                    value={data.skill_inject_position || 'prefix'}
                    onValueChange={(v: 'prefix' | 'suffix') => updateNodeData(node.id, { skill_inject_position: v })}
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="prefix">前缀（系统提示词前）</SelectItem>
                      <SelectItem value="suffix">后缀（系统提示词后）</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}

            {/* Condition 条件节点 */}
            {nodeType === 'condition' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">分支类型</Label>
                  <Select
                    value={data.condition_type || 'if_else'}
                    onValueChange={(v: 'if_else' | 'switch') => updateNodeData(node.id, { condition_type: v })}
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="if_else">If / Else（双分支）</SelectItem>
                      <SelectItem value="switch">Switch（多分支）</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {data.condition_type === 'if_else' ? (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">条件表达式</Label>
                    <Textarea
                      value={data.condition_expression || ''}
                      onChange={(e) => updateNodeData(node.id, { condition_expression: e.target.value })}
                      className="h-20 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                      placeholder={'{{start_1.query}} == "yes"'}
                    />
                    <p className="text-[10px] text-slate-500 mt-1">
                      支持 == != {'>>'} {'<<'} {'>>='} {'<<='} && 等运算符
                    </p>
                    <div className="mt-3 flex gap-2">
                      <Badge className="bg-emerald-500/20 text-emerald-400 border-emerald-500/30">是 → true</Badge>
                      <Badge className="bg-red-500/20 text-red-400 border-red-500/30">否 → false</Badge>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <Label className="text-xs font-medium text-slate-300">分支变量</Label>
                    </div>
                    <Input
                      value={data.condition_variable || ''}
                      onChange={(e) => updateNodeData(node.id, { condition_variable: e.target.value })}
                      className="h-8 text-xs font-mono bg-slate-800 border-slate-700"
                      placeholder="{{start.query}}"
                    />
                    <div className="flex items-center justify-between pt-2">
                      <Label className="text-xs font-medium text-slate-300">分支列表</Label>
                      <Button variant="ghost" size="sm" className="h-6 text-xs gap-1" onClick={addSwitchCase}>
                        <Plus className="h-3 w-3" /> 添加
                      </Button>
                    </div>
                    {(data.switch_cases || []).map((sc: SwitchCase, i: number) => (
                      <div key={sc.id} className="p-2 rounded-md bg-slate-800/50 border border-slate-700/50 space-y-1.5">
                        <div className="flex items-center gap-2">
                          <Input
                            value={sc.label}
                            onChange={(e) => updateSwitchCase(i, 'label', e.target.value)}
                            className="h-7 text-xs bg-slate-900 border-slate-700 flex-1"
                            placeholder="分支名"
                          />
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-red-400 hover:text-red-300 hover:bg-red-500/10"
                            onClick={() => removeSwitchCase(i)}
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        </div>
                        <Input
                          value={sc.value}
                          onChange={(e) => updateSwitchCase(i, 'value', e.target.value)}
                          className="h-7 text-xs font-mono bg-slate-900 border-slate-700"
                          placeholder="匹配值"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Loop 循环节点 */}
            {nodeType === 'loop' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">循环类型</Label>
                  <Select
                    value={data.loop_type || 'count'}
                    onValueChange={(v: 'count' | 'condition') => updateNodeData(node.id, { loop_type: v })}
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="count">按次数循环</SelectItem>
                      <SelectItem value="condition">按条件循环</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {data.loop_type === 'count' ? (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">循环次数</Label>
                    <Input
                      type="number"
                      value={data.loop_count ?? 3}
                      onChange={(e) => updateNodeData(node.id, { loop_count: Number(e.target.value) })}
                      className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5"
                      min={1}
                    />
                  </div>
                ) : (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">循环条件</Label>
                    <Textarea
                      value={data.loop_condition || ''}
                      onChange={(e) => updateNodeData(node.id, { loop_condition: e.target.value })}
                      className="h-16 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                      placeholder="{{loop.output.count}} < 10"
                    />
                  </div>
                )}

                <div>
                  <Label className="text-xs font-medium text-slate-300">跳出条件（可选）</Label>
                  <Textarea
                    value={data.loop_break_condition || ''}
                    onChange={(e) => updateNodeData(node.id, { loop_break_condition: e.target.value })}
                    className="h-16 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                    placeholder="{{current.output.should_break}} == true"
                  />
                </div>
              </div>
            )}

            {/* Human 人工审批节点 */}
            {nodeType === 'human' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">审批提示</Label>
                  <Textarea
                    value={(data.approval_prompt as string) || ''}
                    onChange={(e) => updateNodeData(node.id, { approval_prompt: e.target.value })}
                    className="h-20 text-xs bg-slate-800 border-slate-700 mt-1.5 resize-none"
                    placeholder="请确认是否对订单 {{order_id}} 放款"
                  />
                  <p className="text-[10px] text-slate-500 mt-1">支持变量模板，如 {'{{变量名}}'}</p>
                </div>

                <div>
                  <Label className="text-xs font-medium text-slate-300">审批模式</Label>
                  <Select
                    value={(data.approval_mode as string) || 'approve_reject'}
                    onValueChange={(v: 'approve_reject' | 'approve_modify') =>
                      updateNodeData(node.id, { approval_mode: v })
                    }
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="approve_reject">批准 / 拒绝</SelectItem>
                      <SelectItem value="approve_modify">批准 / 拒绝 / 修改后批准</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {data.approval_mode === 'approve_modify' && (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">可修改变量</Label>
                    <p className="text-[10px] text-slate-500 mb-1.5">审批人可修改的变量名，一行一个</p>
                    <Textarea
                      value={((data.modify_schema as string[]) || []).join('\n')}
                      onChange={(e) => {
                        const vars = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean);
                        updateNodeData(node.id, { modify_schema: vars });
                      }}
                      className="h-20 text-xs font-mono bg-slate-800 border-slate-700 mt-1.5 resize-none"
                      placeholder="amount&#10;note"
                    />
                  </div>
                )}

                <div>
                  <Label className="text-xs font-medium text-slate-300">拒绝时处理</Label>
                  <Select
                    value={(data.on_reject as string) || 'abort'}
                    onValueChange={(v: 'abort' | 'continue' | 'fallback_value') =>
                      updateNodeData(node.id, { on_reject: v })
                    }
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="abort">终止工作流</SelectItem>
                      <SelectItem value="continue">跳过继续执行</SelectItem>
                      <SelectItem value="fallback_value">使用默认输出</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {data.on_reject === 'fallback_value' && (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">默认输出值</Label>
                    <Input
                      value={data.fallback_value || ''}
                      onChange={(e) => updateNodeData(node.id, { fallback_value: e.target.value })}
                      placeholder="拒绝时作为 human 节点的输出值"
                      className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5"
                    />
                    <p className="text-[10px] text-slate-500 mt-1">
                      后继节点可通过 {'{{'}<span className="font-mono text-slate-400">节点ID</span>.value{'}}'} 引用此值
                      （节点ID = 本节点左上角英文标识）
                    </p>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label className="text-xs font-medium text-slate-300">超时（秒）</Label>
                    <Input
                      type="number"
                      value={(data.timeout_seconds as number) ?? 0}
                      onChange={(e) =>
                        updateNodeData(node.id, { timeout_seconds: Number(e.target.value) })
                      }
                      className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5"
                      min={0}
                    />
                    <p className="text-[10px] text-slate-500 mt-1">0 表示不超时</p>
                  </div>
                  <div>
                    <Label className="text-xs font-medium text-slate-300">超时动作</Label>
                    <Select
                      value={(data.timeout_action as string) || 'reject'}
                      onValueChange={(v: 'reject' | 'approve') =>
                        updateNodeData(node.id, { timeout_action: v })
                      }
                    >
                      <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="reject">自动拒绝</SelectItem>
                        <SelectItem value="approve">自动通过</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            )}

            {/* Code 代码节点 */}
            {nodeType === 'code' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">编程语言</Label>
                  <Select
                    value={data.code_language || 'javascript'}
                    onValueChange={(v: 'python' | 'javascript') =>
                      updateNodeData(node.id, { code_language: v })
                    }
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="javascript">JavaScript</SelectItem>
                      <SelectItem value="python">Python</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">代码内容</Label>
                  <Textarea
                    value={data.code_content || ''}
                    onChange={(e) => updateNodeData(node.id, { code_content: e.target.value })}
                    className="h-48 text-xs font-mono bg-slate-950 border-slate-700 mt-1.5 resize-none leading-relaxed"
                    placeholder="// 从 stdin 读取 {context, inputs}，向 stdout 输出单个 JSON 对象"
                  />
                  <p className="text-[10px] text-slate-500 mt-1 leading-relaxed">
                    从 stdin 读取 <code className="bg-slate-800 px-1 rounded">{'{context, inputs}'}</code>，向 stdout 输出
                    <b>单个 JSON 对象</b>作为节点输出；运行于受限沙箱（默认超时 10s、输出上限 1MB、网络/文件类模块静态拒绝）。
                  </p>
                </div>
              </div>
            )}

            {/* Subgraph 子图节点 */}
            {nodeType === 'subgraph' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">模式</Label>
                  <Select
                    value={data.subgraph_mode === 'inline' ? 'inline' : 'reference'}
                    onValueChange={(v: 'reference' | 'inline') =>
                      updateNodeData(node.id, { subgraph_mode: v })
                    }
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="reference">引用工作流（reference）</SelectItem>
                      <SelectItem value="inline">内联子图（inline）</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {data.subgraph_mode !== 'inline' ? (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">子工作流 ID</Label>
                    <Input
                      value={data.sub_workflow_id || ''}
                      onChange={(e) =>
                        updateNodeData(node.id, { sub_workflow_id: e.target.value })
                      }
                      className="h-8 text-sm font-mono bg-slate-800 border-slate-700 mt-1.5"
                      placeholder="wf-xxxxxxxx"
                    />
                    <p className="text-[10px] text-slate-500 mt-1">
                      运行时从 workflows 表解析该工作流；删除被引用工作流会被 RESTRICT 阻止。
                    </p>
                  </div>
                ) : (
                  <div className="text-xs text-slate-500 bg-slate-800/50 p-2 rounded space-y-1">
                    <p>内联节点数: {data.subgraph_nodes?.length || 0}</p>
                    <p>内联边数: {data.subgraph_edges?.length || 0}</p>
                    <p className="text-slate-400">内联子图编辑能力在当前版本以数据形式保存。</p>
                  </div>
                )}

                <div>
                  <Label className="text-xs font-medium text-slate-300">
                    输入映射（JSON：子图入参 = {"{{外层表达式}}"}）
                  </Label>
                  <textarea
                    value={safeStringify(data.input_mapping)}
                    onChange={(e) =>
                      updateNodeData(node.id, {
                        input_mapping: safeParseJSON(e.target.value, {}),
                      })
                    }
                    rows={4}
                    className="w-full mt-1.5 text-[11px] font-mono bg-slate-800 border border-slate-700 rounded p-2 text-slate-200"
                    spellCheck={false}
                  />
                </div>
                <div>
                  <Label className="text-xs font-medium text-slate-300">
                    输出映射（JSON：本节点字段 = 子图内路径）
                  </Label>
                  <textarea
                    value={safeStringify(data.output_mapping)}
                    onChange={(e) =>
                      updateNodeData(node.id, {
                        output_mapping: safeParseJSON(e.target.value, {}),
                      })
                    }
                    rows={4}
                    className="w-full mt-1.5 text-[11px] font-mono bg-slate-800 border border-slate-700 rounded p-2 text-slate-200"
                    spellCheck={false}
                  />
                  <p className="text-[10px] text-slate-500 mt-1">
                    留空时默认回传 {"{{ output: 子图终态 }}"}。
                  </p>
                </div>
              </div>
            )}

            {/* Parallel 并行节点 */}
            {nodeType === 'parallel' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">并发收敛策略</Label>
                  <Select
                    value={data.concurrency_policy || 'wait_all'}
                    onValueChange={(v: 'wait_all' | 'wait_first' | 'wait_n') =>
                      updateNodeData(node.id, { concurrency_policy: v })
                    }
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="wait_all">等待全部完成（wait_all）</SelectItem>
                      <SelectItem value="wait_first">等待首个完成（wait_first）</SelectItem>
                      <SelectItem value="wait_n">等待 N 个完成（wait_n）</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {data.concurrency_policy === 'wait_n' && (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">需要完成的分支数 N</Label>
                    <Input
                      type="number"
                      min={1}
                      value={data.wait_n_count ?? 1}
                      onChange={(e) =>
                        updateNodeData(node.id, { wait_n_count: Number(e.target.value) })
                      }
                      className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5"
                    />
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label className="text-xs font-medium text-slate-300">
                      分支（{data.branches?.length || 0}）
                    </Label>
                  </div>
                  <p className="text-[10px] text-slate-500">
                    分支入口节点为 parallel 各出边的目标节点；请在画布上从本节点拖出多条边，并为每条边设置 branch handle。
                  </p>
                  {(data.branches || []).map((b, i) => (
                    <div
                      key={b.id}
                      className="flex items-center gap-2 text-[11px] font-mono text-slate-300 bg-slate-800/60 border border-slate-700 rounded px-2 py-1.5"
                    >
                      <span className="text-fuchsia-400">#{i + 1}</span>
                      <span>{b.id}</span>
                    </div>
                  ))}
                </div>

                <div>
                  <Label className="text-xs font-medium text-slate-300">绑定 Join 节点 ID（可选）</Label>
                  <Input
                    value={data.join_for || ''}
                    onChange={(e) => updateNodeData(node.id, { join_for: e.target.value })}
                    className="h-8 text-sm font-mono bg-slate-800 border-slate-700 mt-1.5"
                    placeholder="留空则自动解析汇聚节点"
                  />
                </div>
              </div>
            )}

            {/* Join 汇聚节点 */}
            {nodeType === 'join' && (
              <div className="space-y-4">
                <div>
                  <Label className="text-xs font-medium text-slate-300">汇聚等待策略</Label>
                  <Select
                    value={data.join_policy || 'wait_all'}
                    onValueChange={(v: 'wait_all' | 'wait_first' | 'wait_n') =>
                      updateNodeData(node.id, {
                        join_policy: v,
                        wait_type: v === 'wait_all' ? 'wait_all' : 'wait_any',
                      })
                    }
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="wait_all">等待全部分支（wait_all）</SelectItem>
                      <SelectItem value="wait_first">首个成功即收敛（wait_first）</SelectItem>
                      <SelectItem value="wait_n">达到 N 个成功即收敛（wait_n）</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {data.join_policy === 'wait_n' && (
                  <div>
                    <Label className="text-xs font-medium text-slate-300">最少成功分支数</Label>
                    <Input
                      type="number"
                      min={1}
                      value={data.min_count ?? 1}
                      onChange={(e) =>
                        updateNodeData(node.id, { min_count: Number(e.target.value) })
                      }
                      className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5"
                    />
                  </div>
                )}

                <div>
                  <Label className="text-xs font-medium text-slate-300">多分支错误处理</Label>
                  <Select
                    value={data.on_multiple_errors || 'fail_run'}
                    onValueChange={(v: 'fail_run' | 'ignore' | 'partial') =>
                      updateNodeData(node.id, { on_multiple_errors: v })
                    }
                  >
                    <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700 mt-1.5">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="fail_run">任一失败即工作流失败</SelectItem>
                      <SelectItem value="ignore">忽略失败分支</SelectItem>
                      <SelectItem value="partial">允许部分成功</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}

            {/* Agent 调用节点 */}
            {nodeType === 'agent_call' && (
              <AgentCallConfig nodeId={node.id} data={data} updateNodeData={updateNodeData} />
            )}

            {/* 黑板节点 */}
            {nodeType === 'blackboard' && (
              <BlackboardConfig nodeId={node.id} data={data} updateNodeData={updateNodeData} />
            )}
          </TabsContent>

          {/* ========== 设置 Tab ========== */}
          <TabsContent value="settings" className="p-3 space-y-4 m-0">
            {/* 错误处理策略 */}
            {nodeType !== 'start' && nodeType !== 'end' && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Shield className="h-4 w-4 text-slate-400" />
                  <Label className="text-xs font-medium text-slate-300">错误处理策略</Label>
                </div>
                <Select
                  value={data.error_strategy || 'abort'}
                  onValueChange={(v: ErrorStrategy) => updateNodeData(node.id, { error_strategy: v })}
                >
                  <SelectTrigger className="h-8 text-sm bg-slate-800 border-slate-700">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="abort">中止（立即停止）</SelectItem>
                    <SelectItem value="retry">重试</SelectItem>
                    <SelectItem value="fallback">使用默认值</SelectItem>
                    <SelectItem value="fail_branch">错误分支</SelectItem>
                  </SelectContent>
                </Select>

                {data.error_strategy === 'retry' && (
                  <div className="space-y-2 pl-2 border-l-2 border-slate-700">
                    <div>
                      <Label className="text-[11px] text-slate-400">最大重试次数</Label>
                      <Input
                        type="number"
                        value={data.error_retry_count ?? 2}
                        onChange={(e) => updateNodeData(node.id, { error_retry_count: Number(e.target.value) })}
                        className="h-7 text-xs bg-slate-800 border-slate-700 mt-1"
                        min={0}
                      />
                    </div>
                    <div>
                      <Label className="text-[11px] text-slate-400">重试间隔 (ms)</Label>
                      <Input
                        type="number"
                        value={data.error_retry_interval ?? 1000}
                        onChange={(e) => updateNodeData(node.id, { error_retry_interval: Number(e.target.value) })}
                        className="h-7 text-xs bg-slate-800 border-slate-700 mt-1"
                        min={0}
                      />
                    </div>
                  </div>
                )}

                {data.error_strategy === 'fallback' && (
                  <div className="pl-2 border-l-2 border-slate-700">
                    <Label className="text-[11px] text-slate-400">默认值</Label>
                    <Input
                      value={data.error_fallback_value || ''}
                      onChange={(e) => updateNodeData(node.id, { error_fallback_value: e.target.value })}
                      className="h-7 text-xs font-mono bg-slate-800 border-slate-700 mt-1"
                      placeholder="fallback value"
                    />
                  </div>
                )}
              </div>
            )}

            <Separator />

            {/* 节点操作 */}
            <div className="space-y-2">
              <Label className="text-xs font-medium text-slate-300">节点操作</Label>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" size="sm" className="text-xs gap-1" onClick={handleDuplicate}>
                  <Copy className="h-3 w-3" /> 复制
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="text-xs gap-1"
                  onClick={() => toggleNodeDisabled(node.id)}
                >
                  {data.disabled ? <Ban className="h-3 w-3" /> : <Ban className="h-3 w-3" />}
                  {data.disabled ? '启用' : '禁用'}
                </Button>
              </div>
              <Button
                variant="destructive"
                size="sm"
                className="w-full text-xs gap-1 mt-2"
                onClick={handleDelete}
              >
                <Trash2 className="h-3 w-3" /> 删除节点
              </Button>
            </div>

            <Separator />

            {/* 节点信息 */}
            <div className="space-y-1.5 text-[10px] text-slate-500 font-mono bg-slate-800/30 p-2 rounded">
              <p>ID: {node.id}</p>
              <p>类型: {nodeType}</p>
              <p>位置: ({Math.round(node.position.x)}, {Math.round(node.position.y)})</p>
              {data._duration_ms && <p>耗时: {data._duration_ms}ms</p>}
            </div>
          </TabsContent>

          {/* ========== 备注 Tab ========== */}
          <TabsContent value="remark" className="p-3 m-0">
            <Label className="text-xs font-medium text-slate-300">备注</Label>
            <Textarea
              value={data.remark || ''}
              onChange={(e) => updateNodeData(node.id, { remark: e.target.value })}
              className="h-40 text-xs bg-slate-800 border-slate-700 mt-1.5 resize-none"
              placeholder="添加节点备注说明..."
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
