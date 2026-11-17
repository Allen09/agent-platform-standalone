'use client';

import { useCallback, useEffect, useState } from 'react';
import { useCurrentUser } from '@/hooks/use-current-user';
import { canWrite, canWriteResource } from '@/lib/roles';
import { Database, PlugZap, Plus, RefreshCw, Trash2 } from 'lucide-react';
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
import { DATA_SOURCE_STATUS_META, normalizeDataSourceHealthStatus } from '@/lib/data-source-status';

interface DataSourceRow {
  id: string;
  name: string;
  provider: string;
  description?: string | null;
  base_url?: string | null;
  method?: string | null;
  path_template?: string | null;
  auth_type?: string | null;
  auth_ref?: string | null;
  timeout_ms?: number | null;
  max_retries?: number | null;
  field_mapping?: Record<string, string> | null;
  enabled?: boolean;
  status?: string | null;
  last_error?: string | null;
  last_checked_at?: string | null;
  created_by?: string | null;
}

const STATUS_TONE_CLASS: Record<'success' | 'danger' | 'neutral' | 'muted', string> = {
  success: 'border-emerald-500/40 text-emerald-300',
  danger: 'border-rose-500/40 text-rose-300',
  neutral: 'border-slate-500/50 text-slate-400',
  muted: 'border-slate-600/50 text-slate-500',
};

/** 健康状态徽标：not_applicable（不适用）用中性灰，不套用故障红色 */
function DataSourceStatusBadge({ status, lastError }: { status?: string | null; lastError?: string | null }) {
  const meta = DATA_SOURCE_STATUS_META[normalizeDataSourceHealthStatus(status)];
  return (
    <Badge variant="outline" className={STATUS_TONE_CLASS[meta.tone]} title={lastError || undefined}>
      {meta.label}
    </Badge>
  );
}

const emptyForm = {
  name: '',
  provider: 'manual',
  description: '',
  base_url: '',
  method: 'GET',
  path_template: '',
  auth_type: 'none',
  auth_ref: '',
  timeout_ms: 5000,
  max_retries: 0,
  field_mapping_text: '{}',
};

/** 不发起网络请求的 provider：网络类字段对其无意义（显示但置灰） */
function isNoNetworkProvider(provider: string): boolean {
  return provider === 'manual' || provider === 'workflow';
}

const NO_NETWORK_HINT = '该类型不发起网络请求，以下网络配置不生效。';

export default function MechanismDataSourcesPage() {
  const { user } = useCurrentUser();
  const canCreate = canWrite(user);
  const [rows, setRows] = useState<DataSourceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<DataSourceRow | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [submitting, setSubmitting] = useState(false);

  const fetchRows = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<DataSourceRow[]>('/mechanism-data-sources');
      if (res.code === 0) setRows(res.data || []);
      else toast.error(res.msg || '加载数据源失败');
    } catch (e) {
      toast.error('加载数据源失败：' + (e instanceof Error ? e.message : String(e)));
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

  const openEdit = (row: DataSourceRow) => {
    setEditing(row);
    // 非网络 provider 的网络字段统一清空（不展示历史残留，避免“填了却不生效”的误解）
    const noNet = isNoNetworkProvider(row.provider);
    setForm({
      name: row.name,
      provider: row.provider,
      description: row.description || '',
      base_url: noNet ? '' : row.base_url || '',
      method: noNet ? 'GET' : row.method || 'GET',
      path_template: noNet ? '' : row.path_template || '',
      auth_type: noNet ? 'none' : row.auth_type || 'none',
      auth_ref: noNet ? '' : row.auth_ref || '',
      timeout_ms: noNet ? 5000 : (row.timeout_ms ?? 5000),
      max_retries: noNet ? 0 : (row.max_retries ?? 0),
      field_mapping_text: row.provider === 'manual' ? '{}' : JSON.stringify(row.field_mapping ?? {}, null, 2),
    });
    setOpen(true);
  };

  /** 切换 provider：manual/workflow 时清空网络类已填值（选择“清空”策略并保持一致） */
  const handleProviderChange = (v: string) => {
    if (isNoNetworkProvider(v)) {
      setForm({
        ...form,
        provider: v,
        base_url: '',
        method: 'GET',
        path_template: '',
        auth_type: 'none',
        auth_ref: '',
        timeout_ms: 5000,
        max_retries: 0,
        field_mapping_text: v === 'manual' ? '{}' : form.field_mapping_text,
      });
      return;
    }
    setForm({ ...form, provider: v });
  };

  const handleSave = async () => {
    if (!form.name.trim()) {
      toast.error('数据源名称必填');
      return;
    }
    let parsedMapping: unknown = {};
    try {
      parsedMapping = JSON.parse(form.field_mapping_text || '{}');
    } catch {
      toast.error('字段映射必须是合法 JSON');
      return;
    }
    // http / workflow 需要「变量编码 → 路径」的字符串对象；manual 不使用映射，保持原行为
    if (form.provider !== 'manual') {
      if (!parsedMapping || typeof parsedMapping !== 'object' || Array.isArray(parsedMapping)) {
        toast.error('字段映射必须是「变量编码 → 路径」的 JSON 对象');
        return;
      }
      for (const [key, value] of Object.entries(parsedMapping as Record<string, unknown>)) {
        if (!key.trim() || typeof value !== 'string' || !value.trim()) {
          toast.error(`字段映射条目非法：${key || '（空键）'}`);
          return;
        }
      }
    }
    const fieldMapping = parsedMapping as Record<string, string>;
    setSubmitting(true);
    try {
      const payload = {
        name: form.name.trim(),
        provider: form.provider,
        description: form.description.trim() || null,
        base_url: form.base_url.trim() || null,
        method: form.method,
        path_template: form.path_template.trim() || null,
        auth_type: form.auth_type,
        auth_ref: form.auth_ref.trim() || null,
        timeout_ms: form.timeout_ms,
        max_retries: form.max_retries,
        field_mapping: fieldMapping,
      };
      const res = editing
        ? await apiPut<DataSourceRow>(`/mechanism-data-sources/${editing.id}`, payload)
        : await apiPost<DataSourceRow>('/mechanism-data-sources', payload);
      if (res.code === 0) {
        toast.success(editing ? '已更新' : '已登记');
        setOpen(false);
        void fetchRows();
      } else toast.error(res.msg || '保存失败');
    } catch (e) {
      toast.error('保存失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggle = async (row: DataSourceRow, enabled: boolean) => {
    try {
      const res = await apiPut<DataSourceRow>(`/mechanism-data-sources/${row.id}`, { enabled });
      if (res.code === 0) {
        setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, enabled } : r)));
        toast.success(enabled ? '已启用' : '已停用');
      } else toast.error(res.msg || '操作失败');
    } catch (e) {
      toast.error('操作失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleTest = async (row: DataSourceRow) => {
    try {
      const res = await apiPost<{
        ok: boolean;
        status?: string;
        error_code?: string;
        error?: string;
        error_msg?: string;
        values?: unknown;
      }>(`/mechanism-data-sources/${row.id}/test`, { values: {}, query: {} });
      if (res.code === 0) {
        const data = res.data;
        if (data.status) {
          setRows((prev) =>
            prev.map((r) =>
              r.id === row.id
                ? { ...r, status: data.status, last_error: data.ok ? null : (data.error || data.error_msg || null) }
                : r,
            ),
          );
        }
        if (data.ok) {
          toast.success('连接成功');
        } else if (data.error_code === 'NO_NETWORK_PROVIDER') {
          // manual / workflow 不发起网络请求：给出明确说明，不伪造连通性
          toast.info(data.error || data.error_msg || '该类型不发起网络请求，请改在模型试算或工作流节点中验证');
        } else {
          toast.error(`连接失败：${data.error_code || ''} ${data.error || data.error_msg || ''}`.trim());
        }
      } else toast.error(res.msg || '测试失败');
    } catch (e) {
      toast.error('测试失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleDelete = async (row: DataSourceRow) => {
    if (!window.confirm(`确认删除数据源「${row.name}」？`)) return;
    try {
      const res = await apiDelete(`/mechanism-data-sources/${row.id}`);
      if (res.code === 0) { toast.success('已删除'); void fetchRows(); }
      else toast.error(res.msg || '删除失败');
    } catch (e) {
      toast.error('删除失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const noNet = isNoNetworkProvider(form.provider);

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">数据源管理</h1>
          <p className="text-xs text-slate-500 mt-1">
            可插拔 provider：manual / workflow / http（已实现）；mes_l1 / realtime_db 仅保留注册位（NOT_IMPLEMENTED）。
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void fetchRows()}>
            <RefreshCw className="h-4 w-4 mr-1" />刷新
          </Button>
          {canCreate && (
            <Button size="sm" onClick={openCreate}><Plus className="h-4 w-4 mr-1" />登记数据源</Button>
          )}
        </div>
      </div>

      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-sm flex items-center gap-2">
            <Database className="h-4 w-4 text-slate-400" />数据源列表（{rows.length}）
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>名称</TableHead>
                <TableHead>provider</TableHead>
                <TableHead>地址/映射</TableHead>
                <TableHead>超时</TableHead>
                <TableHead>认证</TableHead>
                <TableHead>状态</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow><TableCell colSpan={7} className="text-center text-slate-500 py-8">加载中…</TableCell></TableRow>
              ) : rows.length === 0 ? (
                <TableRow><TableCell colSpan={7} className="text-center text-slate-500 py-8">暂无数据源</TableCell></TableRow>
              ) : rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    <div className="text-sm text-slate-200">{row.name}</div>
                    {row.description && <div className="text-[10px] text-slate-500">{row.description}</div>}
                  </TableCell>
                  <TableCell><Badge variant="outline">{row.provider}</Badge></TableCell>
                  <TableCell className="font-mono text-[11px] text-slate-400">
                    {row.base_url ? `${row.method || 'GET'} ${row.base_url}${row.path_template || ''}` : '-'}
                    {row.field_mapping && Object.keys(row.field_mapping).length > 0 ? (
                      <div className="text-slate-600">映射 {Object.keys(row.field_mapping).length} 项</div>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-xs text-slate-400">{row.timeout_ms ?? '-'}ms</TableCell>
                  <TableCell className="text-xs text-slate-400">
                    {row.auth_type || 'none'}{row.auth_ref ? ` (${row.auth_ref})` : ''}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      {canWriteResource(user, row.created_by) ? (
                        <Switch checked={row.enabled !== false} onCheckedChange={(v) => void handleToggle(row, v)} />
                      ) : null}
                      <Badge variant={row.enabled === false ? 'secondary' : 'default'}>{row.enabled === false ? '停用' : '启用'}</Badge>
                      <DataSourceStatusBadge status={row.status} lastError={row.last_error} />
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
          <DialogHeader><DialogTitle className="text-slate-100">{editing ? '编辑数据源' : '登记数据源'}</DialogTitle></DialogHeader>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label className="text-xs text-slate-400">名称 *</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="bg-slate-800 border-slate-700" />
            </div>
            <div>
              <Label className="text-xs text-slate-400">provider</Label>
              <Select value={form.provider} onValueChange={handleProviderChange}>
                <SelectTrigger className="bg-slate-800 border-slate-700"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="manual">manual</SelectItem>
                  <SelectItem value="workflow">workflow</SelectItem>
                  <SelectItem value="http">http</SelectItem>
                  <SelectItem value="mes_l1">mes_l1（未实现）</SelectItem>
                  <SelectItem value="realtime_db">realtime_db（未实现）</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {noNet && (
              <div className="col-span-2 rounded border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-300">
                {NO_NETWORK_HINT}
              </div>
            )}
            <div className="col-span-2">
              <Label className="text-xs text-slate-400">base_url</Label>
              <Input
                value={form.base_url}
                onChange={(e) => setForm({ ...form, base_url: e.target.value })}
                placeholder={noNet ? '该类型不适用' : 'http://10.0.0.20:8080'}
                disabled={noNet}
                className="bg-slate-800 border-slate-700 disabled:opacity-50 disabled:text-slate-500 disabled:cursor-not-allowed"
              />
            </div>
            <div>
              <Label className="text-xs text-slate-400">方法</Label>
              <Select value={form.method} onValueChange={(v) => setForm({ ...form, method: v })} disabled={noNet}>
                <SelectTrigger className="bg-slate-800 border-slate-700 disabled:opacity-50 disabled:cursor-not-allowed"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="GET">GET</SelectItem><SelectItem value="POST">POST</SelectItem></SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs text-slate-400">路径模板</Label>
              <Input
                value={form.path_template}
                onChange={(e) => setForm({ ...form, path_template: e.target.value })}
                disabled={noNet}
                className="bg-slate-800 border-slate-700 disabled:opacity-50 disabled:text-slate-500 disabled:cursor-not-allowed"
              />
            </div>
            <div>
              <Label className="text-xs text-slate-400">超时 ms</Label>
              <Input
                type="number"
                value={form.timeout_ms}
                onChange={(e) => setForm({ ...form, timeout_ms: Number(e.target.value) })}
                disabled={noNet}
                className="bg-slate-800 border-slate-700 disabled:opacity-50 disabled:text-slate-500 disabled:cursor-not-allowed"
              />
            </div>
            <div>
              <Label className="text-xs text-slate-400">重试次数</Label>
              <Input
                type="number"
                value={form.max_retries}
                onChange={(e) => setForm({ ...form, max_retries: Number(e.target.value) })}
                disabled={noNet}
                className="bg-slate-800 border-slate-700 disabled:opacity-50 disabled:text-slate-500 disabled:cursor-not-allowed"
              />
            </div>
            <div>
              <Label className="text-xs text-slate-400">认证方式</Label>
              <Select value={form.auth_type} onValueChange={(v) => setForm({ ...form, auth_type: v })} disabled={noNet}>
                <SelectTrigger className="bg-slate-800 border-slate-700 disabled:opacity-50 disabled:cursor-not-allowed"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">无</SelectItem>
                  <SelectItem value="bearer">Bearer</SelectItem>
                  <SelectItem value="header">Header</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs text-slate-400">auth_ref（env:NAME）</Label>
              <Input
                value={form.auth_ref}
                onChange={(e) => setForm({ ...form, auth_ref: e.target.value })}
                placeholder={noNet ? '该类型不适用' : 'env:DATA_SOURCE_TOKEN'}
                disabled={noNet}
                className="bg-slate-800 border-slate-700 disabled:opacity-50 disabled:text-slate-500 disabled:cursor-not-allowed"
              />
            </div>
            {(form.provider === 'http' || form.provider === 'workflow') && (
              <div className="col-span-2">
                <Label className="text-xs text-slate-400">
                  {form.provider === 'http'
                    ? '字段映射（JSON：变量编码 → 响应体点路径）'
                    : '字段映射（JSON：变量编码 → 节点上下文路径）'}
                </Label>
                <Textarea
                  value={form.field_mapping_text}
                  onChange={(e) => setForm({ ...form, field_mapping_text: e.target.value })}
                  placeholder={
                    form.provider === 'http'
                      ? '{"temperature": "data.T_in"}'
                      : '{"temperature": "start_1.temperature"}'
                  }
                  className="bg-slate-800 border-slate-700 font-mono text-xs"
                  rows={4}
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  {form.provider === 'http'
                    ? '从响应体按点路径取值，如 data.T_in。'
                    : '从工作流节点上下文按路径取值，如 start_1.temperature；不配置则按变量编码同名取值。'}
                </p>
              </div>
            )}
            {form.provider === 'manual' && (
              <div className="col-span-2 text-xs text-slate-500">
                manual 不使用字段映射，变量值由调用方或试算面板的「数据源自带值」提供。
              </div>
            )}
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
