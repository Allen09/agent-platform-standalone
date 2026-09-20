import type { Metadata } from 'next';
import './globals.css';
import { AppSidebar } from '@/components/layout/app-sidebar';
import { TopBar } from '@/components/layout/top-bar';
import { SidebarProvider, SidebarInset } from '@/components/ui/sidebar';
import { Toaster } from '@/components/ui/sonner';

export const metadata: Metadata = {
  title: {
    default: '智能体归一管理平台',
    template: '%s | Agent Control Plane',
  },
  description:
    '企业级 AI 智能体统一管理平台，提供模型接入、技能管理、工具编排、工作流可视化与对话调试一站式中台。',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className="dark">
      <body className="antialiased">
        <SidebarProvider defaultOpen={true}>
          <AppSidebar />
          <SidebarInset>
            <TopBar />
            <main className="flex-1 p-6">{children}</main>
          </SidebarInset>
        </SidebarProvider>
        <Toaster position="top-right" richColors />
      </body>
    </html>
  );
}
