import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf, textParam } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import { policyActorScope } from '@/kernel/policy/access';
import {
  INTERLOCK_ACTIONS,
  INTERLOCK_SEVERITIES,
  listInterlockDefinitions,
  upsertInterlockDefinition,
  validateInterlockCondition,
  type InterlockAction,
  type InterlockSeverity,
} from '@/kernel/interlock';

export const runtime = 'nodejs';

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{2,80}$/;
const ROLES = ['admin', 'member', 'viewer'];

/** GET /api/v1/kernel/interlocks?enabled=true */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const url = new URL(request.url);
  const rawEnabled = textParam(url, 'enabled');
  try {
    const items = await listInterlockDefinitions(
      tenantOf(actor),
      rawEnabled === null ? null : rawEnabled === 'true',
    );
    return apiSuccess({ items, total: items.length, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** POST /api/v1/kernel/interlocks  新增或按 key 覆盖联锁定义（admin） */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (policyActorScope(actor).kind === 'denied') {
    return apiError('仅管理员可维护安全联锁', 403, 403);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }

  const interlockKey = String(body.interlock_key ?? '').trim();
  const name = String(body.name ?? '').trim();
  if (!KEY_PATTERN.test(interlockKey)) {
    return apiError('interlock_key 必须是字母开头的 3~80 位标识符', 400, 400);
  }
  if (!name) return apiError('name 必填', 400, 400);
  if (!body.condition || typeof body.condition !== 'object' || Array.isArray(body.condition)) {
    return apiError('condition 必须是条件树对象', 400, 400);
  }
  const issues = validateInterlockCondition(body.condition);
  if (issues.length > 0) {
    return apiError(`联锁条件不合法：${issues[0].path} ${issues[0].message}`, 400, 400);
  }
  const action = String(body.action ?? 'reject') as InterlockAction;
  if (!INTERLOCK_ACTIONS.includes(action)) {
    return apiError(`action 只能是 ${INTERLOCK_ACTIONS.join(' / ')}`, 400, 400);
  }
  const severity = String(body.severity ?? 'critical') as InterlockSeverity;
  if (!INTERLOCK_SEVERITIES.includes(severity)) {
    return apiError(`severity 只能是 ${INTERLOCK_SEVERITIES.join(' / ')}`, 400, 400);
  }
  const approverRole = String(body.approver_role ?? 'admin');
  if (!ROLES.includes(approverRole)) {
    return apiError('approver_role 只能是 admin / member / viewer', 400, 400);
  }
  const signalKeys = Array.isArray(body.signal_keys)
    ? body.signal_keys.map((item) => String(item))
    : [];

  const tenantId = tenantOf(actor);
  try {
    const definition = await upsertInterlockDefinition({
      tenantId,
      interlockKey,
      name,
      description: body.description === undefined ? null : String(body.description),
      scenarioKey: body.scenario_key === undefined ? null : String(body.scenario_key),
      policyKey: body.policy_key === undefined ? null : String(body.policy_key),
      policyVersion: body.policy_version === undefined ? 0 : Number(body.policy_version),
      lineId: body.line_id === undefined ? null : String(body.line_id),
      severity,
      action,
      requiresApproval: body.requires_approval === undefined ? true : Boolean(body.requires_approval),
      approverRole: approverRole as 'admin' | 'member' | 'viewer',
      condition: body.condition as Record<string, unknown>,
      signalKeys,
      enabled: body.enabled === undefined ? true : Boolean(body.enabled),
      createdBy: actor.id,
    });
    await createAuditApi({ scenarioKey: 'kernel.interlocks', tenantId })
      .append({
        category: 'decision',
        action: 'interlock.definition_upserted',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'safety_interlock',
        resourceId: definition.id,
        payload: {
          interlock_key: definition.interlock_key,
          action: definition.action,
          severity: definition.severity,
          version: definition.version,
          enabled: definition.enabled,
        },
      })
      .catch(() => undefined);
    return apiSuccess({ interlock: definition, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
