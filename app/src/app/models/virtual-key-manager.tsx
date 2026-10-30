'use client';

import { useState, useEffect } from 'react';
import { Plus, Copy, Trash2, KeyRound, Users, User } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Progress } from '@/components/ui/progress';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { toast } from 'sonner';
import { apiGet, apiPost } from '@/lib/api';
import type { VirtualKey } from '@/lib/types';

export function VirtualKeyManager() {
  const [keys, setKeys] = useState<VirtualKey[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);

  const fetchKeys = async () => {
    const res = await apiGet<VirtualKey[]>('/virtual-keys');
    if (res.code === 0) {
      setKeys(res.data);
    }
  };

  useEffect(() => {
    fetchKeys();
  }, []);

  const handleCreated = (key: VirtualKey) => {
    setKeys([key, ...keys]);
    setDialogOpen(false);
  };

  const copyKey = (key: string) => {
    navigator.clipboard.writeText(key);
    toast.success('已复制到剪贴板');
  };

  return (
    <div className="p-6">
      <div className="flex justify-between items-center mb-4">
        <div>
          <h3 className="font-medium">虚拟密钥管理</h3>
          <p className="text-sm text-muted-foreground">
            为团队或用户生成虚拟密钥，设置预算上限并跟踪使用情况
          </p>
        </div>
        <Button size="sm" onClick={() => setDialogOpen(true)}>
          <Plus className="h-4 w-4 mr-1.5" />
          生成密钥
        </Button>
      </div>

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>密钥名称</TableHead>
            <TableHead>绑定</TableHead>
            <TableHead>月度预算</TableHead>
            <TableHead>已使用</TableHead>
            <TableHead>调用次数</TableHead>
            <TableHead>状态</TableHead>
            <TableHead className="w-[100px] text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {keys.map((vk) => {
            const usagePercent = (vk.used_budget / vk.monthly_budget) * 100;
            const isOverBudget = usagePercent >= 90;
            return (
              <TableRow key={vk.id}>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 text-amber-400" />
                    <div>
                      <p className="font-medium">{vk.name}</p>
                      <p className="font-mono text-xs text-muted-foreground">
                        {vk.key.slice(0, 8)}...{vk.key.slice(-4)}
                      </p>
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  {vk.team_id ? (
                    <Badge variant="outline" className="gap-1">
                      <Users className="h-3 w-3" />
                      团队
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="gap-1">
                      <User className="h-3 w-3" />
                      个人
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="font-mono text-sm">
                  ${vk.monthly_budget.toLocaleString()}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-2 min-w-[120px]">
                    <Progress
                      value={usagePercent}
                      className={`h-2 ${isOverBudget ? '[&>div]:bg-red-500' : ''}`}
                    />
                    <span className="text-xs text-muted-foreground w-12">
                      {usagePercent.toFixed(1)}%
                    </span>
                  </div>
                </TableCell>
                <TableCell className="font-mono text-sm">
                  {vk.call_count.toLocaleString()}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <Switch checked={vk.enabled} onCheckedChange={() => {}} />
                    <span className={`text-sm ${vk.enabled ? 'text-emerald-400' : 'text-muted-foreground'}`}>
                      {vk.enabled ? '启用' : '禁用'}
                    </span>
                  </div>
                </TableCell>
                <TableCell className="text-right">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={() => copyKey(vk.key)}
                    title="复制"
                  >
                    <Copy className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-red-400 hover:text-red-400"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>

      <CreateKeyDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onCreated={handleCreated}
      />
    </div>
  );
}

function CreateKeyDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (key: VirtualKey) => void;
}) {
  const [form, setForm] = useState({
    name: '',
    team_id: '',
    monthly_budget: 1000,
  });
  const [loading, setLoading] = useState(false);

  const handleCreate = async () => {
    if (!form.name) {
      toast.error('请输入密钥名称');
      return;
    }
    setLoading(true);
    const res = await apiPost<VirtualKey>('/virtual-keys', form);
    setLoading(false);
    if (res.code === 0) {
      toast.success('密钥创建成功');
      onCreated(res.data);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>生成虚拟密钥</DialogTitle>
          <DialogDescription>
            创建一个新的虚拟 API 密钥，用于访问模型网关
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label>密钥名称 <span className="text-red-400">*</span></Label>
            <Input
              placeholder="例如：生产环境密钥"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div className="space-y-2">
            <Label>团队 ID</Label>
            <Input
              placeholder="绑定的团队 ID（可选）"
              value={form.team_id}
              onChange={(e) => setForm({ ...form, team_id: e.target.value })}
            />
          </div>
          <div className="space-y-2">
            <Label>月度预算上限 (USD)</Label>
            <Input
              type="number"
              value={form.monthly_budget}
              onChange={(e) =>
                setForm({ ...form, monthly_budget: parseFloat(e.target.value) || 0 })
              }
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button onClick={handleCreate} disabled={loading}>
            {loading ? '生成中...' : '生成密钥'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
