import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { getSubscriptionApprovalSetting, setSubscriptionApprovalSetting } from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/scenarios/{key}/subscriptions/approval-settings
 * 读取本租户订阅审批设置（审批人、紧急通道是否开启）。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const { key } = await params;
  const tenantId = tenantOf(actor);
  const setting = await getSubscriptionApprovalSetting(tenantId);
  return apiSuccess({ tenant_id: tenantId, scenario_key: key, setting });
}

/**
 * PUT /api/v1/kernel/scenarios/{key}/subscriptions/approval-settings
 *
 * body: { emergency_enabled?: boolean, approver_user_id?: string|null }
 *
 * 紧急通道默认关闭；开启必须显式配置并写审计，之后每次紧急生效另有一条
 * `event_subscription.emergency_applied` 审计。
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以修改订阅审批设置', 403, 403);

  const { key } = await params;
  const tenantId = tenantOf(actor);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  const current = await getSubscriptionApprovalSetting(tenantId);
  const emergencyEnabled =
    body.emergency_enabled === undefined
      ? current.emergency_enabled
      : Boolean(body.emergency_enabled);
  const approverUserId =
    body.approver_user_id === undefined
      ? current.approver_user_id
      : body.approver_user_id === null
        ? null
        : String(body.approver_user_id);

  const setting = await setSubscriptionApprovalSetting({
    tenantId,
    emergencyEnabled,
    approverUserId,
    actorId: actor.id,
  });

  await createAuditApi({ scenarioKey: key, tenantId }).append({
    category: 'state_changed',
    action: 'event_subscription.approval_settings_updated',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_subscription_approval_setting',
    resourceId: tenantId,
    payload: {
      emergency_enabled: setting.emergency_enabled,
      approver_user_id: setting.approver_user_id,
      previous_emergency_enabled: current.emergency_enabled,
      previous_approver_user_id: current.approver_user_id,
    },
  });

  return apiSuccess({ tenant_id: tenantId, scenario_key: key, setting });
}
