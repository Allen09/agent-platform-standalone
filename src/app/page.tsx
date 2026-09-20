import Link from 'next/link';
import {
  Bot,
  Sparkles,
  Wrench,
  Workflow,
  MessageSquare,
  TrendingUp,
  DollarSign,
  Activity,
  Zap,
  ChevronRight,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';

const stats = [
  { label: '模型总数', value: '12', change: '+2', icon: Bot, color: 'text-blue-400' },
  { label: '技能数量', value: '36', change: '+5', icon: Sparkles, color: 'text-violet-400' },
  { label: '可用工具', value: '48', change: '+8', icon: Wrench, color: 'text-emerald-400' },
  { label: '今日调用', value: '12.5k', change: '+23%', icon: Zap, color: 'text-amber-400' },
];

const quickLinks = [
  { label: '模型管理', href: '/models', icon: Bot, desc: '接入与管理各类大模型' },
  { label: '技能管理', href: '/skills', icon: Sparkles, desc: '创建和复用 Agent 技能' },
  { label: '工具管理', href: '/tools', icon: Wrench, desc: 'MCP 工具注册与调试' },
  { label: 'Workflow', href: '/workflow', icon: Workflow, desc: '可视化工作流编排' },
  { label: '对话界面', href: '/chat', icon: MessageSquare, desc: '实时对话与调试' },
];

export default function HomePage() {
  return (
    <div className="space-y-6">
      {/* Hero */}
      <div className="relative overflow-hidden rounded-xl border bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 p-8">
        <div className="absolute top-0 right-0 h-64 w-64 bg-blue-500/20 rounded-full blur-3xl -translate-y-1/2 translate-x-1/2" />
        <div className="absolute bottom-0 left-1/3 h-48 w-48 bg-violet-500/20 rounded-full blur-3xl translate-y-1/2" />
        <div className="relative max-w-2xl">
          <Badge variant="secondary" className="mb-4 bg-blue-500/10 text-blue-400 hover:bg-blue-500/20 border-blue-500/20">
            v1.0 MVP
          </Badge>
          <h1 className="text-3xl font-bold mb-3">智能体归一管理平台</h1>
          <p className="text-muted-foreground mb-6">
            一站式 AI Agent 管理中台，统一接入模型、管理技能、编排工具、设计工作流，
            让智能体开发与运维变得简单高效。
          </p>
          <div className="flex gap-3">
            <Button asChild>
              <Link href="/models">
                开始使用
                <ChevronRight className="h-4 w-4 ml-1" />
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href="/workflow">
                <Workflow className="h-4 w-4 mr-2" />
                创建工作流
              </Link>
            </Button>
          </div>
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {stats.map((stat) => (
          <Card key={stat.label} className="border">
            <CardContent className="p-5">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm text-muted-foreground">{stat.label}</p>
                  <p className="text-2xl font-bold mt-1">{stat.value}</p>
                  <p className="text-xs text-emerald-400 mt-1 flex items-center gap-1">
                    <TrendingUp className="h-3 w-3" />
                    {stat.change}
                  </p>
                </div>
                <div className={`p-2 rounded-lg bg-muted ${stat.color}`}>
                  <stat.icon className="h-5 w-5" />
                </div>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Quick Links + Cost */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">快速入口</CardTitle>
            <CardDescription>点击进入各功能模块</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {quickLinks.map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  className="group flex items-center gap-3 p-4 rounded-lg border bg-card hover:bg-accent/50 transition-colors"
                >
                  <div className="p-2 rounded-lg bg-muted">
                    <link.icon className="h-5 w-5 text-blue-400" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-medium text-sm group-hover:text-blue-400 transition-colors">
                      {link.label}
                    </p>
                    <p className="text-xs text-muted-foreground truncate">
                      {link.desc}
                    </p>
                  </div>
                  <ChevronRight className="h-4 w-4 text-muted-foreground group-hover:text-foreground transition-colors" />
                </Link>
              ))}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <DollarSign className="h-4 w-4 text-emerald-400" />
              成本概览
            </CardTitle>
            <CardDescription>本月 Token 消耗</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <p className="text-3xl font-bold">$1,248.50</p>
              <p className="text-xs text-muted-foreground mt-1">
                较上月 +12.5%
              </p>
            </div>
            <div className="space-y-3">
              {[
                { name: 'GPT-4', percent: 45, color: 'bg-blue-500' },
                { name: 'Claude 3', percent: 30, color: 'bg-violet-500' },
                { name: 'GPT-3.5', percent: 15, color: 'bg-emerald-500' },
                { name: '其他', percent: 10, color: 'bg-amber-500' },
              ].map((item) => (
                <div key={item.name}>
                  <div className="flex justify-between text-xs mb-1">
                    <span>{item.name}</span>
                    <span className="text-muted-foreground">{item.percent}%</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                    <div
                      className={`h-full ${item.color} rounded-full`}
                      style={{ width: `${item.percent}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Activity */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Activity className="h-4 w-4 text-blue-400" />
            最近活动
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-3">
            {[
              { action: '新增模型', target: 'gpt-4o-mini', time: '5 分钟前', type: 'model' },
              { action: '发布技能', target: 'code-review-v2.1', time: '30 分钟前', type: 'skill' },
              { action: '工作流执行成功', target: 'customer-support-flow', time: '1 小时前', type: 'workflow' },
              { action: '工具上线', target: 'database-query', time: '2 小时前', type: 'tool' },
            ].map((activity, idx) => (
              <div
                key={idx}
                className="flex items-center gap-3 p-3 rounded-lg hover:bg-muted/50 transition-colors"
              >
                <div className="h-2 w-2 rounded-full bg-blue-500" />
                <div className="flex-1">
                  <span className="text-sm">
                    <span className="font-medium">{activity.action}</span>
                    <span className="text-muted-foreground"> — </span>
                    <span className="text-muted-foreground">{activity.target}</span>
                  </span>
                </div>
                <span className="text-xs text-muted-foreground">{activity.time}</span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
