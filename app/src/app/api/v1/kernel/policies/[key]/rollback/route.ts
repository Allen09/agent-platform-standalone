import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import {
  policyActorScope,
  policyReadable,
  resolvePolicyWriteTarget,
} from '@/kernel/policy/access';
import {
  listPolicyChanges,
  listPolicyDefinitions,
  rollbackPolicyDefinition,
} from '@/kernel/policy/registry';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/policies/{key}/rollback
 *   变更历史（before/after 快照 + 耗时），用于选择回滚目标。
 *
 * POST /api/v1/kernel/policies/{key}/rollback
 *   回滚到指定 revision（缺省上一版）。revision 继续递增，历史不被覆盖。
 *   body: { version, scope_type?, scope_key?, target_revision? }
 *
 * 分层授权：平台管理员可回滚任意作用域；租户管理员只能回滚本租户作用域，
 * 跨租户或平台级目标的读取/回滚一律 403 并写审计。
 */
export async function GET(request: Request, { params }: { params: Promise<{ key: string }> }) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const scope = policyActorScope(actor);
  if (scope.kind === 'denied') return apiError('仅管理员可查看策略变更历史', 403, 403);

  const { key } = await params;
  const url = new URL(request.url);
  const requestedScopeType = textParam(url, 'scope_type');
  const requestedScopeKey = textParam(url, 'scope_key');
  const tenantId = tenantOf(actor);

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
          resourceId: decodeURIComponent(key),
          result: 'denied',
          payload: {
            operation: 'changes',
            requested_scope_type: requestedScopeType,
            requested_scope_key: requestedScopeKey,
            actor_tenant: scope.tenantId,
          },
        })
        .catch(() => undefined);
      return apiError('禁止跨租户读取策略变更历史', 403, 403);
    }
  }

  const versionRaw = textParam(url, 'version');
  const version = versionRaw ? Number(versionRaw) : null;
  try {
    const items = await listPolicyChanges({
      key: decodeURIComponent(key),
      version: version !== null && Number.isFinite(version) ? version : null,
      scopeType: scope.kind === 'tenant' ? 'tenant' : requestedScopeType,
      scopeKey: scope.kind === 'tenant' ? scope.tenantId : requestedScopeKey,
      limit: Number(url.searchParams.get('limit') ?? 20),
    });
    return apiSuccess({
      items,
      total: items.length,
      visibility: scope.kind === 'platform' ? 'platform' : 'tenant',
    });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ key: string }> }) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { key } = await params;
  const policyKey = decodeURIComponent(key);
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const version = Number(body.version);
  if (!Number.isInteger(version)) return apiError('version 必填', 400, 400);

  const tenantId = tenantOf(actor);
  const scope = policyActorScope(actor);
  const target = resolvePolicyWriteTarget(scope, {
    scopeType: (body.scope_type as string | undefined) ?? null,
    scopeKey: (body.scope_key as string | undefined) ?? null,
  });
  if ('denied' in target) {
    if (scope.kind !== 'denied') {
      await createAuditApi({ scenarioKey: 'policy.registry', tenantId })
        .append({
          category: 'error',
          action: 'policy.denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_policy',
          resourceId: `${policyKey}@${version}`,
          result: 'denied',
          payload: {
            operation: 'rollback',
            reason: target.denied,
            requested_scope_type: body.scope_type ?? null,
            requested_scope_key: body.scope_key ?? null,
            actor_tenant: tenantId,
          },
        })
        .catch(() => undefined);
    }
    return apiError(target.denied, 403, 403);
  }

  const audit = createAuditApi({ scenarioKey: 'policy.registry', tenantId });
  try {
    // 先确认目标定义真实存在，并检查它是否落在调用者可见的作用域里：
    // 存在但不可见 → 403（跨租户/平台级），不存在 → 404。
    const definitions = (await listPolicyDefinitions({ key: policyKey })).filter(
      (item) => item.version === version,
    );
    if (definitions.length === 0) {
      return apiError(`策略不存在：${policyKey}@${version}`, 404, 404);
    }
    const readable = definitions.find((item) => policyReadable(scope, item));
    if (!readable) {
      await audit
        .append({
          category: 'error',
          action: 'policy.denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_policy',
          resourceId: `${policyKey}@${version}`,
          result: 'denied',
          payload: {
            operation: 'rollback',
            reason: '目标策略不在可操作作用域内',
            requested_scope_type: body.scope_type ?? null,
            requested_scope_key: body.scope_key ?? null,
            existing_scopes: definitions.map((item) => `${item.scopeType}/${item.scopeKey}`),
            actor_tenant: tenantId,
          },
        })
        .catch(() => undefined);
      return apiError('禁止回滚跨租户或平台级策略', 403, 403);
    }

    const definition = await rollbackPolicyDefinition({
      key: policyKey,
      version,
      scopeType: readable.scopeType,
      scopeKey: readable.scopeKey,
      targetRevision: body.target_revision === undefined ? null : Number(body.target_revision),
      actorId: actor.id,
    });
    await audit.append({
      category: 'decision',
      action: 'policy.rolled_back',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_policy',
      resourceId: `${definition.key}@${definition.version}`,
      payload: {
        scope_type: definition.scopeType,
        scope_key: definition.scopeKey,
        revision: definition.revision,
        target_revision: body.target_revision ?? definition.revision - 1,
        checksum: definition.checksum,
        actor_scope: scope.kind,
      },
    });
    return apiSuccess({ definition });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
