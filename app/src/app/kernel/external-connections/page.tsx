'use client';

import { useCallback, useEffect, useState } from 'react';
import { useCurrentUser } from '@/hooks/use-current-user';
import { canWrite } from '@/lib/roles';
import { Activity, Pencil, PlugZap, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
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

type Protocol = 'http' | 'modbus-tcp' | 'postgres';

interface ConnectionRow {
  id: string;
  key: string;
  protocol: Protocol;
  config: Record<string, unknown>;
  credential_ref: string | null;
  credential_status: 'none' | 'env' | 'secret' | 'vault' | 'kms' | 'invalid';
  description: string | null;
  enabled: boolean;
  last_test_at: string | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  last_test_latency_ms: number | null;
  failure_count: number;
  circuit_open_until: string | null;
  circuit_open: boolean;
}

const PROTOCOL_LABEL: Record<Protocol, string> = {
  http: 'HTTP',
  'modbus-tcp': 'Modbus TCP',
  postgres: 'PostgreSQL',
};

const CREDENTIAL_LABEL: Record<ConnectionRow['credential_status'], string> = {
  none: '未配置',
  env: 'env: 引用',
  secret: 'secret: 引用',
  vault: 'vault: 引用',
  kms: 'kms: 引用',
  invalid: '引用非法',
};

const emptyForm = {
  key: '',
  protocol: 'http' as Protocol,
  description: '',
  credential_ref: '',
  enabled: true,
  base_url: '',
  health_path: '',
  allow_private_host: false,
  host: '',
  port: 502,
  unit_id: 1,
  database: '',
  user: '',
  ssl: false,
};

interface FormState {
  key: string;
  protocol: Protocol;
  description: string;
  credential_ref: string;
  enabled: boolean;
  base_url: string;
  health_path: string;
  allow_private_host: boolean;
  host: string;
  port: number;
  unit_id: number;
  database: string;
  user: string;
  ssl: boolean;
}

function endpointOf(row: ConnectionRow): string {
  const c = row.config ?? {};
  if (row.protocol === 'http') return String(c.base_url ?? '未配置 base_url');
  const host = String(c.host ?? '未配置 host');
  const port = String(c.port ?? (row.protocol === 'modbus-tcp' ? 502 : 5432));
  if (row.protocol === 'postgres') {
    const db = c.database ? `/${String(c.database)}` : '';
    return `${host}:${port}${db}`;
  }
  return `${host}:${port}`;
}

function buildConfig(form: FormState): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (form.protocol === 'http') {
    config.base_url = form.base_url.trim();
    if (form.health_path.trim()) config.health_path = form.health_path.trim();
    if (form.allow_private_host) config.allow_private_host = true;
  } else if (form.protocol === 'modbus-tcp') {
    config.host = form.host.trim();
    config.port = Number(form.port) || 502;
    config.unit_id = Number(form.unit_id) || 1;
  } else {
    config.host = form.host.trim();
    config.port = Number(form.port) || 5432;
    if (form.database.trim()) config.database = form.database.trim();
    if (form.user.trim()) config.user = form.user.trim();
    if (form.ssl) config.ssl = true;
  }
  return config;
}

export default function ExternalConnectionsPage() {
  const { user } = useCurrentUser();
  const canEdit = canWrite(user);
  const [rows, setRows] = useState<ConnectionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ConnectionRow | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [submitting, setSubmitting] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);

  const fetchRows = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<{ items: ConnectionRow[] }>('/kernel/external-connections');
      if (res.code === 0) setRows(res.data?.items ?? []);
      else toast.error(res.msg || '加载外部连接失败');
    } catch (e) {
      toast.error('加载外部连接失败：' + (e instanceof Error ? e.message : String(e)));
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

  const openEdit = (row: ConnectionRow) => {
    const c = row.config ?? {};
    setEditing(row);
    setForm({
      key: row.key,
      protocol: row.protocol,
      description: row.description ?? '',
      credential_ref: row.credential_ref ?? '',
      enabled: row.enabled,
      base_url: typeof c.base_url === 'string' ? c.base_url : '',
      health_path: typeof c.health_path === 'string' ? c.health_path : '',
      allow_private_host: c.allow_private_host === true,
      host: typeof c.host === 'string' ? c.host : '',
      port: Number(c.port ?? (row.protocol === 'modbus-tcp' ? 502 : 5432)),
      unit_id: Number(c.unit_id ?? 1),
      database: typeof c.database === 'string' ? c.database : '',
      user: typeof c.user === 'string' ? c.user : '',
      ssl: c.ssl === true,
    });
    setOpen(true);
  };

  const handleProtocolChange = (value: string) => {
    const protocol = value as Protocol;
    setForm((prev) => ({
      ...prev,
      protocol,
      port: protocol === 'modbus-tcp' ? 502 : protocol === 'postgres' ? 5432 : prev.port,
    }));
  };

  const handleSave = async () => {
    if (!form.key.trim()) {
      toast.error('连接 key 必填');
      return;
    }
    if (form.credential_ref.trim() && !/^(env|secret|vault|kms):/.test(form.credential_ref.trim())) {
      toast.error('凭据只能填引用：secret:KEY 或 env:NAME');
      return;
    }
    const payload = {
      key: form.key.trim(),
      protocol: form.protocol,
      description: form.description.trim() || null,
      credential_ref: form.credential_ref.trim() || null,
      enabled: form.enabled,
      config: buildConfig(form),
    };
    setSubmitting(true);
    try {
      const res = editing
        ? await apiPut<{ item: ConnectionRow }>(`/kernel/external-connections/${editing.id}`, payload)
        : await apiPost<{ item: ConnectionRow }>('/kernel/external-connections', payload);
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

  const handleToggle = async (row: ConnectionRow) => {
    try {
      const res = await apiPut(`/kernel/external-connections/${row.id}`, { enabled: !row.enabled });
      if (res.code === 0) {
        setRows((prev) => prev.map((item) => (item.id === row.id ? { ...item, enabled: !row.enabled } : item)));
        toast.success(row.enabled ? '已停用' : '已启用');
      } else {
        toast.error(res.msg || '操作失败');
      }
    } catch (e) {
      toast.error('操作失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleTest = async (row: ConnectionRow) => {
    setTestingId(row.id);
    try {
      const res = await apiPost<{
        ok: boolean;
        protocol: Protocol;
        latency_ms: number;
        detail: string;
        error_code?: string;
        circuit_open: boolean;
      }>(`/kernel/external-connections/${row.id}/test`, {});
      if (res.code === 0 && res.data) {
        const data = res.data;
        if (data.ok) toast.success(`连接正常（${data.latency_ms} ms）`);
        else toast.error(`连接失败：${data.detail || data.error_code || '未知错误'}`);
        void fetchRows();
      } else {
        toast.error(res.msg || '测试失败');
      }
    } catch (e) {
      toast.error('测试失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setTestingId(null);
    }
  };

  const handleDelete = async (row: ConnectionRow) => {
    if (!window.confirm(`确认删除外部连接「${row.key}」？`)) return;
    try {
      const res = await apiDelete(`/kernel/external-connections/${row.id}`);
      if (res.code === 0) {
        toast.success('已删除');
        void fetchRows();
      } else {
        toast.error(res.msg || '删除失败');
      }
    } catch (e) {
      toast.error('删除失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  return (
    <div className="space-y-6 p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <PlugZap className="h-6 w-6" /> 外部连接登记
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            统一登记 HTTP / Modbus TCP / PostgreSQL 连接，按租户隔离。凭据只保存 secret:/env: 引用，
            运行期由 SecretBroker 解析；失败会累计熔断并写入死信。
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => void fetchRows()} disabled={loading}>
            <RefreshCw className="mr-1 h-4 w-4" /> 刷新
          </Button>
          {canEdit && (
            <Button size="sm" onClick={openCreate}>
              <Plus className="mr-1 h-4 w-4" /> 新增连接
            </Button>
          )}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">连接列表</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>连接</TableHead>
                <TableHead>协议</TableHead>
                <TableHead>端点</TableHead>
                <TableHead>凭据引用</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>最近测试</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                    {loading ? '加载中…' : '暂无外部连接'}
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>
                      <div className="font-medium">{row.key}</div>
                      {row.description ? (
                        <div className="text-xs text-muted-foreground">{row.description}</div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{PROTOCOL_LABEL[row.protocol] ?? row.protocol}</Badge>
                    </TableCell>
                    <TableCell className="max-w-[240px] truncate font-mono text-xs" title={endpointOf(row)}>
                      {endpointOf(row)}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant="outline"
                        className={
                          row.credential_status === 'invalid'
                            ? 'border-rose-500/40 text-rose-300'
                            : row.credential_status === 'none'
                              ? 'border-slate-500/50 text-slate-400'
                              : 'border-emerald-500/40 text-emerald-300'
                        }
                      >
                        {CREDENTIAL_LABEL[row.credential_status]}
                      </Badge>
                      {row.credential_ref ? (
                        <div className="mt-1 max-w-[180px] truncate font-mono text-[11px] text-muted-foreground" title={row.credential_ref}>
                          {row.credential_ref}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        <Badge variant="outline" className={row.enabled ? 'border-emerald-500/40 text-emerald-300' : 'border-slate-500/50 text-slate-400'}>
                          {row.enabled ? '启用' : '停用'}
                        </Badge>
                        {row.circuit_open ? (
                          <Badge variant="outline" className="border-amber-500/40 text-amber-300">
                            熔断中
                          </Badge>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      {row.last_test_at ? (
                        <div className="text-xs">
                          <span className={row.last_test_ok ? 'text-emerald-400' : 'text-rose-400'}>
                            {row.last_test_ok ? '通过' : '失败'}
                          </span>
                          {row.last_test_latency_ms !== null ? ` · ${row.last_test_latency_ms} ms` : ''}
                          {!row.last_test_ok && row.last_test_error ? (
                            <div className="max-w-[200px] truncate text-muted-foreground" title={row.last_test_error}>
                              {row.last_test_error}
                            </div>
                          ) : null}
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">未测试</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={!canEdit || testingId === row.id}
                          onClick={() => void handleTest(row)}
                        >
                          <Activity className="mr-1 h-3.5 w-3.5" />
                          {testingId === row.id ? '测试中' : '测试'}
                        </Button>
                        {canEdit && (
                          <Button size="sm" variant="outline" onClick={() => openEdit(row)}>
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                        )}
                        {canEdit && (
                          <Button size="sm" variant="outline" onClick={() => void handleToggle(row)}>
                            {row.enabled ? '停用' : '启用'}
                          </Button>
                        )}
                        {canEdit && (
                          <Button size="sm" variant="outline" onClick={() => void handleDelete(row)}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing ? '编辑外部连接' : '新增外部连接'}</DialogTitle>
          </DialogHeader>

          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>连接 key</Label>
                <Input
                  value={form.key}
                  onChange={(e) => setForm({ ...form, key: e.target.value })}
                  placeholder="mes.production"
                />
              </div>
              <div className="space-y-1">
                <Label>协议</Label>
                <Select value={form.protocol} onValueChange={handleProtocolChange}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="http">HTTP</SelectItem>
                    <SelectItem value="modbus-tcp">Modbus TCP</SelectItem>
                    <SelectItem value="postgres">PostgreSQL</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1">
              <Label>描述</Label>
              <Textarea
                rows={2}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="用途、负责人等（不要填密钥）"
              />
            </div>

            <div className="space-y-1">
              <Label>凭据引用</Label>
              <Input
                value={form.credential_ref}
                onChange={(e) => setForm({ ...form, credential_ref: e.target.value })}
                placeholder="secret:MES_TOKEN 或 env:MES_TOKEN"
              />
              <p className="text-xs text-muted-foreground">
                只接受引用，明文不会落库；secret: 由 SecretBroker 解析，env: 从进程环境读取。
              </p>
            </div>

            {form.protocol === 'http' && (
              <>
                <div className="space-y-1">
                  <Label>Base URL</Label>
                  <Input
                    value={form.base_url}
                    onChange={(e) => setForm({ ...form, base_url: e.target.value })}
                    placeholder="https://mes.example.com"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label>健康检查路径</Label>
                    <Input
                      value={form.health_path}
                      onChange={(e) => setForm({ ...form, health_path: e.target.value })}
                      placeholder="/health"
                    />
                  </div>
                  <label className="flex items-end gap-2 pb-2 text-sm">
                    <input
                      type="checkbox"
                      checked={form.allow_private_host}
                      onChange={(e) => setForm({ ...form, allow_private_host: e.target.checked })}
                    />
                    允许私网地址
                  </label>
                </div>
              </>
            )}

            {form.protocol === 'modbus-tcp' && (
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2 space-y-1">
                  <Label>Host</Label>
                  <Input
                    value={form.host}
                    onChange={(e) => setForm({ ...form, host: e.target.value })}
                    placeholder="10.0.0.10"
                  />
                </div>
                <div className="space-y-1">
                  <Label>Port</Label>
                  <Input
                    type="number"
                    value={form.port}
                    onChange={(e) => setForm({ ...form, port: Number(e.target.value) })}
                  />
                </div>
                <div className="space-y-1">
                  <Label>Unit ID</Label>
                  <Input
                    type="number"
                    value={form.unit_id}
                    onChange={(e) => setForm({ ...form, unit_id: Number(e.target.value) })}
                  />
                </div>
              </div>
            )}

            {form.protocol === 'postgres' && (
              <>
                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2 space-y-1">
                    <Label>Host</Label>
                    <Input
                      value={form.host}
                      onChange={(e) => setForm({ ...form, host: e.target.value })}
                      placeholder="db.example.com"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>Port</Label>
                    <Input
                      type="number"
                      value={form.port}
                      onChange={(e) => setForm({ ...form, port: Number(e.target.value) })}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label>数据库</Label>
                    <Input
                      value={form.database}
                      onChange={(e) => setForm({ ...form, database: e.target.value })}
                      placeholder="mes"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>用户名</Label>
                    <Input
                      value={form.user}
                      onChange={(e) => setForm({ ...form, user: e.target.value })}
                      placeholder="readonly_user"
                    />
                  </div>
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={form.ssl}
                    onChange={(e) => setForm({ ...form, ssl: e.target.checked })}
                  />
                  启用 TLS（拒绝自签名证书）
                </label>
                <p className="text-xs text-muted-foreground">
                  密码请放在凭据引用里；也可让 credential_ref 指向完整 conninfo（postgres://...）。
                </p>
              </>
            )}

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              登记后立即启用
            </label>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>取消</Button>
            <Button onClick={() => void handleSave()} disabled={submitting}>
              {submitting ? '保存中…' : '保存'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
