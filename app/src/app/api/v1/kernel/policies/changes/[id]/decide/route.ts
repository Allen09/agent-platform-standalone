import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import { isPlatformAdmin, policyActorScope } from '@/kernel/policy/access';
import { decidePolicyChange } from '@/kernel/policy/changes';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/policies/changes/{id}/decide
 * body: { action: 'approve' | 'reject', comment?, approval_version? }
 *
 * CAS：status=pending 且 approval_version 未被他人推进，否则 409。
 * 审批人只能是自己作用域内的管理员；跨租户 403 并写审计。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可审批策略变更', 403, 403);

  const { id } = await params;
  let body: { action?: unknown; comment?: unknown; approval_version?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  if (body.action !== 'approve' && body.action !== 'reject') {
    return apiError("action 只能是 'approve' 或 'reject'", 400, 400);
  }

  try {
    const change = await decidePolicyChange({
      id,
      action: body.action,
      comment: typeof body.comment === 'string' ? body.comment : null,
      actorId: actor.id,
      actorTenantId: tenantOf(actor),
      actorRole: actor.role,
      actorIsPlatform: isPlatformAdmin(actor),
      approvalVersion:
        body.approval_version === undefined ? undefined : Number(body.approval_version),
    });
    return apiSuccess({ change });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
