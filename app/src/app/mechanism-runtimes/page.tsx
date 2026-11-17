'use client';

import { useCallback, useEffect, useState } from 'react';
import { useCurrentUser } from '@/hooks/use-current-user';
import { canWrite, canWriteResource } from '@/lib/roles';
import { PlugZap, Plus, RefreshCw, Trash2, Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { toast } from 'sonner';
import { apiDelete, apiGet, apiPost, apiPut } from '@/lib/api';
import { AUTH_TYPE_OPTIONS } from '@/lib/runtime/types';

interface RuntimeRow {
  id: string;
  name: string;
  type: string;
  base_url: string;
  method?: string | null;
  path_template?: string | null;
  health_path?: string | null;
  auth_type?: string | null;
  auth_ref?: string | null;
  default_timeout_ms?: number | null;
  max_retries?: number | null;
  description?: string | null;
  enabled?: boolean;
  last_health_status?: string | null;
  last_error?: string | null;
  created_by?: string | null;
}

const emptyForm = {
  name: '',
  type: 'rest',
  base_url: '',
  method: 'POST',
  path_template: '/predict',
  health_path: '/health',
  health_method: 'GET',
  auth_type: 'none',
  auth_ref: '',
  default_timeout_ms: 5000,
  max_retries: 1,
  description: '',
};

export default function MechanismRuntimesPage() {
  const { user } = useCurrentUser();
  const canCreate = canWrite(user);
  const [rows, setRows] = useState<RuntimeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<RuntimeRow | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [submitting, setSubmitting] = useState(false);
  // 老数据可能存了 header 等解析器不支持的 auth_type：下拉里保留可读项并提示修改
  const knownAuthTypes = AUTH_TYPE_OPTIONS.map((o) => o.value);
  const legacyAuthType = form.auth_type && !knownAuthTypes.includes(form.auth_type) ? form.auth_type : null;

  const fetchRows = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<RuntimeRow[]>('/mechanism-runtimes');
      if (res.code === 0) setRows(res.data || []);
      else toast.error(res.msg || '加载运行服务失败');
    } catch (e) {
      toast.error('加载运行服务失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void fetchRows(); }, [fetchRows]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm);
    setOpen(true);
  };

  const openEdit = (row: RuntimeRow) => {
    setEditing(row);
    setForm({
      name: row.name,
      type: row.type,
      base_url: row.base_url,
      method: row.method || 'POST',
      path_template: row.path_template || '',
      health_path: row.health_path || '/health',
      health_method: 'GET',
      auth_type: row.auth_type || 'none',
      auth_ref: row.auth_ref || '',
      default_timeout_ms: row.default_timeout_ms ?? 5000,
      max_retries: row.max_retries ?? 1,
      description: row.description || '',
    });
    setOpen(true);
  };

  const handleSave = async () => {
    if (!form.name.trim() || !form.base_url.trim()) {
      toast.error('名称与 base_url 为必填项');
      return;
    }
    setSubmitting(true);
    try {
      const payload = {
        ...form,
        auth_ref: form.auth_ref.trim() || null,
        description: form.description.trim() || null,
      };
      const res = editing
        ? await apiPut<RuntimeRow>(`/mechanism-runtimes/${editing.id}`, payload)
        : await apiPost<RuntimeRow>('/mechanism-runtimes', payload);
      if (res.code === 0) {
        toast.success(editing ? '已更新' : '已登记');
        setOpen(false);
        void fetchRows();
      } else {
        toast.error(res.msg || '保存失败');
      }
    } catch (e) {
      toast.error('保存失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggle = async (row: RuntimeRow, enabled: boolean) => {
    try {
      const res = await apiPut<RuntimeRow>(`/mechanism-runtimes/${row.id}`, { enabled });
      if (res.code === 0) {
        setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, enabled } : r)));
        toast.success(enabled ? '已启用' : '已停用');
      } else toast.error(res.msg || '操作失败');
    } catch (e) {
      toast.error('操作失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleTest = async (row: RuntimeRow) => {
    try {
      const res = await apiPost<{ ok: boolean; latency_ms?: number; error_msg?: string }>(
        `/mechanism-runtimes/${row.id}/test`,
        { inputs: {}, params: {}, output_codes: [] },
      );
      if (res.code === 0) {
        if (res.data.ok) toast.success(`连接成功（${res.data.latency_ms ?? 0}ms）`);
        else toast.error(`连接失败：${res.data.error_msg || '未知错误'}`);
      } else toast.error(res.msg || '测试失败');
    } catch (e) {
      toast.error('测试失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleDelete = async (row: RuntimeRow) => {
    if (!window.confirm(`确认删除运行服务「${row.name}」？`)) return;
    try {
      const res = await apiDelete(`/mechanism-runtimes/${row.id}`);
      if (res.code === 0) {
        toast.success('已删除');
        void fetchRows();
      } else toast.error(res.msg || '删除失败');
    } catch (e) {
      toast.error('删除失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">运行服务登记</h1>
          <p className="text-xs text-slate-500 mt-1">
            登记外部计算服务（REST 已实现；gRPC 仅保留适配器注册位，调用返回 NOT_IMPLEMENTED）。密钥请使用 auth_ref 引用环境变量。
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void fetchRows()}>
            <RefreshCw className="h-4 w-4 mr-1" />刷新
          </Button>
          {canCreate && (
            <Button size="sm" onClick={openCreate}>
              <Plus className="h-4 w-4 mr-1" />登记服务
            </Button>
          )}
        </div>
      </div>

      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-sm flex items-center gap-2">
            <Server className="h-4 w-4 text-slate-400" />服务列表（{rows.length}）
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>名称</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>地址</TableHead>
                <TableHead>超时/重试</TableHead>
                <TableHead>认证</TableHead>
                <TableHead>状态</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow><TableCell colSpan={7} className="text-center text-slate-500 py-8">加载中…</TableCell></TableRow>
              ) : rows.length === 0 ? (
                <TableRow><TableCell colSpan={7} className="text-center text-slate-500 py-8">暂无运行服务</TableCell></TableRow>
              ) : rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    <div className="text-sm text-slate-200">{row.name}</div>
                    {row.description && <div className="text-[10px] text-slate-500">{row.description}</div>}
                  </TableCell>
                  <TableCell><Badge variant="outline">{row.type}</Badge></TableCell>
                  <TableCell className="font-mono text-[11px] text-slate-400">
                    {row.method || 'POST'} {row.base_url}{row.path_template || ''}
                    {row.health_path ? <div className="text-slate-600">health {row.health_path}</div> : null}
                  </TableCell>
                  <TableCell className="text-xs text-slate-400">
                    {row.default_timeout_ms ?? '-'}ms / {row.max_retries ?? 0} 次
                  </TableCell>
                  <TableCell className="text-xs text-slate-400">
                    {row.auth_type || 'none'}{row.auth_ref ? ` (${row.auth_ref})` : ''}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      {canWriteResource(user, row.created_by) ? (
                        <Switch checked={row.enabled !== false} onCheckedChange={(v) => void handleToggle(row, v)} />
                      ) : null}
                      <Badge variant={row.enabled === false ? 'secondary' : 'default'}>
                        {row.enabled === false ? '停用' : '启用'}
                      </Badge>
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-1">
                      {canCreate && (
                        <Button variant="ghost" size="sm" onClick={() => void handleTest(row)}>
                          <PlugZap className="h-3.5 w-3.5 mr-1" />测试
                        </Button>
                      )}
                      {canWriteResource(user, row.created_by) && (
                        <>
                          <Button variant="ghost" size="sm" onClick={() => openEdit(row)}>编辑</Button>
                          <Button variant="ghost" size="sm" onClick={() => void handleDelete(row)}>
                            <Trash2 className="h-3.5 w-3.5 text-red-400" />
                          </Button>
                        </>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-2xl bg-slate-900 border-slate-700">
          <DialogHeader>
            <DialogTitle className="text-slate-100">{editing ? '编辑运行服务' : '登记运行服务'}</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label className="text-xs text-slate-400">名称 *</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="bg-slate-800 border-slate-700" />
            </div>
            <div>
              <Label className="text-xs text-slate-400">类型</Label>
              <Select value={form.type} onValueChange={(v) => setForm({ ...form, type: v })}>
                <SelectTrigger className="bg-slate-800 border-slate-700"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="rest">REST</SelectItem>
                  <SelectItem value="grpc">gRPC（统一 Invoke）</SelectItem>
                </SelectContent>
              </Select>
              {form.type === 'grpc' && (
                <p className="mt-1 text-[10px] text-slate-500">
                  统一契约 runtime.v1.Runtime/Invoke（Struct 入参/出参）；base_url 用 grpc://host:port 或 grpcs://host:port；服务/方法可由版本 runtime_config.grpc_service 覆盖。
                </p>
              )}
            </div>
            <div className="col-span-2">
              <Label className="text-xs text-slate-400">base_url *</Label>
              <Input value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} placeholder={form.type === 'grpc' ? 'grpc://10.0.0.10:50051' : 'http://10.0.0.10:8000'} className="bg-slate-800 border-slate-700" />
            </div>
            <div>
              <Label className="text-xs text-slate-400">方法</Label>
              <Select value={form.method} onValueChange={(v) => setForm({ ...form, method: v })}>
                <SelectTrigger className="bg-slate-800 border-slate-700"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="POST">POST</SelectItem>
                  <SelectItem value="GET">GET</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs text-slate-400">路径模板</Label>
              <Input value={form.path_template} onChange={(e) => setForm({ ...form, path_template: e.target.value })} className="bg-slate-800 border-slate-700" />
            </div>
            <div>
              <Label className="text-xs text-slate-400">健康检查路径</Label>
              <Input value={form.health_path} onChange={(e) => setForm({ ...form, health_path: e.target.value })} className="bg-slate-800 border-slate-700" />
            </div>
            <div>
              <Label className="text-xs text-slate-400">超时 ms</Label>
              <Input type="number" value={form.default_timeout_ms} onChange={(e) => setForm({ ...form, default_timeout_ms: Number(e.target.value) })} className="bg-slate-800 border-slate-700" />
            </div>
            <div>
              <Label className="text-xs text-slate-400">重试次数</Label>
              <Input type="number" value={form.max_retries} onChange={(e) => setForm({ ...form, max_retries: Number(e.target.value) })} className="bg-slate-800 border-slate-700" />
            </div>
            <div>
              <Label className="text-xs text-slate-400">认证方式</Label>
              <Select value={form.auth_type} onValueChange={(v) => setForm({ ...form, auth_type: v })}>
                <SelectTrigger className="bg-slate-800 border-slate-700"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {AUTH_TYPE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value} disabled={opt.disabled}>
                      {opt.label}
                    </SelectItem>
                  ))}
                  {legacyAuthType ? (
                    <SelectItem value={legacyAuthType}>
                      {legacyAuthType}（旧配置，已不再支持）
                    </SelectItem>
                  ) : null}
                </SelectContent>
              </Select>
              {legacyAuthType ? (
                <p className="mt-1 text-[10px] text-amber-400">
                  当前认证方式「{legacyAuthType}」解析器不支持（会返回 AUTH_UNSUPPORTED），请改为 Bearer/Basic/API Key/无 后保存。
                </p>
              ) : null}
            </div>
            <div>
              <Label className="text-xs text-slate-400">auth_ref（env:NAME）</Label>
              <Input value={form.auth_ref} onChange={(e) => setForm({ ...form, auth_ref: e.target.value })} placeholder="env:MOCK_RUNTIME_TOKEN" className="bg-slate-800 border-slate-700" />
            </div>
            <div className="col-span-2">
              <Label className="text-xs text-slate-400">描述</Label>
              <Textarea value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} className="bg-slate-800 border-slate-700" rows={2} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>取消</Button>
            <Button onClick={() => void handleSave()} disabled={submitting}>{submitting ? '保存中…' : '保存'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
