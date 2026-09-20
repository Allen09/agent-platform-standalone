'use client';

import { useEffect } from 'react';
import { AlertTriangle, RefreshCw, Home } from 'lucide-react';
import { Button } from '@/components/ui/button';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // 记录错误到控制台（生产环境可上报到监控系统）
    console.error('[Global Error Boundary]', error);
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 p-4">
      <div className="w-full max-w-md rounded-lg border border-slate-700 bg-slate-900 p-6 shadow-xl">
        <div className="flex items-center gap-3 mb-4">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-red-500/20">
            <AlertTriangle className="h-5 w-5 text-red-500" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-slate-100">
              页面出错了
            </h2>
            <p className="text-sm text-slate-400">
              发生了未预期的错误，请尝试刷新
            </p>
          </div>
        </div>

        <div className="mb-6 rounded-md bg-slate-800 p-3">
          <p className="font-mono text-xs text-slate-400 break-all">
            {error.message || '未知错误'}
          </p>
          {error.digest && (
            <p className="mt-1 font-mono text-xs text-slate-500">
              digest: {error.digest}
            </p>
          )}
        </div>

        <div className="flex gap-2">
          <Button onClick={reset} className="flex-1">
            <RefreshCw className="mr-2 h-4 w-4" />
            重试
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              window.location.href = '/';
            }}
          >
            <Home className="mr-2 h-4 w-4" />
            首页
          </Button>
        </div>
      </div>
    </div>
  );
}
