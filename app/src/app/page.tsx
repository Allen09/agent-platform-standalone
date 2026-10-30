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
  ArrowUpRight,
  ArrowDownRight,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { queryDb } from '@/lib/db';

export const dynamic = 'force-dynamic';

const quickLinks = [
  { label: '模型管理', href: '/models', icon: Bot, desc: '接入与管理各类大模型' },
  { label: '技能管理', href: '/skills', icon: Sparkles, desc: '创建和复用 Agent 技能' },
  { label: '工具管理', href: '/tools', icon: Wrench, desc: 'MCP 工具注册与调试' },
  { label: 'Workflow', href: '/workflow', icon: Workflow, desc: '可视化工作流编排' },
  { label: '对话界面', href: '/chat', icon: MessageSquare, desc: '实时对话与调试' },
];

// ============ 审计 action → 中文描述 ============
const ACTION_LABELS: Record<string, { verb: string; type: 'model' | 'skill' | 'tool' | 'workflow' | 'agent' | 'auth' | 'user' | 'system' }> = {
  'model.create': { verb: '新增模型', type: 'model' },
  'model.update': { verb: '更新模型', type: 'model' },
  'model.delete': { verb: '删除模型', type: 'model' },
  'skill.create': { verb: '新增技能', type: 'skill' },
  'skill.update': { verb: '更新技能', type: 'skill' },
  'skill.delete': { verb: '删除技能', type: 'skill' },
  'workflow.create': { verb: '新增工作流', type: 'workflow' },
  'workflow.update': { verb: '更新工作流', type: 'workflow' },
  'workflow.delete': { verb: '删除工作流', type: 'workflow' },
  'workflow.publish': { verb: '发布工作流', type: 'workflow' },
  'workflow.run': { verb: '执行工作流', type: 'workflow' },
  'agent.create': { verb: '新建 Agent', type: 'agent' },
  'agent.update': { verb: '更新 Agent', type: 'agent' },
  'agent.publish': { verb: '发布 Agent', type: 'agent' },
  'agent.unpublish': { verb: '下线 Agent', type: 'agent' },
  'agent.key_create': { verb: '创建 API Key', type: 'agent' },
  'auth.login.success': { verb: '登录成功', type: 'auth' },
  'auth.login.failure': { verb: '登录失败', type: 'auth' },
  'auth.logout': { verb: '退出登录', type: 'auth' },
  'user.create': { verb: '创建用户', type: 'user' },
  'user.update': { verb: '更新用户', type: 'user' },
  'user.delete': { verb: '删除用户', type: 'user' },
  'tool.create': { verb: '新增工具', type: 'tool' },
  'tool.update': { verb: '更新工具', type: 'tool' },
  'tool.delete': { verb: '删除工具', type: 'tool' },
  'tool.connect': { verb: '连接工具', type: 'tool' },
};

function formatRelativeTime(ts: Date | string): string {
  const date = typeof ts === 'string' ? new Date(ts) : ts;
  const diffMs = Date.now() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return date.toLocaleDateString('zh-CN');
}

function formatCount(n: number): string {
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function formatMoney(n: number): string {
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ============ 真实数据查询 ============
async function loadDashboardData() {
  try {
    // 并行查四卡片
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);

    const [modelsCount, skillsCount, toolsCount, todayCallsRes, monthRes, prevMonthRes, byModelRes, activityRes] = await Promise.all([
      queryDb<{ count: string }>('SELECT COUNT(*) as count FROM models').catch(() => ({ rows: [{ count: '0' }], rowCount: 0 })),
      queryDb<{ count: string }>('SELECT COUNT(*) as count FROM skills').catch(() => ({ rows: [{ count: '0' }], rowCount: 0 })),
      queryDb<{ count: string }>('SELECT COUNT(*) as count FROM mcp_tools').catch(() => ({ rows: [{ count: '0' }], rowCount: 0 })),
      queryDb<{ count: string; spend: string }>(
        `SELECT COUNT(*)::text as count, COALESCE(SUM(cost),0)::text as spend FROM llm_usage_logs WHERE created_at >= $1 AND created_at <= $2`,
        [todayStart.toISOString(), now.toISOString()],
      ).catch(() => ({ rows: [{ count: '0', spend: '0' }], rowCount: 0 })),
      queryDb<{ spend: string; calls: string }>(
        `SELECT COALESCE(SUM(cost),0)::text as spend, COUNT(*)::text as calls FROM llm_usage_logs WHERE created_at >= $1 AND created_at <= $2`,
        [monthStart.toISOString(), now.toISOString()],
      ).catch(() => ({ rows: [{ spend: '0', calls: '0' }], rowCount: 0 })),
      queryDb<{ spend: string }>(
        `SELECT COALESCE(SUM(cost),0)::text as spend FROM llm_usage_logs WHERE created_at >= $1 AND created_at <= $2`,
        [prevMonthStart.toISOString(), prevMonthEnd.toISOString()],
      ).catch(() => ({ rows: [{ spend: '0' }], rowCount: 0 })),
      queryDb<{ model: string; spend: string }>(
        `SELECT COALESCE(model_alias, model_name) as model, COALESCE(SUM(cost),0)::text as spend
         FROM llm_usage_logs WHERE created_at >= $1 AND created_at <= $2
         GROUP BY 1 ORDER BY spend DESC LIMIT 5`,
        [monthStart.toISOString(), now.toISOString()],
      ).catch(() => ({ rows: [] as { model: string; spend: string }[], rowCount: 0 })),
      queryDb<{ ts: string; action: string; resource_type: string | null; resource_id: string | null; detail: unknown }>(
        `SELECT ts, action, resource_type, resource_id, detail FROM audit_logs
         WHERE result = 'success' ORDER BY ts DESC LIMIT 8`,
      ).catch(() => ({ rows: [], rowCount: 0 })),
    ]);

    const modelNum = parseInt(modelsCount.rows[0]?.count ?? '0', 10) || 0;
    const skillNum = parseInt(skillsCount.rows[0]?.count ?? '0', 10) || 0;
    const toolNum = parseInt(toolsCount.rows[0]?.count ?? '0', 10) || 0;
    const todayCalls = parseInt(todayCallsRes.rows[0]?.count ?? '0', 10) || 0;

    const monthSpend = parseFloat(monthRes.rows[0]?.spend ?? '0') || 0;
    const prevMonthSpend = parseFloat(prevMonthRes.rows[0]?.spend ?? '0') || 0;

    let monthChange = 0;
    let monthChangeLabel = '';
    if (prevMonthSpend > 0) {
      monthChange = ((monthSpend - prevMonthSpend) / prevMonthSpend) * 100;
      monthChangeLabel = `较上月 ${monthChange >= 0 ? '+' : ''}${monthChange.toFixed(1)}%`;
    } else if (monthSpend > 0) {
      monthChangeLabel = '首次统计';
    } else {
      monthChangeLabel = '本月暂无消耗';
    }

    const todayChange = ''; // 今日调用没有环比数据源
    const todayChangeLabel = todayCalls > 0 ? '今日调用量' : '暂无数据';

    // 模型占比
    const byModelRows = (byModelRes.rows as Array<{ model: string; spend: string }>)
      .map((r) => ({ model: String(r.model), spend: parseFloat(r.spend) || 0 }))
      .filter((r) => r.spend > 0);
    const modelColors = ['bg-blue-500', 'bg-violet-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500'];
    const totalModelSpend = byModelRows.reduce((a, b) => a + b.spend, 0);
    const modelDist = byModelRows.map((r, i) => ({
      name: r.model,
      percent: totalModelSpend > 0 ? Math.round((r.spend / totalModelSpend) * 100) : 0,
      color: modelColors[i % modelColors.length],
      spend: r.spend,
    }));
    // 加"其他"归并
    if (modelDist.length > 4) {
      const top4 = modelDist.slice(0, 4);
      const restPercent = modelDist.slice(4).reduce((a, b) => a + b.percent, 0);
      const restSpend = modelDist.slice(4).reduce((a, b) => a + b.spend, 0);
      top4.push({ name: '其他', percent: restPercent, color: 'bg-slate-500', spend: restSpend });
      modelDist.length = 0;
      modelDist.push(...top4);
    }

    // 活动列表
    const activities = (activityRes.rows as Array<{ ts: string; action: string; resource_type: string | null; resource_id: string | null; detail: unknown }>)
      .map((r) => {
        const meta = ACTION_LABELS[r.action];
        const verb = meta?.verb ?? r.action;
        const target = r.resource_id ?? '';
        // 尝试从 detail 里提取 name
        let displayTarget = target;
        if (r.detail && typeof r.detail === 'object') {
          const d = r.detail as Record<string, unknown>;
          if (d.name && typeof d.name === 'string') displayTarget = d.name;
          else if (d.label && typeof d.label === 'string') displayTarget = d.label;
        }
        return {
          verb,
          target: displayTarget,
          type: meta?.type ?? 'system',
          time: formatRelativeTime(r.ts),
          rawTs: r.ts,
        };
      });

    return {
      stats: [
        { label: '模型总数', value: formatCount(modelNum), change: '', icon: Bot, color: 'text-blue-400', sub: `共 ${modelNum} 个` },
        { label: '技能数量', value: formatCount(skillNum), change: '', icon: Sparkles, color: 'text-violet-400', sub: `共 ${skillNum} 个` },
        { label: '可用工具', value: formatCount(toolNum), change: '', icon: Wrench, color: 'text-emerald-400', sub: `共 ${toolNum} 个` },
        { label: '今日调用', value: formatCount(todayCalls), change: todayChangeLabel, icon: Zap, color: 'text-amber-400', sub: todayCalls > 0 ? `今日 ${todayCalls} 次` : '-' },
      ],
      monthSpend,
      monthChangeLabel,
      monthChange,
      modelDist,
      activities,
    };
  } catch (err) {
    console.error('[dashboard] loadDashboardData error:', err);
    return {
      stats: [
        { label: '模型总数', value: '-', change: '', icon: Bot, color: 'text-blue-400', sub: '' },
        { label: '技能数量', value: '-', change: '', icon: Sparkles, color: 'text-violet-400', sub: '' },
        { label: '可用工具', value: '-', change: '', icon: Wrench, color: 'text-emerald-400', sub: '' },
        { label: '今日调用', value: '-', change: '', icon: Zap, color: 'text-amber-400', sub: '' },
      ],
      monthSpend: 0,
      monthChangeLabel: '暂不可用',
      monthChange: 0,
      modelDist: [],
      activities: [],
    };
  }
}

export default async function HomePage() {
  const data = await loadDashboardData();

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
        {data.stats.map((stat) => (
          <Card key={stat.label} className="border">
            <CardContent className="p-5">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm text-muted-foreground">{stat.label}</p>
                  <p className="text-2xl font-bold mt-1">{stat.value}</p>
                  {stat.sub && (
                    <p className="text-xs text-muted-foreground mt-1 flex items-center gap-1">
                      {stat.change && stat.change !== '-' ? (
                        <>
                          <TrendingUp className="h-3 w-3 text-emerald-400" />
                          <span className="text-emerald-400">{stat.change}</span>
                        </>
                      ) : (
                        <span>{stat.sub}</span>
                      )}
                    </p>
                  )}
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
              <p className="text-3xl font-bold">¥{formatMoney(data.monthSpend)}</p>
              <p className="text-xs text-muted-foreground mt-1 flex items-center gap-1">
                {data.monthChange !== 0 && (
                  data.monthChange >= 0
                    ? <ArrowUpRight className="h-3 w-3 text-rose-400" />
                    : <ArrowDownRight className="h-3 w-3 text-emerald-400" />
                )}
                {data.monthChangeLabel}
              </p>
            </div>
            {data.modelDist.length > 0 ? (
              <div className="space-y-3">
                {data.modelDist.map((item) => (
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
            ) : (
              <p className="text-xs text-muted-foreground py-2">本月暂无调用记录</p>
            )}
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
          {data.activities.length > 0 ? (
            <div className="space-y-3">
              {data.activities.map((activity, idx) => (
                <div
                  key={idx}
                  className="flex items-center gap-3 p-3 rounded-lg hover:bg-muted/50 transition-colors"
                >
                  <div className="h-2 w-2 rounded-full bg-blue-500" />
                  <div className="flex-1">
                    <span className="text-sm">
                      <span className="font-medium">{activity.verb}</span>
                      {activity.target && (
                        <>
                          <span className="text-muted-foreground"> — </span>
                          <span className="text-muted-foreground">{activity.target}</span>
                        </>
                      )}
                    </span>
                  </div>
                  <span className="text-xs text-muted-foreground">{activity.time}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground py-4 text-center">暂无活动记录</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
