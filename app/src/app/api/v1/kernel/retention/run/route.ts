import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { runRetention } from '@/kernel/retention';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/retention/run
 *
 * body: { dry_run?: boolean, batch_size?: number }
 *
 * 只处理登录租户（admin 也不能跨租户）。每次执行写 `retention.executed` 审计，
 * 返回每种资源扫描 / 归档 / 删除 / 剩余行数，可据此判断是否需要再跑一轮。
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以执行保留策略', 403, 403);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const tenantId = tenantOf(actor);
  try {
    const result = await runRetention({
      tenantId,
      actor: { id: actor.id, role: actor.role },
      dryRun: body.dry_run === true,
      batchSize: body.batch_size === undefined ? undefined : Number(body.batch_size),
      cutoffOverride:
        typeof body.cutoff === 'string' && body.cutoff.trim() ? body.cutoff.trim() : null,
      source: 'manual',
    });
    return apiSuccess(result);
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '保留策略执行失败', 1, 500);
  }
}
