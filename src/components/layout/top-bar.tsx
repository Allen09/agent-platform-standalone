'use client';

import { usePathname } from 'next/navigation';
import { Bell, Search, Menu, HelpCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';

const pageTitles: Record<string, string> = {
  '/models': '模型管理',
  '/skills': '技能管理',
  '/tools': 'MCP 工具管理',
  '/workflow': 'Workflow 编排',
  '/chat': '对话界面',
  '/system': '系统设置',
};

export function TopBar() {
  const pathname = usePathname();
  const currentTitle =
    pageTitles[pathname] ||
    Object.entries(pageTitles).find(([p]) => pathname.startsWith(p))?.[1] ||
    '工作台';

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
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="h-9 w-9">
                <HelpCircle className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>帮助文档</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="h-9 w-9 relative">
                <Bell className="h-4 w-4" />
                <span className="absolute top-2 right-2 h-2 w-2 rounded-full bg-red-500" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>通知</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    </header>
  );
}
