'use client';

import { useState } from 'react';
import {
  Server,
  RefreshCw,
  Plus,
  Link2,
  Link2Off,
  AlertCircle,
  Settings,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { toast } from 'sonner';
import { apiPost } from '@/lib/api';
import type { MCPConnection, MCPConnectionStatus } from '@/lib/types';

interface Props {
  connections: MCPConnection[];
  onRefresh: () => void;
}

const statusConfig: Record<MCPConnectionStatus, { label: string; color: string; icon: typeof Link2 }> = {
  connected: { label: '已连接', color: 'text-emerald-400', icon: Link2 },
  disconnected: { label: '已断开', color: 'text-muted-foreground', icon: Link2Off },
  error: { label: '错误', color: 'text-red-400', icon: AlertCircle },
};

const transportLabels: Record<string, string> = {
  stdio: 'STDIO',
  sse: 'SSE',
  streamable_http: 'Streamable HTTP',
};

export function ConnectionManager({ connections, onRefresh }: Props) {
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);

  const handleReconnect = async (id: string) => {
    setReconnectingId(id);
    try {
      const res = await apiPost(`/mcp/connections/${id}/reconnect`);
      if (res.code === 0) {
        toast.success('重连成功');
        onRefresh();
      } else {
        toast.error(res.msg);
      }
    } catch {
      toast.error('重连失败');
    } finally {
      setReconnectingId(null);
    }
  };

  return (
    <div className="p-6 space-y-4">
      <div className="flex justify-between items-center">
        <div>
          <h3 className="font-medium">MCP 服务连接</h3>
          <p className="text-sm text-muted-foreground">
            管理外部 MCP 服务器连接，支持 STDIO、SSE、Streamable HTTP 协议
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={onRefresh}>
            <RefreshCw className="h-4 w-4 mr-2" />
            刷新
          </Button>
          <Button size="sm" onClick={() => setAddDialogOpen(true)}>
            <Plus className="h-4 w-4 mr-2" />
            添加连接
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {connections.map((conn) => {
          const status = statusConfig[conn.status];
          const StatusIcon = status.icon;
          return (
            <Card key={conn.id} className="border">
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-3">
                    <div className={`p-2 rounded-lg ${
                      conn.status === 'connected'
                        ? 'bg-emerald-500/10'
                        : conn.status === 'error'
                        ? 'bg-red-500/10'
                        : 'bg-muted'
                    }`}>
                      <Server className={`h-5 w-5 ${status.color}`} />
                    </div>
                    <div>
                      <CardTitle className="text-base">{conn.name}</CardTitle>
                      <CardDescription className="text-xs flex items-center gap-2">
                        <Badge variant="outline" className="text-xs h-5">
                          {transportLabels[conn.transport] || conn.transport}
                        </Badge>
                        <span className={`flex items-center gap-1 ${status.color}`}>
                          <StatusIcon className="h-3 w-3" />
                          {status.label}
                        </span>
                      </CardDescription>
                    </div>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="text-sm">
                  <span className="text-muted-foreground text-xs">地址:</span>
                  <p className="font-mono text-xs truncate mt-0.5">
                    {conn.url || conn.command || '-'}
                  </p>
                </div>

                {conn.status === 'error' && conn.error_message && (
                  <div className="p-2 rounded-md bg-red-500/10 border border-red-500/20">
                    <p className="text-xs text-red-400 flex items-center gap-1">
                      <AlertCircle className="h-3 w-3" />
                      {conn.error_message}
                    </p>
                  </div>
                )}

                {conn.last_connected_at && (
                  <p className="text-xs text-muted-foreground">
                    最后连接: {new Date(conn.last_connected_at).toLocaleString('zh-CN')}
                  </p>
                )}

                <div className="flex gap-2 pt-2 border-t">
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1"
                    onClick={() => handleReconnect(conn.id)}
                    disabled={reconnectingId === conn.id}
                  >
                    {reconnectingId === conn.id ? (
                      <>
                        <RefreshCw className="h-3.5 w-3.5 mr-2 animate-spin" />
                        重连中...
                      </>
                    ) : (
                      <>
                        <RefreshCw className="h-3.5 w-3.5 mr-2" />
                        重新连接
                      </>
                    )}
                  </Button>
                  <Button variant="outline" size="sm" size-icon>
                    <Settings className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      <AddConnectionDialog
        open={addDialogOpen}
        onOpenChange={setAddDialogOpen}
        onAdded={() => {
          onRefresh();
          setAddDialogOpen(false);
        }}
      />
    </div>
  );
}

function AddConnectionDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: () => void;
}) {
  const [form, setForm] = useState({
    name: '',
    transport: 'sse',
    url: '',
    command: '',
    auth_type: 'none',
    auth_token: '',
  });

  const handleSave = async () => {
    if (!form.name) {
      toast.error('请输入连接名称');
      return;
    }
    const res = await apiPost('/mcp/connections', form);
    if (res.code === 0) {
      toast.success('连接创建成功');
      onAdded();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>添加 MCP 连接</DialogTitle>
          <DialogDescription>
            配置外部 MCP 服务器连接参数
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label>连接名称 *</Label>
            <Input
              placeholder="例如：数据库 MCP 服务"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>

          <div className="space-y-2">
            <Label>传输协议</Label>
            <Select
              value={form.transport}
              onValueChange={(v) => setForm({ ...form, transport: v })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="stdio">STDIO (本地进程)</SelectItem>
                <SelectItem value="sse">SSE (Server-Sent Events)</SelectItem>
                <SelectItem value="streamable_http">Streamable HTTP</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {form.transport === 'stdio' ? (
            <div className="space-y-2">
              <Label>启动命令</Label>
              <Input
                placeholder="npx @modelcontextprotocol/server-filesystem /data"
                value={form.command}
                onChange={(e) => setForm({ ...form, command: e.target.value })}
              />
            </div>
          ) : (
            <div className="space-y-2">
              <Label>服务 URL</Label>
              <Input
                placeholder="https://mcp-server.example.com/sse"
                value={form.url}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
              />
            </div>
          )}

          <div className="space-y-2">
            <Label>认证方式</Label>
            <Select
              value={form.auth_type}
              onValueChange={(v) => setForm({ ...form, auth_type: v })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">无认证</SelectItem>
                <SelectItem value="bearer">Bearer Token</SelectItem>
                <SelectItem value="apikey">API Key</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {form.auth_type !== 'none' && (
            <div className="space-y-2">
              <Label>认证 Token</Label>
              <Input
                type="password"
                placeholder="请输入认证 Token"
                value={form.auth_token}
                onChange={(e) => setForm({ ...form, auth_token: e.target.value })}
              />
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button onClick={handleSave}>创建连接</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
