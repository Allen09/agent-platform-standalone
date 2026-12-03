'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Bot,
  Brain,
  Layers,
  Wrench,
  MessageSquare,
  Settings,
  Sparkles,
  Users,
  Building2,
  ScrollText,
  TrendingUp,
  Rocket,
  Store,
  FolderOpen,
  LogOut,
  Gauge,
  Server,
  Database,
  ShieldCheck,
  SlidersHorizontal,
  Boxes,
  ShieldOff,
  PlugZap,
  Inbox,
  Network,
} from 'lucide-react';
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarGroup,
  SidebarGroupLabel,
} from '@/components/ui/sidebar';
import { cn } from '@/lib/utils';
import { ADMIN_PAGES } from '@/lib/admin-pages';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';

interface NavItem {
  label: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
}

const navItems: Array<{ title: string; items: NavItem[] }> = [
  {
    title: '工作台',
    items: [
      { label: '模型管理', href: '/models', icon: Bot },
      { label: '机理模型', href: '/mechanism-models', icon: Gauge },
      { label: '运行服务', href: '/mechanism-runtimes', icon: Server },
      { label: '数据源管理', href: '/mechanism-data-sources', icon: Database },
      { label: '外部连接', href: '/kernel/external-connections', icon: PlugZap },
      { label: '外部死信', href: '/kernel/external-dead-letters', icon: Inbox },
      { label: '技能管理', href: '/skills', icon: Sparkles },
      { label: '工具管理', href: '/tools', icon: Wrench },
      { label: '智能体', href: '/agents', icon: Rocket },
      { label: '市场', href: '/marketplace', icon: Store },
      { label: '对话界面', href: '/chat', icon: MessageSquare },
      { label: '文件管理', href: '/files', icon: FolderOpen },
    ],
  },
  {
    title: '权限管理',
    items: [
      { label: '治理内核', href: '/kernel', icon: ShieldCheck },
      { label: '策略管理', href: '/kernel/policies', icon: SlidersHorizontal },
      { label: '场景工坊', href: '/kernel/scenario-factory', icon: Boxes },
      { label: '记忆管理', href: '/kernel/memories', icon: Brain },
      { label: '发布开关', href: '/kernel/release-control', icon: ShieldOff },
      { label: '解码自检', href: '/kernel/diagnostics', icon: Gauge },
      { label: '用户管理', href: '/users', icon: Users },
      { label: '组织架构', href: '/org-units', icon: Network },
      { label: '团队管理', href: '/teams', icon: Building2 },
      { label: '审计日志', href: '/audit', icon: ScrollText },
      { label: '成本监控', href: '/monitor', icon: TrendingUp },
    ],
  },
  {
    title: '系统',
    items: [
      { label: '系统设置', href: '/system', icon: Settings },
    ],
  },
];

const ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  member: '成员',
  viewer: '查看者',
};

export function AppSidebar() {
  const pathname = usePathname();
  const router = useRouter();
  const [user, setUser] = useState<{ email: string; display_name: string; role: string } | null>(null);

  useEffect(() => {
    fetch('/api/v1/auth/me')
      .then((r) => r.json())
      .then((data) => {
        if (data.code === 0) {
          setUser(data.data);
        }
      })
      .catch(() => {});
  }, []);

  const isAdmin = user?.role === 'admin';
  const initials = user?.display_name
    ? user.display_name.slice(0, 2)
    : user?.email?.slice(0, 2).toUpperCase() || 'U';

  const handleLogout = async () => {
    await fetch('/api/v1/auth/logout', { method: 'POST' });
    router.push('/login');
    router.refresh();
  };

  // 过滤 admin-only 菜单项（清单见 @/lib/admin-pages）
  const filteredNav = navItems
    .map((g) => ({
      ...g,
      items: g.items.filter((item) => !ADMIN_PAGES.includes(item.href as (typeof ADMIN_PAGES)[number]) || isAdmin),
    }))
    .filter((g) => g.items.length > 0);

  return (
    <Sidebar variant="inset" className="border-r">
      <SidebarHeader className="border-b px-4 py-3">
        <Link href="/" className="flex items-center gap-2 no-underline">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-blue-500 to-violet-500 text-white">
            <Layers className="h-5 w-5" />
          </div>
          <div className="flex flex-col">
            <span className="text-sm font-semibold">Agent Control</span>
            <span className="text-[10px] text-muted-foreground">归一管理平台</span>
          </div>
        </Link>
      </SidebarHeader>

      <SidebarContent>
        {filteredNav.map((group) => (
          <SidebarGroup key={group.title}>
            <SidebarGroupLabel>{group.title}</SidebarGroupLabel>
            <SidebarMenu>
              {group.items.map((item) => {
                const active = pathname.startsWith(item.href);
                return (
                  <SidebarMenuItem key={item.href}>
                    <SidebarMenuButton
                      asChild
                      isActive={active}
                      className={cn(
                        'relative transition-colors',
                        active &&
                          'bg-sidebar-accent text-sidebar-foreground before:absolute before:left-0 before:top-1/2 before:h-5 before:w-0.5 before:-translate-y-1/2 before:rounded-r before:bg-blue-500'
                      )}
                    >
                      <Link href={item.href}>
                        <item.icon className="h-4 w-4" />
                        <span>{item.label}</span>
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroup>
        ))}
      </SidebarContent>

      <SidebarFooter className="border-t p-3">
        <div className="flex items-center gap-2 rounded-lg p-2 hover:bg-sidebar-accent transition-colors">
          <Avatar className="h-8 w-8 bg-slate-700">
            <AvatarFallback className="text-xs bg-slate-700 text-slate-200">
              {initials}
            </AvatarFallback>
          </Avatar>
          <div className="flex flex-col flex-1 min-w-0">
            <span className="text-sm font-medium truncate">
              {user?.display_name || '加载中...'}
            </span>
            <span className="text-xs text-muted-foreground truncate">
              {user ? ROLE_LABELS[user.role] || user.role : ''}
            </span>
          </div>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  onClick={handleLogout}
                  className="p-1.5 rounded-md hover:bg-slate-700 text-slate-400 hover:text-slate-200 transition-colors"
                  aria-label="退出登录"
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent>退出登录</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
