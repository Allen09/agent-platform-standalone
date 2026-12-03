'use client';

import { useState, useEffect } from 'react';
import {
  Bot,
  Shield,
  Users,
  Settings,
  Save,
  Plus,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import type { ModelAlias } from '@/lib/types';
import { apiGet } from '@/lib/api';
import { PERMISSION_CATALOG } from '@/lib/roles';
import Link from 'next/link';
import { useCurrentUser } from '@/hooks/use-current-user';

export default function SystemPage() {
  const [tab, setTab] = useState('agents');

  return (
    <div className="p-6 h-full overflow-y-auto">
      <div className="max-w-5xl mx-auto">
        <div className="mb-6">
          <h1 className="text-2xl font-bold">系统设置</h1>
          <p className="text-muted-foreground mt-1">管理 Agent 配置、用户权限与系统参数</p>
        </div>

        <Card>
          <Tabs value={tab} onValueChange={setTab}>
            <CardHeader className="pb-0">
              <TabsList className="bg-transparent h-10 p-0 gap-6 w-full justify-start border-b">
                <TabsTrigger
                  value="agents"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500 text-sm"
                >
                  <Bot className="h-4 w-4 mr-2" />
                  Agent 配置
                </TabsTrigger>
                <TabsTrigger
                  value="users"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500 text-sm"
                >
                  <Users className="h-4 w-4 mr-2" />
                  用户与权限
                </TabsTrigger>
                <TabsTrigger
                  value="settings"
                  className="data-[state=active]:bg-transparent data-[state=active]:shadow-none relative h-10 px-1 rounded-none border-b-2 border-transparent data-[state=active]:border-blue-500 text-sm"
                >
                  <Settings className="h-4 w-4 mr-2" />
                  系统设置
                </TabsTrigger>
              </TabsList>
            </CardHeader>

            <CardContent className="pt-6">
              <TabsContent value="agents" className="m-0 space-y-6">
                <AgentConfig />
              </TabsContent>
              <TabsContent value="users" className="m-0">
                <UsersTab />
              </TabsContent>
              <TabsContent value="settings" className="m-0">
                <SystemSettings />
              </TabsContent>
            </CardContent>
          </Tabs>
        </Card>
      </div>
    </div>
  );
}

function AgentConfig() {
  const [agentName, setAgentName] = useState('default-agent');
  // 初始为空，等别名列表加载完后自动取第一个启用的
  const [modelAlias, setModelAlias] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('你是一个有用的助手，请用中文回答用户的问题。');
  const [temperature, setTemperature] = useState(0.7);
  const [streaming, setStreaming] = useState(true);
  const [skills, setSkills] = useState(['code-review', 'data-analysis']);
  const [tools, setTools] = useState(['web_search', 'file_read', 'calculator']);

  // 从平台加载启用的模型别名
  const [modelAliases, setModelAliases] = useState<ModelAlias[]>([]);
  useEffect(() => {
    apiGet<ModelAlias[]>('/model-aliases').then((res) => {
      if (res.code === 0) {
        const enabled = (res.data || []).filter((a) => a.enabled);
        setModelAliases(enabled);
        // 如果当前值为空且有可用别名，自动选第一个
        setModelAlias((prev) => prev || enabled[0]?.alias || '');
      }
    }).catch(() => {});
  }, []);

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold mb-1">默认 Agent 配置</h3>
        <p className="text-sm text-muted-foreground">配置对话界面使用的默认 Agent</p>
      </div>

      <Separator />

      <div className="grid grid-cols-2 gap-6">
        <div className="space-y-2">
          <Label>Agent 名称</Label>
          <Input value={agentName} onChange={(e) => setAgentName(e.target.value)} />
        </div>
        <div className="space-y-2">
          <Label>模型别名</Label>
          <Select value={modelAlias} onValueChange={setModelAlias}>
            <SelectTrigger>
              <SelectValue placeholder="选择模型别名" />
            </SelectTrigger>
            <SelectContent>
              {modelAliases.length === 0 && (
                <SelectItem value="__none__" disabled>暂无启用的别名</SelectItem>
              )}
              {modelAliases.map((a) => (
                <SelectItem key={a.id} value={a.alias}>
                  {a.alias}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="space-y-2">
        <Label>系统提示词</Label>
        <Textarea
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          className="min-h-[120px] font-mono text-sm"
        />
      </div>

      <div className="grid grid-cols-2 gap-6">
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label>温度</Label>
            <span className="text-sm font-mono">{temperature}</span>
          </div>
          <input
            type="range"
            min="0"
            max="2"
            step="0.1"
            value={temperature}
            onChange={(e) => setTemperature(parseFloat(e.target.value))}
            className="w-full"
          />
        </div>
        <div className="space-y-2">
          <Label>流式输出</Label>
          <div className="flex items-center h-9">
            <Switch checked={streaming} onCheckedChange={setStreaming} />
            <span className="ml-3 text-sm text-muted-foreground">
              {streaming ? '启用' : '禁用'}
            </span>
          </div>
        </div>
      </div>

      <Separator />

      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-medium">技能列表</h4>
          <Badge variant="outline">{skills.length} 个</Badge>
        </div>
        <div className="flex flex-wrap gap-2">
          {skills.map((skill) => (
            <Badge key={skill} variant="secondary" className="gap-1.5 px-3 py-1">
              {skill}
              <button
                onClick={() => setSkills(skills.filter((s) => s !== skill))}
                className="hover:text-red-400"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </Badge>
          ))}
          <Button variant="outline" size="sm" className="h-6">
            <Plus className="h-3 w-3 mr-1" />
            添加技能
          </Button>
        </div>
      </div>

      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-medium">工具列表</h4>
          <Badge variant="outline">{tools.length} 个</Badge>
        </div>
        <div className="flex flex-wrap gap-2">
          {tools.map((tool) => (
            <Badge key={tool} variant="secondary" className="gap-1.5 px-3 py-1">
              {tool}
              <button
                onClick={() => setTools(tools.filter((t) => t !== tool))}
                className="hover:text-red-400"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </Badge>
          ))}
          <Button variant="outline" size="sm" className="h-6">
            <Plus className="h-3 w-3 mr-1" />
            添加工具
          </Button>
        </div>
      </div>

      <Separator />

      <div className="flex justify-end gap-2">
        <Button variant="outline">重置</Button>
        <Button onClick={() => alert('Agent 配置已保存！')}>
          <Save className="h-4 w-4 mr-2" />
          保存配置
        </Button>
      </div>
    </div>
  );
}

const ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  member: '成员',
  viewer: '查看者',
  support: '客服',
  compliance: '合规',
};

interface PermissionUser {
  id: string;
  email: string;
  display_name: string;
  role: string;
  status: string;
}

function UsersTab() {
  const { user, loading } = useCurrentUser();
  // 本 Tab 只读：仅 admin 给一个通往唯一用户管理入口 /users 的链接
  const isAdmin = !loading && user?.role === 'admin';
  const [permissionUsers, setPermissionUsers] = useState<PermissionUser[]>([]);

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    void apiGet<{ list: PermissionUser[] }>('/users', { page_size: 100 })
      .then((res) => {
        if (alive && res.code === 0) setPermissionUsers(res.data.list || []);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [isAdmin]);

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-semibold">角色与权限</h3>
          <p className="text-sm text-muted-foreground">
            此处仅展示 RBAC 角色说明，不提供用户数据的增删改；账号管理请前往「用户管理」
          </p>
        </div>
        {isAdmin && (
          <Button asChild>
            <Link href="/users">
              <Users className="h-4 w-4 mr-2" />
              前往用户管理
            </Link>
          </Button>
        )}
      </div>

      <Card className="bg-muted/30">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <Shield className="h-4 w-4" />
            RBAC 角色说明
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm space-y-3">
          <div className="flex items-start gap-2">
            <Badge variant="outline" className="bg-red-500/10 text-red-400 border-red-500/20">管理员</Badge>
            <span className="text-muted-foreground">
              可创建、修改、删除全部资源（模型、团队、工作流、运行服务、数据源等），可管理用户与系统设置。
            </span>
          </div>
          <div className="flex items-start gap-2">
            <Badge variant="outline" className="bg-blue-500/10 text-blue-400 border-blue-500/20">成员</Badge>
            <span className="text-muted-foreground">
              可创建资源，并可修改自己拥有的资源；不可修改他人资源，不可管理用户与系统设置。
            </span>
          </div>
          <div className="flex items-start gap-2">
            <Badge variant="outline" className="bg-gray-500/10 text-gray-400 border-gray-500/20">查看者</Badge>
            <span className="text-muted-foreground">
              只读，不可创建或修改任何资源，仅可查看列表与使用对话。
            </span>
          </div>
          <div className="flex items-start gap-2">
            <Badge variant="outline" className="bg-emerald-500/10 text-emerald-400 border-emerald-500/20">客服</Badge>
            <span className="text-muted-foreground">
              只读角色；仅在被显式授予「查看他人会话」权限时，可读取同租户内其他用户的会话。
            </span>
          </div>
          <div className="flex items-start gap-2">
            <Badge variant="outline" className="bg-amber-500/10 text-amber-400 border-amber-500/20">合规</Badge>
            <span className="text-muted-foreground">
              只读角色；仅在被显式授予「查看他人会话」权限时，可读取同租户内其他用户的会话。
            </span>
          </div>
        </CardContent>
      </Card>

      <Card className="bg-muted/30">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <Shield className="h-4 w-4" />
            会话查看权限
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm space-y-4">
          {PERMISSION_CATALOG.map((permission) => {
            const granted = permissionUsers.filter(
              (u) =>
                u.status === 'active' &&
                (permission.roles as readonly string[]).includes(u.role),
            );
            return (
              <div key={permission.key} className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{permission.name}</span>
                  <Badge variant="outline" className="font-mono text-xs">{permission.key}</Badge>
                </div>
                <p className="text-muted-foreground">{permission.description}</p>
                <div className="text-muted-foreground">
                  绑定角色：{permission.roles.map((r) => ROLE_LABELS[r] || r).join('、')}
                </div>
                <div className="text-muted-foreground">
                  已授予用户（{granted.length}）：
                  {granted.length > 0
                    ? granted.map((u) => u.display_name || u.email).join('、')
                    : '暂无'}
                </div>
                {!isAdmin && (
                  <div className="text-xs text-muted-foreground">授予名单仅管理员可见</div>
                )}
              </div>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}

function SystemSettings() {
  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold">系统设置</h3>
        <p className="text-sm text-muted-foreground">全局系统参数配置</p>
      </div>

      <Separator />

      <div className="grid grid-cols-2 gap-6">
        <Card className="bg-muted/30">
          <CardHeader>
            <CardTitle className="text-base">统计信息</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">总调用次数</span>
              <span className="font-mono">128,456</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">今日调用</span>
              <span className="font-mono">3,241</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">累计成本</span>
              <span className="font-mono">$1,234.56</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">活跃用户</span>
              <span className="font-mono">24</span>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-muted/30">
          <CardHeader>
            <CardTitle className="text-base">系统状态</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">服务状态</span>
              <Badge className="bg-emerald-500/20 text-emerald-400">运行中</Badge>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">数据库连接</span>
              <Badge className="bg-emerald-500/20 text-emerald-400">正常</Badge>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">Redis 连接</span>
              <Badge className="bg-emerald-500/20 text-emerald-400">正常</Badge>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">MCP 连接</span>
              <Badge className="bg-emerald-500/20 text-emerald-400">3/5 在线</Badge>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex justify-end gap-2 pt-4">
        <Button variant="outline">重置</Button>
        <Button>
          <Save className="h-4 w-4 mr-2" />
          保存设置
        </Button>
      </div>
    </div>
  );
}
