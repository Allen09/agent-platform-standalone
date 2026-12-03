import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import { listPolicySignalBindings, upsertPolicySignalBinding } from '@/kernel/interlock';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/policy-signals?policy_key= */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const url = new URL(request.url);
  try {
    const items = await listPolicySignalBindings(tenantOf(actor), textParam(url, 'policy_key'));
    return apiSuccess({ items, total: items.length, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * POST /api/v1/kernel/policy-signals
 * body: { policy_key, policy_version?, scenario_key?, model_id, version_policy?, pinned_version?,
 *         input_mapping?, output_prefix?, enabled? }
 *
 * 把已发布机理模型挂到策略上：求值时先算模型，再以 mechanism.<prefix> 注入规则输入。
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (policyActorScope(actor).kind === 'denied') {
    return apiError('仅管理员可维护策略信号绑定', 403, 403);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  const policyKey = String(body.policy_key ?? '').trim();
  const modelId = String(body.model_id ?? '').trim();
  if (!policyKey) return apiError('policy_key 必填', 400, 400);
  if (!modelId) return apiError('model_id 必填', 400, 400);
  const versionPolicy = body.version_policy === 'pinned' ? 'pinned' : 'latest_published';
  if (versionPolicy === 'pinned' && !Number.isInteger(Number(body.pinned_version))) {
    return apiError('version_policy=pinned 时必须提供 pinned_version', 400, 400);
  }
  const inputMapping =
    body.input_mapping && typeof body.input_mapping === 'object' && !Array.isArray(body.input_mapping)
      ? (body.input_mapping as Record<string, unknown>)
      : {};

  const tenantId = tenantOf(actor);
  try {
    const binding = await upsertPolicySignalBinding({
      tenantId,
      policyKey,
      policyVersion: body.policy_version === undefined ? 0 : Number(body.policy_version),
      scenarioKey: body.scenario_key === undefined ? null : String(body.scenario_key),
      modelId,
      versionPolicy,
      pinnedVersion:
        body.pinned_version === undefined || body.pinned_version === null
          ? null
          : Number(body.pinned_version),
      inputMapping,
      outputPrefix: body.output_prefix === undefined ? null : String(body.output_prefix),
      enabled: body.enabled === undefined ? true : Boolean(body.enabled),
      createdBy: actor.id,
    });
    await createAuditApi({ scenarioKey: 'kernel.interlocks', tenantId })
      .append({
        category: 'decision',
        action: 'policy_signal.binding_upserted',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'policy_signal_binding',
        resourceId: `${tenantId}:${policyKey}:${modelId}`,
        payload: { policy_key: policyKey, model_id: modelId, version_policy: versionPolicy },
      })
      .catch(() => undefined);
    return apiSuccess({ binding, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
