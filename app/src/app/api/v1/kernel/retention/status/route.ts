import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { getRetentionSchedulerStatus } from '@/kernel/retention/scheduler';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/retention/status
 *
 * 自动归档调度状态与最近一轮指标（仅管理员）：
 *   - enabled / interval_ms / batch_size：当前生效配置（env 解析结果）
 *   - last_tick_at / next_tick_at：进程内节流时间点
 *   - last_result：最近一轮按租户汇总的 archived / deleted / held / remaining / failed
 *
 * 指标口径与 `/api/v1/kernel/analytics?format=metric` 一致，可直接接监控抓取。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以查看保留调度状态', 403, 403);

  return apiSuccess({
    tenant_id: tenantOf(actor),
    scheduler: getRetentionSchedulerStatus(),
  });
}
