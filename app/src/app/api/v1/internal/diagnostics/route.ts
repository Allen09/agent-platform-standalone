/**
 * 内部诊断路由：进程内存 / 活动句柄（含定时器）/ 连接池 / 本进程 PG 连接数 / tick 锁租约。
 *
 * 用途：排查 dev server 内存上涨与连接泄漏，验证"连接池只有一个、定时器不再重复注册"。
 * 安全：必须登录且为 admin；生产环境还须配置 DIAGNOSTICS_TOKEN 并用 x-diagnostics-token 请求头访问。
 * 未配置 token 时仅非 production 环境放行 token 校验（登录+admin 校验始终生效）。
 */
import { NextResponse } from 'next/server';
import { getCurrentUser, requireRole } from '@/lib/auth';
import { getDbPoolStats, queryDb } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function authorized(request: Request): boolean {
  const token = String(process.env.DIAGNOSTICS_TOKEN ?? '').trim();
  if (token) return (request.headers.get('x-diagnostics-token') ?? '') === token;
  return process.env.NODE_ENV !== 'production';
}

function activeHandleBreakdown(): Record<string, number> {
  const fn = (process as unknown as { _getActiveHandles?: () => Array<Record<string, unknown>> })._getActiveHandles;
  const handles = typeof fn === 'function' ? fn.call(process) : [];
  const out: Record<string, number> = {};
  for (const handle of handles) {
    const name = String(
      (handle as { constructor?: { name?: string } }).constructor?.name ?? typeof handle,
    );
    out[name] = (out[name] ?? 0) + 1;
  }
  return out;
}

export async function GET(request: Request) {
  const user = await getCurrentUser(request);
  if (!user) {
    return NextResponse.json({ code: 401, msg: '未登录或会话已过期', data: null }, { status: 401 });
  }
  const denied = requireRole(user, 'admin');
  if (denied) return denied;
  if (!authorized(request)) {
    return NextResponse.json({ code: 403, msg: 'diagnostics disabled', data: null }, { status: 403 });
  }
  const mem = process.memoryUsage();
  const data: Record<string, unknown> = {
    pid: process.pid,
    uptime_s: Math.round(process.uptime()),
    node_env: process.env.NODE_ENV ?? null,
    memory_mb: {
      rss: Number((mem.rss / 1024 / 1024).toFixed(2)),
      heap_total: Number((mem.heapTotal / 1024 / 1024).toFixed(2)),
      heap_used: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
      external: Number((mem.external / 1024 / 1024).toFixed(2)),
      array_buffers: Number((mem.arrayBuffers / 1024 / 1024).toFixed(2)),
    },
    active_handles: activeHandleBreakdown(),
  };

  try {
    data.pool = getDbPoolStats();
    const conns = await queryDb<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name LIKE 'agent-platform:%'",
    );
    data.pg_connections_with_app_name = Number(conns.rows[0]?.count ?? 0);
  } catch (err) {
    data.pool_error = err instanceof Error ? err.message : String(err);
  }

  try {
    const lease = await queryDb<{
      holder_pid: number | null;
      holder_instance: string | null;
      heartbeat_at: string | Date | null;
      stale: boolean;
    }>(
      `SELECT holder_pid, holder_instance, heartbeat_at,
              (heartbeat_at < now() - interval '60 seconds') AS stale
         FROM public.scheduler_leases WHERE lock_key = 740120260001`,
    );
    const row = lease.rows[0];
    data.tick_lease = row
      ? {
          holder_pid: row.holder_pid,
          holder_instance: row.holder_instance,
          heartbeat_at: row.heartbeat_at ? new Date(row.heartbeat_at as string).toISOString() : null,
          stale: Boolean(row.stale),
        }
      : null;
  } catch (err) {
    data.tick_lease_error = err instanceof Error ? err.message : String(err);
  }

  return NextResponse.json({ code: 0, msg: 'ok', data });
}
