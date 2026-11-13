import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { dispatchTenant, scanDeadLetterBacklog } from '@/kernel/notify';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/notifications/dispatch
 *
 * body: { limit?: number, scan?: boolean }
 *
 * 发送本租户全部到期投递（scheduler 每分钟也会自动执行一轮）。
 * scan=true 时先做一次死信积压扫描（达到阈值会额外产生一条通知）。
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以触发通知投递', 403, 403);

  const tenantId = tenantOf(actor);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const limit = Math.max(1, Math.min(Number(body.limit ?? 20) || 20, 100));
  const scan = body.scan === true;

  const scanned = scan ? await scanDeadLetterBacklog(tenantId) : null;
  const summary = await dispatchTenant(tenantId, limit);
  return apiSuccess({ tenant_id: tenantId, dead_letter_scan: scanned, dispatch: summary });
}
