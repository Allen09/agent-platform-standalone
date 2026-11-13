'use client';

import { useState, useEffect, useCallback } from 'react';
import { useCurrentUser } from '@/hooks/use-current-user';
import { canWrite, canWriteResource } from '@/lib/roles';
import {
  Plus,
  Search,
  RefreshCw,
  Settings2,
  KeyRound,
  ArrowUpDown,
  MoreHorizontal,
  Pencil,
  Trash2,
  Activity,
  DollarSign,
  Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from 'sonner';
import type { ModelConfig, ModelProvider } from '@/lib/types';
import { apiGet, apiDelete, apiPost, apiPut } from '@/lib/api';
import { ModelEditDialog } from './model-edit-dialog';
import { AliasManager } from './alias-manager';
import { VirtualKeyManager } from './virtual-key-manager';

const providerLabels: Record<ModelProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  azure: 'Azure OpenAI',
  bedrock: 'AWS Bedrock',
  custom: '自定义',
};

const providerColors: Record<ModelProvider, string> = {
  openai: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
  anthropic: 'bg-orange-500/10 text-orange-400 border-orange-500/20',
  azure: 'bg-blue-500/10 text-blue-400 border-blue-500/20',
  bedrock: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
  custom: 'bg-violet-500/10 text-violet-400 border-violet-500/20',
};

export default function ModelsPage() {
  const { user } = useCurrentUser();
  const isAdmin = user?.role === 'admin';
  const canTestModel = canWrite(user);
  const [models, setModels] = useState<ModelConfig[]>([]);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState('created_at');
  const [sortOrder, setSortOrder] = useState('desc');

  const [editOpen, setEditOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<ModelConfig | null>(null);
  const [activeTab, setActiveTab] = useState('models');
  const [testingId, setTestingId] = useState<string | null>(null);

  const fetchModels = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGet<{ list: ModelConfig[]; total: number; page: number; page_size: number }>(
        '/models',
        {
          keyword,
          provider: providerFilter === 'all' ? undefined : providerFilter,
          status: statusFilter === 'all' ? undefined : statusFilter,
          sort_by: sortBy,
          sort_order: sortOrder,
        }
      );
      if (res.code === 0) {
        setModels(res.data.list);
      } else {
        toast.error(res.msg || '加载模型列表失败');
      }
    } catch (e) {
      toast.error('加载模型列表失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  }, [keyword, providerFilter, statusFilter, sortBy, sortOrder]);

  useEffect(() => {
    fetchModels();
  }, [fetchModels]);

  const handleAdd = () => {
    setEditingModel(null);
    setEditOpen(true);
  };

  const handleEdit = (model: ModelConfig) => {
    setEditingModel(model);
    setEditOpen(true);
  };

  const handleDelete = async (id: string) => {
    if (!confirm('确定要删除这个模型吗？')) return;
    const res = await apiDelete(`/models/${id}`);
    if (res.code === 0) {
      toast.success('删除成功');
      fetchModels();
    } else {
      toast.error(res.msg);
    }
  };

  const handleToggleEnable = async (model: ModelConfig) => {
    const next = !model.enabled;
    try {
      const res = await apiPut<ModelConfig>(`/models/${model.id}`, { enabled: next });
      if (res.code === 0) {
        setModels((prev) =>
          prev.map((m) => (m.id === model.id ? { ...m, enabled: next } : m))
        );
        toast.success(next ? '已启用' : '已禁用');
      } else {
        toast.error(res.msg || '操作失败');
      }
    } catch (e) {
      toast.error('操作失败：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  const handleTestConnection = async (model: ModelConfig) => {
    setTestingId(model.id);
    try {
      const res = await apiPost<{
        success: boolean;
        latency_ms: number;
        model_name?: string;
        error?: string;
        error_type?: string;
      }>(`/models/${model.id}/test`);
      if (res.code === 0 && res.data?.success) {
        toast.success(
          `连接成功 · 延迟 ${res.data.latency_ms}ms · 模型 ${res.data.model_name || model.model_name}`
        );
      } else {
        const errMsg = res.data?.error || res.msg || '连接失败';
        toast.error(errMsg);
      }
    } catch {
      toast.error('测试请求失败，请稍后重试');
    } finally {
      setTestingId(null);
    }
  };

  const stats = {
    total: models.length,
    enabled: models.filter((m) => m.enabled).length,
    totalCalls: models.reduce((sum, m) => sum + m.today_calls, 0),
    totalCost: models.reduce((sum, m) => sum + m.today_cost, 0),
  };

  return (
    <div className="space-y-6">
      {/* 统计卡片 */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card className="border">
          <CardContent className="p-5 flex items-center gap-4">
            <div className="p-2.5 rounded-lg bg-blue-500/10 text-blue-400">
              <Activity className="h-5 w-5" />
            </div>
            <div>
              <p className="text-2xl font-bold">{stats.total}</p>
              <p className="text-xs text-muted-foreground">模型总数</p>
            </div>
          </CardContent>
        </Card>
        <Card className="border">
          <CardContent className="p-5 flex items-center gap-4">
            <div className="p-2.5 rounded-lg bg-emerald-500/10 text-emerald-400">
              <div className="w-5 h-5 rounded-full bg-emerald-500" />
            </div>
            <div>
              <p className="text-2xl font-bold">{stats.enabled}</p>
              <p className="text-xs text-muted-foreground">已启用</p>
            </div>
          </CardContent>
        </Card>
        <Card className="border">
          <CardContent className="p-5 flex items-center gap-4">
            <div className="p-2.5 rounded-lg bg-violet-500/10 text-violet-400">
              <RefreshCw className="h-5 w-5" />
            </div>
            <div>
              <p className="text-2xl font-bold">
                {stats.totalCalls.toLocaleString()}
              </p>
              <p className="text-xs text-muted-foreground">今日调用量</p>
            </div>
          </CardContent>
        </Card>
        <Card className="border">
          <CardContent className="p-5 flex items-center gap-4">
            <div className="p-2.5 rounded-lg bg-amber-500/10 text-amber-400">
              <DollarSign className="h-5 w-5" />
            </div>
            <div>
              <p className="text-2xl font-bold">${stats.totalCost.toFixed(2)}</p>
              <p className="text-xs text-muted-foreground">今日成本</p>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card className="border">
        <CardHeader className="pb-0">
          <div className="flex items-center justify-between">
            <CardTitle className="text-lg">模型网关</CardTitle>
            {canWrite(user) && (
              <Button size="sm" onClick={handleAdd}>
                <Plus className="h-4 w-4 mr-1.5" />
                新增模型
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
            <div className="px-6 pt-4 border-b">
              <TabsList className="mb-0 bg-transparent h-9 p-0 gap-6">
                <TabsTrigger
                  value="models"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-9 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  模型列表
                </TabsTrigger>
                {isAdmin && (
                  <TabsTrigger
                    value="aliases"
                    className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-9 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                  >
                    模型别名
                  </TabsTrigger>
                )}
                {isAdmin && (
                  <TabsTrigger
                    value="keys"
                    className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-9 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                  >
                    虚拟密钥
                  </TabsTrigger>
                )}
              </TabsList>
            </div>

            <TabsContent value="models" className="m-0">
              {/* 筛选栏 */}
              <div className="flex flex-wrap items-center gap-3 p-4 border-b">
                <div className="relative flex-1 min-w-[200px] max-w-sm">
                  <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    placeholder="搜索模型名称..."
                    className="pl-9"
                    value={keyword}
                    onChange={(e) => setKeyword(e.target.value)}
                  />
                </div>
                <Select value={providerFilter} onValueChange={setProviderFilter}>
                  <SelectTrigger className="w-36">
                    <SelectValue placeholder="Provider" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部 Provider</SelectItem>
                    <SelectItem value="openai">OpenAI</SelectItem>
                    <SelectItem value="anthropic">Anthropic</SelectItem>
                    <SelectItem value="azure">Azure OpenAI</SelectItem>
                    <SelectItem value="bedrock">AWS Bedrock</SelectItem>
                    <SelectItem value="custom">自定义</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger className="w-32">
                    <SelectValue placeholder="状态" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部状态</SelectItem>
                    <SelectItem value="enabled">已启用</SelectItem>
                    <SelectItem value="disabled">已禁用</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={sortBy} onValueChange={setSortBy}>
                  <SelectTrigger className="w-36">
                    <SelectValue placeholder="排序字段" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="created_at">创建时间</SelectItem>
                    <SelectItem value="name">名称</SelectItem>
                    <SelectItem value="today_calls">今日调用量</SelectItem>
                    <SelectItem value="today_cost">今日成本</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => setSortOrder(sortOrder === 'desc' ? 'asc' : 'desc')}
                  title={sortOrder === 'desc' ? '降序' : '升序'}
                >
                  <ArrowUpDown className="h-4 w-4" />
                </Button>
                <Button variant="outline" size="sm" onClick={fetchModels}>
                  <RefreshCw className="h-4 w-4 mr-1.5" />
                  刷新
                </Button>
              </div>

              {/* 表格 */}
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>名称</TableHead>
                      <TableHead>Provider</TableHead>
                      <TableHead>Model Name</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead className="text-right">今日调用量</TableHead>
                      <TableHead className="text-right">今日成本</TableHead>
                      <TableHead className="w-[80px]">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {loading ? (
                      <TableRow>
                        <TableCell colSpan={7} className="text-center py-10 text-muted-foreground">
                          加载中...
                        </TableCell>
                      </TableRow>
                    ) : models.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={7} className="text-center py-10 text-muted-foreground">
                          暂无模型数据
                        </TableCell>
                      </TableRow>
                    ) : (
                      models.map((model) => (
                        <TableRow key={model.id} className="group">
                          <TableCell className="font-medium">{model.name}</TableCell>
                          <TableCell>
                            <Badge
                              variant="outline"
                              className={providerColors[model.provider]}
                            >
                              {providerLabels[model.provider]}
                            </Badge>
                          </TableCell>
                          <TableCell className="font-mono text-sm">
                            {model.model_name}
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-2">
                              {canWriteResource(user, model.owner_id) ? (
                                <Switch
                                  checked={model.enabled}
                                  onCheckedChange={() => handleToggleEnable(model)}
                                />
                              ) : null}
                              <span className={`text-sm ${model.enabled ? 'text-emerald-400' : 'text-muted-foreground'}`}>
                                {model.enabled ? '已启用' : '已禁用'}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right font-mono text-sm">
                            {model.today_calls.toLocaleString()}
                          </TableCell>
                          <TableCell className="text-right font-mono text-sm">
                            ${model.today_cost.toFixed(2)}
                          </TableCell>
                          <TableCell>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon" className="h-8 w-8 opacity-0 group-hover:opacity-100">
                                  <MoreHorizontal className="h-4 w-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="w-40">
                                <DropdownMenuLabel>操作</DropdownMenuLabel>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  disabled={!canTestModel || testingId === model.id}
                                  onClick={() => handleTestConnection(model)}
                                >
                                  <Zap className={`h-4 w-4 mr-2 ${testingId === model.id ? 'animate-pulse' : ''}`} />
                                  {testingId === model.id ? '测试中...' : '测试连接'}
                                </DropdownMenuItem>
                                {canWriteResource(user, model.owner_id) && (
                                  <DropdownMenuItem onClick={() => handleEdit(model)}>
                                    <Pencil className="h-4 w-4 mr-2" />
                                    编辑
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem>
                                  <Settings2 className="h-4 w-4 mr-2" />
                                  高级配置
                                </DropdownMenuItem>
                                {canWriteResource(user, model.owner_id) && (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      className="text-red-400"
                                      onClick={() => handleDelete(model.id)}
                                    >
                                      <Trash2 className="h-4 w-4 mr-2" />
                                      删除
                                    </DropdownMenuItem>
                                  </>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            </TabsContent>

            <TabsContent value="aliases" className="m-0">
              <AliasManager />
            </TabsContent>

            <TabsContent value="keys" className="m-0">
              <VirtualKeyManager />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      <ModelEditDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        model={editingModel}
        onSaved={() => {
          fetchModels();
          setEditOpen(false);
        }}
      />
    </div>
  );
}
