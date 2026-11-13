import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { toErrorResponse } from '@/kernel/errors';
import {
  isPlatformAdmin,
  policyActorScope,
  resolvePolicyWriteTarget,
} from '@/kernel/policy/access';
import { listPolicyChangeRequests, submitPolicyChange, type PolicyRolloutMode } from '@/kernel/policy/changes';

export const runtime = 'nodejs';

/**
 * GET  /api/v1/kernel/policies/{key}/changes   变更单列表（status/key 过滤）
 * POST /api/v1/kernel/policies/{key}/changes   提交变更单（提交 → 审批 → 生效）
 *
 * 提交不改当前生效内容：审批通过后才写入 policy_defs（immediate）或进入灰度。
 * 灰度模式：percent（按租户稳定分桶）/ tenant（指定租户）/ immediate（立即全量）。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可查看策略变更单', 403, 403);
  const { key } = await params;

  const url = new URL(request.url);
  const requestedTenant = textParam(url, 'tenant_id');
  const tenantId = scope.kind === 'platform' ? (requestedTenant ?? scope.tenantId) : scope.tenantId;
  if (scope.kind === 'tenant' && requestedTenant && requestedTenant !== scope.tenantId) {
    return apiError('禁止跨租户查询策略变更单', 403, 403);
  }

  try {
    const items = await listPolicyChangeRequests({
      tenantId,
      key,
      status: textParam(url, 'status'),
    });
    return apiSuccess({ items, total: items.length, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

interface ChangeBody {
  version?: unknown;
  scopeType?: unknown;
  scopeKey?: unknown;
  changeType?: unknown;
  targetRevision?: unknown;
  status?: unknown;
  defaultDecision?: unknown;
  appliesWhen?: unknown;
  condition?: unknown;
  safetyLevel?: unknown;
  approverRole?: unknown;
  description?: unknown;
  rules?: unknown;
  rollout?: { mode?: unknown; percent?: unknown; tenantId?: unknown } | null;
  reason?: unknown;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可提交策略变更单', 403, 403);
  const { key } = await params;

  let body: ChangeBody;
  try {
    body = (await request.json()) as ChangeBody;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  if (!Number.isInteger(body.version)) return apiError('version 必填（正整数）', 400, 400);

  const target = resolvePolicyWriteTarget(scope, {
    scopeType: typeof body.scopeType === 'string' ? body.scopeType : null,
    scopeKey: typeof body.scopeKey === 'string' ? body.scopeKey : null,
  });
  if ('denied' in target) return apiError(target.denied, 403, 403);

  const changeType = body.changeType === 'rollback' ? 'rollback' : 'upsert';
  const rolloutRaw = body.rollout ?? null;
  const rolloutMode = (rolloutRaw?.mode ?? 'immediate') as PolicyRolloutMode;

  try {
    const change = await submitPolicyChange({
      key,
      version: Number(body.version),
      scopeType: target.scopeType,
      scopeKey: target.scopeKey,
      tenantId: scope.tenantId,
      actorId: actor.id,
      changeType,
      targetRevision:
        body.targetRevision === undefined ? undefined : Number(body.targetRevision),
      snapshot: {
        status: body.status as never,
        defaultDecision: body.defaultDecision as never,
        appliesWhen: body.appliesWhen as never,
        condition: body.condition as never,
        safetyLevel: body.safetyLevel as never,
        approverRole: body.approverRole as never,
        description: body.description as never,
        rules: body.rules as never,
      },
      rollout: {
        mode: rolloutMode,
        percent: rolloutRaw?.percent === undefined ? undefined : Number(rolloutRaw.percent),
        tenantId: typeof rolloutRaw?.tenantId === 'string' ? rolloutRaw.tenantId : undefined,
      },
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    return apiSuccess({ change, applied: false, requires_approval: true });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
