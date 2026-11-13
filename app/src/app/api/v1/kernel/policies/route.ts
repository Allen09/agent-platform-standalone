import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import {
  policyActorScope,
  resolvePolicyWriteTarget,
} from '@/kernel/policy/access';
import {
  listPolicyDefinitions,
  upsertPolicyDefinition,
  type PolicyScopeType,
  type PolicyStatus,
  type PolicyUpsertInput,
} from '@/kernel/policy/registry';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/policies
 *   策略库治理读模型：定义 + 规则 + revision + 生效范围。
 *   query: key / scope_type / scope_key / status
 *
 * POST /api/v1/kernel/policies
 *   新增或覆盖一条策略定义（同 key@version@scope 唯一）。
 *   这是「只改阈值、不发新版场景包」的写入口：场景包始终引用 key@version，
 *   规则正文存库，改完下一次求值即生效。
 *
 * 分层授权（详见 kernel/policy/access.ts）：
 *   - 平台管理员：读写全部作用域；
 *   - 租户管理员：只能读写 scope_type=tenant 且 scope_key=本租户；平台级策略对其不可见；
 *   - 其他角色：403。跨租户读写一律 403 并写审计。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const scope = policyActorScope(actor);
  const url = new URL(request.url);
  const requestedScopeType = textParam(url, 'scope_type');
  const requestedScopeKey = textParam(url, 'scope_key');
  const tenantId = tenantOf(actor);

  if (scope.kind === 'denied') {
    return apiError('仅管理员可查看策略库', 403, 403);
  }

  // 租户管理员：显式越权读取直接 403 + 审计，不接受「悄悄过滤」后返回空列表
  if (scope.kind === 'tenant') {
    const crossTenant =
      (requestedScopeType && requestedScopeType !== 'tenant') ||
      (requestedScopeKey && requestedScopeKey !== scope.tenantId);
    if (crossTenant) {
      await createAuditApi({ scenarioKey: 'policy.registry', tenantId })
        .append({
          category: 'error',
          action: 'policy.denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_policy',
          resourceId: requestedScopeType ?? requestedScopeKey ?? '*',
          result: 'denied',
          payload: {
            operation: 'list',
            requested_scope_type: requestedScopeType,
            requested_scope_key: requestedScopeKey,
            actor_tenant: scope.tenantId,
          },
        })
        .catch(() => undefined);
      return apiError('禁止跨租户读取策略', 403, 403);
    }
  }

  try {
    const items = await listPolicyDefinitions({
      key: textParam(url, 'key'),
      // 租户管理员只看本租户作用域；平台级策略对租户不可见（最小暴露）
      scopeType: scope.kind === 'tenant' ? 'tenant' : requestedScopeType,
      scopeKey: scope.kind === 'tenant' ? scope.tenantId : requestedScopeKey,
      status: textParam(url, 'status'),
    });
    return apiSuccess({
      items,
      total: items.length,
      visibility: scope.kind === 'platform' ? 'platform' : 'tenant',
      tenant_id: scope.kind === 'tenant' ? scope.tenantId : null,
    });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  let body: Partial<PolicyUpsertInput>;
  try {
    body = (await request.json()) as Partial<PolicyUpsertInput>;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  if (!body || typeof body.key !== 'string' || !Number.isInteger(body.version)) {
    return apiError('key 与 version 必填', 400, 400);
  }

  const tenantId = tenantOf(actor);
  const scope = policyActorScope(actor);
  const target = resolvePolicyWriteTarget(scope, {
    scopeType: body.scopeType ?? null,
    scopeKey: body.scopeKey ?? null,
  });
  if ('denied' in target) {
    if (scope.kind !== 'denied') {
      await createAuditApi({ scenarioKey: 'policy.registry', tenantId })
        .append({
          category: 'error',
          action: 'policy.denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_policy',
          resourceId: `${body.key}@${body.version}`,
          result: 'denied',
          payload: {
            operation: 'upsert',
            reason: target.denied,
            requested_scope_type: body.scopeType ?? null,
            requested_scope_key: body.scopeKey ?? null,
            actor_tenant: tenantId,
          },
        })
        .catch(() => undefined);
    }
    return apiError(target.denied, 403, 403);
  }

  const audit = createAuditApi({ scenarioKey: 'policy.registry', tenantId });
  try {
    const definition = await upsertPolicyDefinition(
      {
        key: body.key,
        version: body.version as number,
        scopeType: target.scopeType as PolicyScopeType,
        scopeKey: target.scopeKey,
        status: body.status as PolicyStatus | undefined,
        defaultDecision: body.defaultDecision,
        appliesWhen: body.appliesWhen ?? null,
        safetyLevel: body.safetyLevel,
        approverRole: body.approverRole ?? null,
        description: body.description ?? null,
        rules: body.rules ?? [],
      },
      actor.id,
    );

    await audit.append({
      category: 'decision',
      action: 'policy.updated',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_policy',
      resourceId: `${definition.key}@${definition.version}`,
      payload: {
        scope_type: definition.scopeType,
        scope_key: definition.scopeKey,
        revision: definition.revision,
        checksum: definition.checksum,
        rules: definition.rules.length,
        default_decision: definition.defaultDecision,
        status: definition.status,
        actor_scope: scope.kind,
      },
    });

    return apiSuccess({ definition });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
