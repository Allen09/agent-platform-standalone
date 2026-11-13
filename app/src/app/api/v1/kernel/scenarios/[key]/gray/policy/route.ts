import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { getGrayPolicy, updateGrayPolicy } from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/scenarios/{key}/gray/policy
 * 读取灰度阈值（平台级配置，登录即可查看）。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const { key } = await params;
  const policy = await getGrayPolicy(key);
  return apiSuccess({ scenario_key: key, policy });
}

/**
 * PUT /api/v1/kernel/scenarios/{key}/gray/policy
 *
 * body: { min_samples?, max_error_rate?, max_p95_latency_ms?, auto_pause? }
 *
 * 阈值只有 admin 能改；改动写审计（带操作者租户）。
 * auto_pause 关闭后自动熔断只观测不动手，但风险由调用方承担。
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以修改灰度阈值', 403, 403);

  const { key } = await params;
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  const tenantId = tenantOf(actor);
  const audit = createAuditApi({ scenarioKey: key, tenantId });
  try {
    const policy = await updateGrayPolicy({
      scenarioKey: key,
      minSamples: body.min_samples === undefined ? undefined : Number(body.min_samples),
      maxErrorRate: body.max_error_rate === undefined ? undefined : Number(body.max_error_rate),
      maxP95LatencyMs:
        body.max_p95_latency_ms === undefined ? undefined : Number(body.max_p95_latency_ms),
      autoPause: body.auto_pause === undefined ? undefined : Boolean(body.auto_pause),
      actorId: actor.id,
    });
    await audit.append({
      category: 'state_changed',
      action: 'scenario.gray_policy_updated',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_scenario_gray_policy',
      resourceId: key,
      payload: {
        min_samples: policy.min_samples,
        max_error_rate: policy.max_error_rate,
        max_p95_latency_ms: policy.max_p95_latency_ms,
        auto_pause: policy.auto_pause,
      },
    });
    return apiSuccess({ scenario_key: key, policy });
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '灰度阈值更新失败', 1, 400);
  }
}
