'use client';

import { useState, useEffect } from 'react';
import { Plus, Pencil, Trash2, GripVertical } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from 'sonner';
import { apiGet, apiPost, apiPut, apiDelete } from '@/lib/api';
import type { ModelAlias } from '@/lib/types';
import { Switch } from '@/components/ui/switch';

interface SimpleModel {
  id: string;
  name: string;
  model_name: string;
  provider: string;
}

export function AliasManager() {
  const [aliases, setAliases] = useState<ModelAlias[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingAlias, setEditingAlias] = useState<ModelAlias | null>(null);

  const fetchAliases = async () => {
    const res = await apiGet<ModelAlias[]>('/model-aliases');
    if (res.code === 0) {
      setAliases(res.data);
    }
  };

  useEffect(() => {
    fetchAliases();
  }, []);

  const handleAdd = () => {
    setEditingAlias(null);
    setDialogOpen(true);
  };

  const handleEdit = (alias: ModelAlias) => {
    setEditingAlias(alias);
    setDialogOpen(true);
  };

  const handleDelete = async (id: string) => {
    if (!confirm('确定删除这个别名？')) return;
    const res = await apiDelete(`/model-aliases/${id}`);
    if (res.code === 0) {
      toast.success('删除成功');
      fetchAliases();
    }
  };

  const handleToggleEnabled = async (alias: ModelAlias) => {
    const res = await apiPut(`/model-aliases/${alias.id}`, { enabled: !alias.enabled });
    if (res.code === 0) {
      toast.success(alias.enabled ? '已禁用' : '已启用');
      fetchAliases();
    }
  };

  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-4">
        <div>
          <h3 className="font-medium">模型别名管理</h3>
          <p className="text-sm text-muted-foreground">
            通过别名统一引用模型，支持多模型权重分配与故障转移
          </p>
        </div>
        <Button size="sm" onClick={handleAdd}>
          <Plus className="h-4 w-4 mr-1.5" />
          新增别名
        </Button>
      </div>

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>别名</TableHead>
            <TableHead>描述</TableHead>
            <TableHead>绑定模型</TableHead>
            <TableHead>状态</TableHead>
            <TableHead>创建时间</TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {aliases.map((alias) => (
            <TableRow key={alias.id}>
              <TableCell className="font-mono text-sm">{alias.alias}</TableCell>
              <TableCell className="text-muted-foreground">
                {alias.description}
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1.5">
                  {alias.models.map((m) => (
                    <Badge key={m.model_id || m.model_name} variant="outline" className="text-xs">
                      {m.model_name}
                      <span className="ml-1 text-muted-foreground">
                        {m.weight}%
                      </span>
                    </Badge>
                  ))}
                </div>
              </TableCell>
              <TableCell>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={alias.enabled}
                    onCheckedChange={() => handleToggleEnabled(alias)}
                  />
                  <span className={`text-sm ${alias.enabled ? 'text-emerald-400' : 'text-muted-foreground'}`}>
                    {alias.enabled ? '已启用' : '已禁用'}
                  </span>
                </div>
              </TableCell>
              <TableCell className="text-muted-foreground text-sm">
                {new Date(alias.created_at).toLocaleDateString('zh-CN')}
              </TableCell>
              <TableCell className="text-right">
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => handleEdit(alias)}
                >
                  <Pencil className="h-4 w-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 text-red-400 hover:text-red-400"
                  onClick={() => handleDelete(alias.id)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <AliasEditDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        alias={editingAlias}
        onSaved={() => {
          fetchAliases();
          setDialogOpen(false);
        }}
      />
    </div>
  );
}

function AliasEditDialog({
  open,
  onOpenChange,
  alias,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  alias: ModelAlias | null;
  onSaved: () => void;
}) {
  const isEdit = !!alias;
  const [models, setModels] = useState<SimpleModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState({
    alias: '',
    description: '',
    models: [] as ModelAlias['models'],
    enabled: true,
  });

  // 弹窗打开时加载模型列表并初始化表单
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    apiGet<{ list: SimpleModel[]; total: number }>(
      '/models?page=1&page_size=100&status=all'
    ).then((res) => {
      if (res.code === 0) {
        setModels(res.data.list);
      }
      // 初始化表单
      if (alias) {
        setForm({
          alias: alias.alias,
          description: alias.description,
          enabled: alias.enabled,
          models: alias.models.map((m, i) => ({
            model_id: m.model_id || '',
            model_name: m.model_name,
            weight: m.weight,
            priority: m.priority || i + 1,
          })),
        });
      } else {
        // 新增：默认给一条空选择
        setForm({
          alias: '',
          description: '',
          enabled: true,
          models: [{ model_id: '', model_name: '', weight: 100, priority: 1 }],
        });
      }
      setLoading(false);
    });
  }, [open, alias]);

  const handleSave = async () => {
    if (!form.alias) {
      toast.error('请输入别名');
      return;
    }
    const validModels = form.models.filter((m) => m.model_id && m.model_name);
    if (validModels.length === 0) {
      toast.error('请至少绑定一个有效模型');
      return;
    }
    const payload = { ...form, models: validModels };
    let res;
    if (isEdit && alias) {
      res = await apiPut(`/model-aliases/${alias.id}`, payload);
    } else {
      res = await apiPost('/model-aliases', payload);
    }
    if (res.code === 0) {
      toast.success(isEdit ? '更新成功' : '创建成功');
      onSaved();
    }
  };

  const addModel = () => {
    setForm((prev) => ({
      ...prev,
      models: [
        ...prev.models,
        { model_id: '', model_name: '', weight: 0, priority: prev.models.length + 1 },
      ],
    }));
  };

  const removeModel = (idx: number) => {
    setForm((prev) => ({
      ...prev,
      models: prev.models.filter((_, i) => i !== idx),
    }));
  };

  const updateModel = (idx: number, key: string, value: unknown) => {
    setForm((prev) => ({
      ...prev,
      models: prev.models.map((m, i) =>
        i === idx ? { ...m, [key]: value } : m
      ),
    }));
  };

  const handleModelSelect = (idx: number, modelId: string) => {
    const found = models.find((m) => m.id === modelId);
    if (found) {
      updateModel(idx, 'model_id', found.id);
      updateModel(idx, 'model_name', found.model_name);
    } else {
      updateModel(idx, 'model_id', '');
      updateModel(idx, 'model_name', '');
    }
  };

  // 检查某个 model_id 是否在真实列表中
  const isModelValid = (modelId: string) => {
    if (!modelId) return false;
    return models.some((m) => m.id === modelId);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{isEdit ? '编辑别名' : '新增别名'}</DialogTitle>
          <DialogDescription>
            别名可绑定多个物理模型，按权重分配流量
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label>别名 <span className="text-red-400">*</span></Label>
            <Input
              placeholder="如：default-model"
              value={form.alias}
              onChange={(e) => setForm({ ...form, alias: e.target.value })}
            />
          </div>
          <div className="space-y-2">
            <Label>描述</Label>
            <Input
              placeholder="描述这个别名的用途"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>

          <div className="flex items-center justify-between rounded-lg border bg-muted/30 p-3">
            <div>
              <Label>启用状态</Label>
              <p className="text-xs text-muted-foreground">禁用后，引用此别名的调用将被拒绝</p>
            </div>
            <Switch
              checked={form.enabled}
              onCheckedChange={(v) => setForm({ ...form, enabled: v })}
            />
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <Label>绑定模型</Label>
              <Button variant="outline" size="sm" onClick={addModel}>
                <Plus className="h-3 w-3 mr-1" /> 添加
              </Button>
            </div>
            <div className="space-y-2">
              {loading ? (
                <div className="text-sm text-muted-foreground py-4 text-center">
                  加载模型列表中...
                </div>
              ) : (
                form.models.map((m, idx) => (
                  <div
                    key={idx}
                    className="flex items-center gap-2 p-3 rounded-lg border bg-muted/30"
                  >
                    <GripVertical className="h-4 w-4 text-muted-foreground cursor-grab flex-shrink-0" />
                    <div className="flex-1 min-w-0">
                      <Select
                        value={m.model_id || '__invalid__'}
                        onValueChange={(val) => handleModelSelect(idx, val)}
                      >
                        <SelectTrigger className={!isModelValid(m.model_id) && m.model_id ? 'border-amber-500' : ''}>
                          <SelectValue placeholder="请选择模型" />
                        </SelectTrigger>
                        <SelectContent>
                          {models.map((model) => (
                            <SelectItem key={model.id} value={model.id}>
                              <span className="flex items-center gap-2">
                                <span>{model.name}</span>
                                <span className="text-xs text-muted-foreground">
                                  ({model.provider})
                                </span>
                              </span>
                            </SelectItem>
                          ))}
                          {!isModelValid(m.model_id) && m.model_id && (
                            <SelectItem value="__invalid__" disabled>
                              <span className="text-amber-500">
                                {m.model_name || m.model_id} （已失效，请重新选择）
                              </span>
                            </SelectItem>
                          )}
                        </SelectContent>
                      </Select>
                      {!isModelValid(m.model_id) && m.model_id && (
                        <p className="text-xs text-amber-500 mt-1">
                          该模型已失效，请重新选择
                        </p>
                      )}
                    </div>
                    <Input
                      type="number"
                      className="w-20 flex-shrink-0"
                      placeholder="权重"
                      value={m.weight}
                      onChange={(e) =>
                        updateModel(idx, 'weight', parseInt(e.target.value) || 0)
                      }
                    />
                    <span className="text-xs text-muted-foreground w-4 flex-shrink-0">%</span>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-red-400 flex-shrink-0"
                      onClick={() => removeModel(idx)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              权重总和应为 100%，优先级数字越大越先尝试
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button onClick={handleSave} disabled={loading}>保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
