'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useCurrentUser } from '@/hooks/use-current-user';
import { canWrite, canWriteResource } from '@/lib/roles';
import { Plus, Search, RefreshCw, Trash2, ArrowRight, Gauge } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from 'sonner';
import { apiGet, apiPost, apiDelete } from '@/lib/api';

interface MechanismModelRow {
  id: string;
  code: string;
  name: string;
  process_code: string;
  process_name?: string | null;
  line_id?: string | null;
  line_name?: string | null;
  kind?: string;
  mechanism_type: string;
  status: string;
  enabled: boolean;
  latest_version: number;
  published_version?: number | null;
  gray_version?: number | null;
  owner_id?: string | null;
  owner_name?: string | null;
  tags: string[];
  updated_at: string;
}

interface ProcessRow {
  id: string;
  code: string;
  name: string;
}

interface LineRow {
  id: string;
  code: string;
  name: string;
  process_code: string;
}

const typeLabels: Record<string, string> = {
  physical: '物理机理',
  empirical: '经验模型',
  data_driven: '数据驱动',
  hybrid: '混合模型',
};

const statusLabels: Record<string, string> = {
  draft: '草稿',
  validated: '已校验',
  published: '已发布',
  offline: '已下架',
};

function statusClass(status: string): string {
  switch (status) {
    case 'published':
      return 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
    case 'validated':
      return 'bg-blue-500/10 text-blue-400 border-blue-500/20';
    case 'offline':
      return 'bg-slate-500/10 text-slate-400 border-slate-500/20';
    default:
      return 'bg-amber-500/10 text-amber-400 border-amber-500/20';
  }
}

const emptyForm = {
  code: '',
  name: '',
  process_code: '',
  line_id: '',
  kind: 'mechanism',
  mechanism_type: 'physical',
  description: '',
};

export default function MechanismModelsPage() {
  const router = useRouter();
  const { user } = useCurrentUser();
  const canCreate = canWrite(user);
  const [models, setModels] = useState<MechanismModelRow[]>([]);
  const [processes, setProcesses] = useState<ProcessRow[]>([]);
  const [lines, setLines] = useState<LineRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [submitting, setSubmitting] = useState(false);

  const fetchModels = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<{ list: MechanismModelRow[]; total: number }>('/mechanism-models', {
        keyword: keyword || undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
        page_size: 100,
      });
      if (res.code === 0) setModels(res.data.list || []);
      else toast.error(res.msg || '加载机理模型失败');
    } catch (e) {
      toast.error('加载机理模型失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  }, [keyword, statusFilter]);

  useEffect(() => {
    void fetchModels();
  }, [fetchModels]);

  useEffect(() => {
    apiGet<ProcessRow[]>('/steel/processes')
      .then((res) => {
        if (res.code === 0) setProcesses(res.data || []);
      })
      .catch(() => {});
    apiGet<LineRow[]>('/steel/lines')
      .then((res) => {
        if (res.code === 0) setLines(res.data || []);
      })
      .catch(() => {});
  }, []);

  const grouped = useMemo(() => {
    const map = new Map<string, { name: string; items: MechanismModelRow[] }>();
    for (const m of models) {
      const key = m.process_code || 'unknown';
      if (!map.has(key)) {
        map.set(key, { name: m.process_name || key, items: [] });
      }
      map.get(key)!.items.push(m);
    }
    return Array.from(map.entries());
  }, [models]);

  const formLines = useMemo(
    () => lines.filter((l) => !form.process_code || l.process_code === form.process_code),
    [lines, form.process_code],
  );

  const handleCreate = async () => {
    if (!form.code.trim() || !form.name.trim() || !form.process_code) {
      toast.error('模型编号、名称、工序为必填项');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiPost<MechanismModelRow>('/mechanism-models', {
        code: form.code.trim(),
        name: form.name.trim(),
        process_code: form.process_code,
        line_id: form.line_id || null,
        kind: form.kind,
        mechanism_type: form.mechanism_type,
        description: form.description || undefined,
      });
      if (res.code === 0) {
        toast.success('创建成功');
        setCreateOpen(false);
        setForm(emptyForm);
        void fetchModels();
      } else {
        toast.error(res.msg || '创建失败');
      }
    } catch (e) {
      toast.error('创建失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggle = async (row: MechanismModelRow, enabled: boolean) => {
    try {
      const res = await apiPost<MechanismModelRow>(`/mechanism-models/${row.id}/enable`, { enabled });
      if (res.code === 0) {
        toast.success(enabled ? '已启用' : '已停用');
        setModels((prev) => prev.map((m) => (m.id === row.id ? { ...m, enabled } : m)));
      } else {
        toast.error(res.msg || '操作失败');
      }
    } catch (e) {
      toast.error('操作失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleDelete = async (row: MechanismModelRow) => {
    if (!window.confirm(`确认删除机理模型「${row.code} ${row.name}」？被引用时会阻止删除。`)) return;
    try {
      const res = await apiDelete<{ id: string }>(`/mechanism-models/${row.id}`);
      if (res.code === 0) {
        toast.success('删除成功');
        void fetchModels();
      } else {
        toast.error(res.msg || '删除失败');
      }
    } catch (e) {
      toast.error('删除失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-slate-100 flex items-center gap-2">
            <Gauge className="h-5 w-5 text-emerald-400" />
            机理模型管理
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            按工序分组管理钢铁领域机理模型；版本绑定产线，支持按产线灰度
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-8 border-slate-700 bg-slate-800/50"
            onClick={() => void fetchModels()}
            disabled={loading}
          >
            <RefreshCw className={`h-3.5 w-3.5 mr-1 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </Button>
          {canCreate && (
            <Button size="sm" className="h-8" onClick={() => setCreateOpen(true)}>
              <Plus className="h-3.5 w-3.5 mr-1" />
              新建模型
            </Button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-slate-500" />
          <Input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索模型编号或名称"
            className="h-8 pl-8 text-xs bg-slate-800 border-slate-700"
          />
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="h-8 w-32 text-xs bg-slate-800 border-slate-700">
            <SelectValue placeholder="状态" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部状态</SelectItem>
            <SelectItem value="draft">草稿</SelectItem>
            <SelectItem value="validated">已校验</SelectItem>
            <SelectItem value="published">已发布</SelectItem>
            <SelectItem value="offline">已下架</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {grouped.length === 0 && !loading ? (
        <Card className="bg-slate-900/50 border-slate-800">
          <CardContent className="py-12 text-center text-sm text-slate-500">
            暂无机理模型，点击右上角「新建模型」开始
          </CardContent>
        </Card>
      ) : (
        grouped.map(([code, group]) => (
          <Card key={code} className="bg-slate-900/50 border-slate-800">
            <CardHeader className="py-3 px-4">
              <CardTitle className="text-sm text-slate-200">
                {group.name}
                <Badge variant="outline" className="ml-2 text-[10px] text-slate-400 border-slate-700">
                  {group.items.length}
                </Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow className="border-slate-800 hover:bg-transparent">
                    <TableHead className="text-xs text-slate-400">编号</TableHead>
                    <TableHead className="text-xs text-slate-400">名称</TableHead>
                    <TableHead className="text-xs text-slate-400">类型</TableHead>
                    <TableHead className="text-xs text-slate-400">产线</TableHead>
                    <TableHead className="text-xs text-slate-400">版本</TableHead>
                    <TableHead className="text-xs text-slate-400">状态</TableHead>
                    <TableHead className="text-xs text-slate-400">启用</TableHead>
                    <TableHead className="text-xs text-slate-400 text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {group.items.map((row) => (
                    <TableRow key={row.id} className="border-slate-800">
                      <TableCell className="font-mono text-xs text-slate-300">{row.code}</TableCell>
                      <TableCell className="text-sm text-slate-200">
                        {row.name}
                        {row.kind === 'hybrid' ? (
                          <Badge variant="outline" className="ml-2 text-[10px] text-violet-400 border-violet-500/20">
                            hybrid 组合
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-xs text-slate-400">
                        {typeLabels[row.mechanism_type] || row.mechanism_type}
                      </TableCell>
                      <TableCell className="text-xs text-slate-400">{row.line_name || '—'}</TableCell>
                      <TableCell className="text-xs text-slate-400">
                        {row.published_version ? `v${row.published_version}` : `v${row.latest_version}（未发布）`}
                        {row.gray_version ? (
                          <Badge variant="outline" className="ml-1 text-[10px] text-amber-400 border-amber-500/20">
                            灰度 v{row.gray_version}
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className={`text-[10px] ${statusClass(row.status)}`}>
                          {statusLabels[row.status] || row.status}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {canWriteResource(user, row.owner_id) ? (
                          <Switch
                            checked={row.enabled}
                            onCheckedChange={(v) => void handleToggle(row, v)}
                          />
                        ) : (
                          <span className="text-xs text-slate-500">{row.enabled ? '已启用' : '已停用'}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => router.push(`/mechanism-models/${row.id}`)}
                        >
                          详情
                          <ArrowRight className="h-3 w-3 ml-1" />
                        </Button>
                        {canWriteResource(user, row.owner_id) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs text-rose-400 hover:text-rose-300"
                            onClick={() => void handleDelete(row)}
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        ))
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="bg-slate-900 border-slate-800 max-w-lg">
          <DialogHeader>
            <DialogTitle className="text-slate-100">新建机理模型</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs text-slate-300">模型编号 *</Label>
              <Input
                value={form.code}
                onChange={(e) => setForm({ ...form, code: e.target.value })}
                placeholder="MM-BOF-001"
                className="h-8 text-xs font-mono bg-slate-800 border-slate-700 mt-1"
              />
              <p className="text-[10px] text-slate-500 mt-1">格式：MM-工序代码-数字（如 MM-BOF-001）</p>
            </div>
            <div>
              <Label className="text-xs text-slate-300">模型名称 *</Label>
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="转炉吹炼终点温度预测"
                className="h-8 text-xs bg-slate-800 border-slate-700 mt-1"
              />
            </div>
            <div>
              <Label className="text-xs text-slate-300">模型种类</Label>
              <Select
                value={form.kind}
                onValueChange={(v) =>
                  setForm({
                    ...form,
                    kind: v,
                    mechanism_type:
                      v === 'hybrid' ? 'hybrid' : form.mechanism_type === 'hybrid' ? 'physical' : form.mechanism_type,
                  })
                }
              >
                <SelectTrigger className="h-8 text-xs bg-slate-800 border-slate-700 mt-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mechanism">普通机理模型</SelectItem>
                  <SelectItem value="hybrid">混合模型（机理 + LLM）</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-[10px] text-slate-500 mt-1">
                混合模型创建后会出现「组合编排」Tab，可让 LLM 产出假设或解释；普通机理模型仅按公式计算。
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs text-slate-300">所属工序 *</Label>
                <Select
                  value={form.process_code}
                  onValueChange={(v) => setForm({ ...form, process_code: v, line_id: '' })}
                >
                  <SelectTrigger className="h-8 text-xs bg-slate-800 border-slate-700 mt-1">
                    <SelectValue placeholder="选择工序" />
                  </SelectTrigger>
                  <SelectContent>
                    {processes.map((p) => (
                      <SelectItem key={p.code} value={p.code}>
                        {p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="text-xs text-slate-300">机理类型</Label>
                <Select
                  value={form.mechanism_type}
                  onValueChange={(v) => setForm({ ...form, mechanism_type: v })}
                >
                  <SelectTrigger className="h-8 text-xs bg-slate-800 border-slate-700 mt-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="physical">物理机理</SelectItem>
                    <SelectItem value="empirical">经验模型</SelectItem>
                    <SelectItem value="data_driven">数据驱动</SelectItem>
                    <SelectItem value="hybrid">混合模型</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div>
              <Label className="text-xs text-slate-300">产线（可选）</Label>
              <Select
                value={form.line_id || '__none__'}
                onValueChange={(v) => setForm({ ...form, line_id: v === '__none__' ? '' : v })}
              >
                <SelectTrigger className="h-8 text-xs bg-slate-800 border-slate-700 mt-1">
                  <SelectValue placeholder="不指定产线" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">不指定产线</SelectItem>
                  {formLines.map((l) => (
                    <SelectItem key={l.id} value={l.id}>
                      {l.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs text-slate-300">描述</Label>
              <Textarea
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                className="h-20 text-xs bg-slate-800 border-slate-700 mt-1 resize-none"
                placeholder="适用工况、建模思路等"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" className="h-8 border-slate-700" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button size="sm" className="h-8" onClick={() => void handleCreate()} disabled={submitting}>
              {submitting ? '创建中…' : '创建'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
