'use client';

import { useState, useEffect } from 'react';
import {
  Search,
  Wrench,
  Eye,
  EyeOff,
  Play,
  RefreshCw,
  Activity,
  Clock,
  CheckCircle2,
  XCircle,
  Server,
  Zap,
  ChevronRight,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { toast } from 'sonner';
import { apiGet, apiPost } from '@/lib/api';
import type { MCPTool, MCPConnection } from '@/lib/types';
import { ToolDebugPanel } from './tool-debug-panel';
import { ConnectionManager } from './connection-manager';

const visibilityLabels = {
  model_visible: { label: '模型可见', icon: Eye },
  ui_only: { label: '仅 UI', icon: EyeOff },
};

export default function ToolsPage() {
  const [tools, setTools] = useState<MCPTool[]>([]);
  const [connections, setConnections] = useState<MCPConnection[]>([]);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [visibilityFilter, setVisibilityFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [activeTab, setActiveTab] = useState('tools');

  const [debugTool, setDebugTool] = useState<MCPTool | null>(null);
  const [detailTool, setDetailTool] = useState<MCPTool | null>(null);

  const fetchTools = async () => {
    setLoading(true);
    try {
      const res = await apiGet<MCPTool[]>('/mcp/tools', {
        keyword,
        source: sourceFilter === 'all' ? undefined : sourceFilter,
        visibility: visibilityFilter === 'all' ? undefined : visibilityFilter,
        status: statusFilter === 'all' ? undefined : statusFilter,
      });
      if (res.code === 0) {
        setTools(res.data);
      }
    } catch {
      toast.error('加载工具列表失败');
    } finally {
      setLoading(false);
    }
  };

  const fetchConnections = async () => {
    const res = await apiGet<MCPConnection[]>('/mcp/connections');
    if (res.code === 0) {
      setConnections(res.data);
    }
  };

  useEffect(() => {
    fetchTools();
    fetchConnections();
  }, [keyword, sourceFilter, visibilityFilter, statusFilter]);

  const handleToggleStatus = (toolId: string) => {
    setTools((prev) =>
      prev.map((t) =>
        t.id === toolId
          ? { ...t, status: t.status === 'enabled' ? 'disabled' : 'enabled' }
          : t
      )
    );
  };

  const totalStats = {
    total: tools.length,
    enabled: tools.filter((t) => t.status === 'enabled').length,
    modelVisible: tools.filter((t) => t.visibility === 'model_visible').length,
    connections: connections.filter((c) => c.status === 'connected').length,
  };

  return (
    <div className="space-y-6">
      {/* 统计卡片 */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card className="border">
          <CardContent className="p-5 flex items-center gap-4">
            <div className="p-2.5 rounded-lg bg-blue-500/10 text-blue-400">
              <Wrench className="h-5 w-5" />
            </div>
            <div>
              <p className="text-2xl font-bold">{totalStats.total}</p>
              <p className="text-xs text-muted-foreground">工具总数</p>
            </div>
          </CardContent>
        </Card>
        <Card className="border">
          <CardContent className="p-5 flex items-center gap-4">
            <div className="p-2.5 rounded-lg bg-emerald-500/10 text-emerald-400">
              <Zap className="h-5 w-5" />
            </div>
            <div>
              <p className="text-2xl font-bold">{totalStats.enabled}</p>
              <p className="text-xs text-muted-foreground">已启用</p>
            </div>
          </CardContent>
        </Card>
        <Card className="border">
          <CardContent className="p-5 flex items-center gap-4">
            <div className="p-2.5 rounded-lg bg-violet-500/10 text-violet-400">
              <Eye className="h-5 w-5" />
            </div>
            <div>
              <p className="text-2xl font-bold">{totalStats.modelVisible}</p>
              <p className="text-xs text-muted-foreground">模型可见</p>
            </div>
          </CardContent>
        </Card>
        <Card className="border">
          <CardContent className="p-5 flex items-center gap-4">
            <div className="p-2.5 rounded-lg bg-amber-500/10 text-amber-400">
              <Server className="h-5 w-5" />
            </div>
            <div>
              <p className="text-2xl font-bold">{totalStats.connections}</p>
              <p className="text-xs text-muted-foreground">已连接服务</p>
            </div>
          </CardContent>
        </Card>
      </div>

      <Card className="border">
        <CardContent className="p-0">
          <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
            <div className="px-6 pt-4 border-b">
              <TabsList className="mb-0 bg-transparent h-9 p-0 gap-6">
                <TabsTrigger
                  value="tools"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-9 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  <Wrench className="h-4 w-4 mr-2" />
                  工具列表
                </TabsTrigger>
                <TabsTrigger
                  value="connections"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-9 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500"
                >
                  <Server className="h-4 w-4 mr-2" />
                  连接管理
                </TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="tools" className="m-0">
              {/* 筛选栏 */}
              <div className="flex flex-wrap items-center gap-3 p-4 border-b">
                <div className="relative flex-1 min-w-[200px] max-w-sm">
                  <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    placeholder="搜索工具名称/描述..."
                    className="pl-9"
                    value={keyword}
                    onChange={(e) => setKeyword(e.target.value)}
                  />
                </div>
                <Select value={sourceFilter} onValueChange={setSourceFilter}>
                  <SelectTrigger className="w-40">
                    <SelectValue placeholder="来源服务" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部服务</SelectItem>
                    <SelectItem value="database-mcp">Database MCP</SelectItem>
                    <SelectItem value="search-mcp">Search MCP</SelectItem>
                    <SelectItem value="filesystem-mcp">Filesystem MCP</SelectItem>
                    <SelectItem value="email-mcp">Email MCP</SelectItem>
                    <SelectItem value="math-mcp">Math MCP</SelectItem>
                    <SelectItem value="weather-mcp">Weather MCP</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={visibilityFilter} onValueChange={setVisibilityFilter}>
                  <SelectTrigger className="w-32">
                    <SelectValue placeholder="可见性" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部</SelectItem>
                    <SelectItem value="model_visible">模型可见</SelectItem>
                    <SelectItem value="ui_only">仅 UI</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger className="w-28">
                    <SelectValue placeholder="状态" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部状态</SelectItem>
                    <SelectItem value="enabled">已启用</SelectItem>
                    <SelectItem value="disabled">已禁用</SelectItem>
                  </SelectContent>
                </Select>
                <Button variant="outline" size="sm" onClick={fetchTools}>
                  <RefreshCw className="h-4 w-4 mr-2" />
                  刷新
                </Button>
              </div>

              {/* 工具列表 */}
              <div className="p-4 space-y-3">
                {loading ? (
                  <div className="text-center py-10 text-muted-foreground">加载中...</div>
                ) : tools.length === 0 ? (
                  <div className="text-center py-10 text-muted-foreground">暂无工具</div>
                ) : (
                  tools.map((tool) => (
                    <div
                      key={tool.id}
                      className="p-4 rounded-lg border hover:bg-accent/30 transition-colors group"
                    >
                      <div className="flex items-start justify-between gap-4">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-mono font-semibold">
                              {tool.name}
                            </span>
                            <Badge
                              variant="outline"
                              className="text-xs"
                            >
                              {tool.source_service}
                            </Badge>
                            {tool.visibility === 'model_visible' ? (
                              <Badge className="bg-blue-500/10 text-blue-400 hover:bg-blue-500/10 text-xs">
                                <Eye className="h-3 w-3 mr-1" />
                                模型可见
                              </Badge>
                            ) : (
                              <Badge variant="secondary" className="text-xs">
                                <EyeOff className="h-3 w-3 mr-1" />
                                仅 UI
                              </Badge>
                            )}
                          </div>
                          <p className="text-sm text-muted-foreground mb-3">
                            {tool.description}
                          </p>
                          <div className="flex items-center gap-6 text-xs">
                            <span className="flex items-center gap-1 text-muted-foreground">
                              <Activity className="h-3 w-3" />
                              今日调用 {tool.today_calls.toLocaleString()}
                            </span>
                            <span className="flex items-center gap-1 text-emerald-400">
                              <CheckCircle2 className="h-3 w-3" />
                              成功率 {tool.success_rate}%
                            </span>
                            <span className="flex items-center gap-1 text-muted-foreground">
                              <Clock className="h-3 w-3" />
                              平均 {tool.avg_latency_ms}ms
                            </span>
                            <span className="text-muted-foreground">
                              {tool.param_count} 个参数
                            </span>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={tool.status === 'enabled'}
                            onCheckedChange={() => handleToggleStatus(tool.id)}
                          />
                          <Button
                            variant="outline"
                            size="sm"
                            className="opacity-0 group-hover:opacity-100 transition-opacity"
                            onClick={() => setDetailTool(tool)}
                          >
                            详情
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="opacity-0 group-hover:opacity-100 transition-opacity"
                            onClick={() => setDebugTool(tool)}
                          >
                            <Play className="h-3 w-3 mr-1" />
                            调试
                          </Button>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </TabsContent>

            <TabsContent value="connections" className="m-0">
              <ConnectionManager
                connections={connections}
                onRefresh={fetchConnections}
              />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>

      {/* 工具详情对话框 */}
      <Dialog open={!!detailTool} onOpenChange={(o) => !o && setDetailTool(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle className="font-mono">{detailTool?.name}</DialogTitle>
            <DialogDescription>{detailTool?.description}</DialogDescription>
          </DialogHeader>
          {detailTool && (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-4 text-sm">
                <div className="p-3 rounded-lg bg-muted">
                  <p className="text-muted-foreground text-xs mb-1">今日调用</p>
                  <p className="font-bold">{detailTool.today_calls.toLocaleString()}</p>
                </div>
                <div className="p-3 rounded-lg bg-muted">
                  <p className="text-muted-foreground text-xs mb-1">成功率</p>
                  <p className="font-bold text-emerald-400">{detailTool.success_rate}%</p>
                </div>
                <div className="p-3 rounded-lg bg-muted">
                  <p className="text-muted-foreground text-xs mb-1">平均耗时</p>
                  <p className="font-bold">{detailTool.avg_latency_ms}ms</p>
                </div>
              </div>

              <div>
                <h4 className="text-sm font-medium mb-3">输入参数 Schema</h4>
                <div className="space-y-2">
                  {detailTool.inputSchema.map((param) => (
                    <div
                      key={param.name}
                      className="flex items-start gap-3 p-3 rounded-lg border bg-muted/30"
                    >
                      <div className="flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-sm font-medium">
                            {param.name}
                          </span>
                          <Badge variant="outline" className="text-xs h-5">
                            {param.type}
                          </Badge>
                          {param.required && (
                            <span className="text-red-400 text-xs">必填</span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground mt-1">
                          {param.description}
                        </p>
                        {param.default !== undefined && (
                          <p className="text-xs text-muted-foreground mt-1">
                            默认值: <code className="font-mono">{String(param.default)}</code>
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 工具调试面板 */}
      {debugTool && (
        <ToolDebugPanel
          tool={debugTool}
          open={!!debugTool}
          onOpenChange={(o) => !o && setDebugTool(null)}
        />
      )}
    </div>
  );
}
