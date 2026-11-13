'use client';

import { useState, useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Bell, Search, Menu, HelpCircle, LogOut, User, Settings, KeyRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Badge } from '@/components/ui/badge';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';

const pageTitles: Record<string, string> = {
  '/': '工作台',
  '/models': '模型管理',
  '/skills': '技能管理',
  '/tools': 'MCP 工具管理',
  '/workflow': 'Workflow 编排',
  '/chat': '对话界面',
  '/users': '用户管理',
  '/teams': '团队管理',
  '/system': '系统设置',
};

const ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  member: '成员',
  viewer: '查看者',
};

export function TopBar() {
  const pathname = usePathname();
  const router = useRouter();
  const [user, setUser] = useState<{ email: string; display_name: string; role: string } | null>(null);
  const [hasUnread, setHasUnread] = useState(true);

  const currentTitle =
    pageTitles[pathname] ||
    Object.entries(pageTitles).find(([p]) => pathname.startsWith(p))?.[1] ||
    '工作台';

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

  const handleLogout = async () => {
    await fetch('/api/v1/auth/logout', { method: 'POST' });
    router.push('/login');
    router.refresh();
  };

  const initials = user?.display_name
    ? user.display_name.slice(0, 2)
    : user?.email?.slice(0, 2).toUpperCase() || 'U';

  return (
    <header className="sticky top-0 z-30 flex h-14 items-center gap-4 border-b bg-background/80 px-4 backdrop-blur-sm">
      <Button variant="ghost" size="icon" className="h-9 w-9 lg:hidden">
        <Menu className="h-5 w-5" />
      </Button>

      <div className="flex items-center gap-2">
        <h1 className="text-base font-semibold">{currentTitle}</h1>
      </div>

      <div className="flex-1 max-w-md mx-4">
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="全局搜索..."
            className="pl-9 h-9 bg-muted/50 border-transparent focus:bg-background"
          />
          <kbd className="absolute right-2.5 top-1/2 -translate-y-1/2 hidden h-5 items-center gap-1 rounded border bg-background px-1.5 text-[10px] text-muted-foreground md:flex">
            ⌘ K
          </kbd>
        </div>
      </div>

      <div className="ml-auto flex items-center gap-1">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="h-9 w-9" title="帮助">
              <HelpCircle className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-72">
            <DropdownMenuLabel>使用帮助</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <div className="px-2 py-1.5 space-y-1.5 text-xs text-muted-foreground">
              <div className="flex items-center justify-between gap-4">
                <span>画布缩放</span>
                <kbd className="rounded border px-1.5 py-0.5 text-[10px]">Ctrl + 滚轮</kbd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <span>画布平移</span>
                <kbd className="rounded border px-1.5 py-0.5 text-[10px]">空格 + 拖拽</kbd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <span>删除节点</span>
                <kbd className="rounded border px-1.5 py-0.5 text-[10px]">选中后 Delete</kbd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <span>添加节点</span>
                <span>从左侧节点库拖入</span>
              </div>
            </div>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled className="text-xs whitespace-normal leading-snug">
              部署文档：项目根目录 README_openEuler_远程数据库部署.md
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu onOpenChange={(open) => open && setHasUnread(false)}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="h-9 w-9 relative" title="通知">
              <Bell className="h-4 w-4" />
              {hasUnread && (
                <span className="absolute top-2 right-2 h-2 w-2 rounded-full bg-red-500" />
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel>通知</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              <Bell className="mx-auto mb-1.5 h-4 w-4 opacity-40" />
              暂无新通知
            </div>
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className="h-9 px-2 gap-2 hover:bg-slate-800/50">
                <Avatar className="h-7 w-7 bg-slate-700">
                  <AvatarFallback className="text-xs bg-slate-700 text-slate-200">
                    {initials}
                  </AvatarFallback>
                </Avatar>
                <div className="hidden sm:flex flex-col items-start text-left">
                  <span className="text-sm font-medium text-slate-200 leading-tight">
                    {user?.display_name || '加载中...'}
                  </span>
                  <span className="text-xs text-slate-500 leading-tight">
                    {user ? ROLE_LABELS[user.role] || user.role : ''}
                  </span>
                </div>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel>
                <div className="flex flex-col">
                  <span className="text-sm font-medium text-slate-100">
                    {user?.display_name || '用户'}
                  </span>
                  <span className="text-xs text-slate-400">{user?.email || ''}</span>
                </div>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => router.push('/change-password')}>
                <KeyRound className="w-4 h-4 mr-2" />
                修改密码
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => router.push('/system')}>
                <Settings className="w-4 h-4 mr-2" />
                系统设置
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={handleLogout}
                className="text-red-400 focus:text-red-400 focus:bg-red-500/10"
              >
                <LogOut className="w-4 h-4 mr-2" />
                退出登录
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
      </div>
    </header>
  );
}
