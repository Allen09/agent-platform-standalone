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
  Search,
  MoreHorizontal,
  UserPlus,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Separator } from '@/components/ui/separator';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import type { ModelAlias } from '@/lib/types';
import { apiGet } from '@/lib/api';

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
                <UserManagement />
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

function UserManagement() {
  const users = [
    { id: 1, name: '张三', email: 'zhangsan@example.com', role: 'admin', status: 'active', last_login: '2024-01-15 10:30' },
    { id: 2, name: '李四', email: 'lisi@example.com', role: 'editor', status: 'active', last_login: '2024-01-14 15:20' },
    { id: 3, name: '王五', email: 'wangwu@example.com', role: 'viewer', status: 'active', last_login: '2024-01-13 09:00' },
    { id: 4, name: '赵六', email: 'zhaoliu@example.com', role: 'editor', status: 'disabled', last_login: '2024-01-10 14:00' },
  ];

  const roleColors: Record<string, string> = {
    admin: 'bg-red-500/10 text-red-400 border-red-500/20',
    editor: 'bg-blue-500/10 text-blue-400 border-blue-500/20',
    viewer: 'bg-gray-500/10 text-gray-400 border-gray-500/20',
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-lg font-semibold">用户管理</h3>
          <p className="text-sm text-muted-foreground">管理系统用户和 RBAC 角色权限</p>
        </div>
        <Button>
          <UserPlus className="h-4 w-4 mr-2" />
          添加用户
        </Button>
      </div>

      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input placeholder="搜索用户..." className="pl-9 max-w-md" />
      </div>

      <div className="border rounded-lg overflow-hidden">
        <table className="w-full">
          <thead className="bg-muted/50">
            <tr className="text-left text-sm">
              <th className="px-4 py-3 font-medium">用户</th>
              <th className="px-4 py-3 font-medium">角色</th>
              <th className="px-4 py-3 font-medium">状态</th>
              <th className="px-4 py-3 font-medium">最后登录</th>
              <th className="px-4 py-3 font-medium w-10"></th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id} className="border-t hover:bg-muted/30">
                <td className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <Avatar className="h-8 w-8">
                      <AvatarFallback>{user.name[0]}</AvatarFallback>
                    </Avatar>
                    <div>
                      <p className="text-sm font-medium">{user.name}</p>
                      <p className="text-xs text-muted-foreground">{user.email}</p>
                    </div>
                  </div>
                </td>
                <td className="px-4 py-3">
                  <Badge variant="outline" className={roleColors[user.role]}>
                    {user.role === 'admin' ? '管理员' : user.role === 'editor' ? '编辑者' : '查看者'}
                  </Badge>
                </td>
                <td className="px-4 py-3">
                  <Badge
                    variant="outline"
                    className={user.status === 'active' ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' : 'bg-gray-500/10 text-gray-400 border-gray-500/20'}
                  >
                    {user.status === 'active' ? '正常' : '禁用'}
                  </Badge>
                </td>
                <td className="px-4 py-3 text-sm text-muted-foreground">
                  {user.last_login}
                </td>
                <td className="px-4 py-3">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" className="h-8 w-8">
                        <MoreHorizontal className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem>编辑角色</DropdownMenuItem>
                      <DropdownMenuItem>重置密码</DropdownMenuItem>
                      <DropdownMenuItem className="text-red-500">
                        {user.status === 'active' ? '禁用用户' : '启用用户'}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Card className="bg-muted/30">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <Shield className="h-4 w-4" />
            RBAC 角色说明
          </CardTitle>
        </CardHeader>
        <CardContent className="text-sm space-y-2">
          <div className="flex items-start gap-2">
            <Badge variant="outline" className={roleColors.admin}>管理员</Badge>
            <span className="text-muted-foreground">拥有所有模块的完全访问权限，可管理用户和系统设置</span>
          </div>
          <div className="flex items-start gap-2">
            <Badge variant="outline" className={roleColors.editor}>编辑者</Badge>
            <span className="text-muted-foreground">可创建和编辑模型、技能、工具、Workflow，可进行对话</span>
          </div>
          <div className="flex items-start gap-2">
            <Badge variant="outline" className={roleColors.viewer}>查看者</Badge>
            <span className="text-muted-foreground">仅可查看模型、技能、工具列表和使用对话功能</span>
          </div>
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
