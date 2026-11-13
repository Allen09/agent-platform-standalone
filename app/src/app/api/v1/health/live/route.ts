import { KERNEL_API_VERSION } from '@/kernel/contracts';
import { recordLivenessCall } from '@/lib/health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/health/live
 *
 * 进程存活探针：不查数据库、不查队列，进程能响应即 200。
 */
export async function GET() {
  recordLivenessCall();
  return Response.json(
    {
      ok: true,
      probe: 'liveness',
      pid: process.pid,
      uptime_s: Math.round(process.uptime()),
      kernel_api: KERNEL_API_VERSION,
      checked_at: new Date().toISOString(),
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}
