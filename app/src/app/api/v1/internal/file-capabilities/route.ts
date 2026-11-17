/**
 * 内部预热路由：在 node 运行时注册文件能力（读盘 / PDF / DOCX / XLSX 解析）。
 *
 * 调度器位于 instrumentation 链路，不能直接引入 node-only 模块；进程冷启动后
 * 若首轮定时任务先于任何登录请求，可先访问本路由完成注册。中间件对本路由放行。
 */
import { NextResponse } from 'next/server';
import { getFileCapabilities } from '@/lib/file-capability';
import { registerFileCapabilities } from '@/lib/file-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  registerFileCapabilities();
  const caps = getFileCapabilities();
  return NextResponse.json({
    code: 0,
    msg: 'ok',
    data: {
      parse: Boolean(caps.parseFile),
      load: Boolean(caps.loadFileBytes),
    },
  });
}
