import { runReadinessChecks } from '@/lib/health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/health/ready
 *
 * 就绪探针：数据库连接、迁移版本、场景 bootstrap、队列可领取，四项全过返回 200；
 * 任一失败返回 503，并在 failing 中列出失败项（不返回连接串等敏感信息）。
 */
export async function GET() {
  const result = await runReadinessChecks();
  return Response.json(
    {
      ok: result.ready,
      probe: 'readiness',
      checked_at: result.checked_at,
      failing: result.failing,
      checks: result.checks,
    },
    {
      status: result.ready ? 200 : 503,
      headers: { 'cache-control': 'no-store' },
    },
  );
}
