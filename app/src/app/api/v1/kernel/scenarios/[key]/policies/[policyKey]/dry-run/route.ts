import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import {
  findAdmittedPack,
  loadPolicyFromDb,
  previewPolicy,
  validatePolicyCondition,
  type PolicyDecision,
  type PolicyDraft,
  type PolicyOperator,
  type PolicyRule,
  type ScenarioManifest,
} from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

const OPERATORS: PolicyOperator[] = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'contains',
  'exists',
  'absent',
];
const DECISIONS: PolicyDecision[] = ['pass', 'warn', 'reject', 'need_approval'];

interface DryRunBody {
  input?: unknown;
  version?: unknown;
  rules?: unknown;
  condition?: unknown;
  default?: unknown;
  tenant_id?: unknown;
}

function parseRules(raw: unknown): PolicyRule[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return 'rules 必须是非空数组';
  const rules: PolicyRule[] = [];
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return `rules[${index}] 必须是对象`;
    const rule = item as Record<string, unknown>;
    if (typeof rule.field !== 'string' || !rule.field) return `rules[${index}].field 必须是非空字符串`;
    if (!OPERATORS.includes(rule.op as PolicyOperator)) {
      return `rules[${index}].op 不合法（允许：${OPERATORS.join(', ')}）`;
    }
    rules.push({
      field: rule.field,
      op: rule.op as PolicyOperator,
      value: rule.value,
      message: typeof rule.message === 'string' ? rule.message : undefined,
    });
  }
  return rules;
}

async function loadManifest(scenarioKey: string): Promise<ScenarioManifest | null> {
  const admitted = findAdmittedPack(scenarioKey);
  if (admitted) return admitted.manifest;
  const { rows } = await queryDb<{ manifest: ScenarioManifest }>(
    `SELECT manifest FROM kernel_scenario_versions
     WHERE scenario_key = $1 AND is_current = TRUE LIMIT 1`,
    [scenarioKey],
  );
  return rows[0]?.manifest ?? null;
}

/**
 * POST /api/v1/kernel/scenarios/{key}/policies/{policyKey}/dry-run
 *
 * body: { input: object, version?: number, rules?: PolicyRule[], default?: decision, tenant_id?: string }
 *
 * 策略试跑：只做纯函数求值，不创建实例、不写业务表、不预扣配额。
 * 返回判定结果、每条规则的求值明细、命中的规则，以及是否走了默认分支，
 * 便于上线前判断策略改动的影响（可用 rules/default 传入候选版本做对比）。
 *
 * 试跑本身写审计（policy.dry_run），租户来自登录身份；
 * 显式传别的 tenant_id → 403 + 审计拒绝（admin 也不能跨租户）。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string; policyKey: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { key, policyKey } = await params;
  const tenantId = tenantOf(actor);
  const audit = createAuditApi({ scenarioKey: key, tenantId });

  let body: DryRunBody = {};
  try {
    body = (await request.json()) as DryRunBody;
  } catch {
    return apiError('请求体必须是 JSON');
  }

  if (body.tenant_id !== undefined && String(body.tenant_id) !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'policy.dry_run_cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_policy',
      resourceId: `${key}:${policyKey}`,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: body.tenant_id },
    });
    return apiError('不能试跑其它租户的策略', 403, 403);
  }

  const manifest = await loadManifest(key);
  if (!manifest) return apiError(`场景未准入或不存在：${key}`, 404, 404);

  const policy = (manifest.policies ?? []).find((p) => p.key === policyKey) ?? null;
  // 规则正文以策略库为准：库里改过阈值后，试跑结果必须和运行期判定一致
  const libraryPolicy = policy
    ? await loadPolicyFromDb({
        key: policyKey,
        version: policy.version,
        tenantId,
        scenarioKey: key,
      })
    : null;
  const effectivePolicy = libraryPolicy ?? policy;

  const candidateRules = body.rules === undefined ? null : parseRules(body.rules);
  if (typeof candidateRules === 'string') return apiError(candidateRules);

  const candidateCondition =
    body.condition === undefined
      ? undefined
      : validatePolicyCondition(body.condition);
  if (candidateCondition && candidateCondition.length > 0) {
    return apiError(
      `条件不合法：${candidateCondition[0].path} ${candidateCondition[0].message}`,
      400,
      400,
    );
  }

  if (!effectivePolicy && !candidateRules && body.condition === undefined) {
    return apiError(`场景未声明策略：${policyKey}`, 404, 404);
  }

  const requestedVersion = body.version === undefined ? null : Number(body.version);
  if (requestedVersion !== null && (!Number.isInteger(requestedVersion) || requestedVersion < 1)) {
    return apiError('version 必须是正整数');
  }
  if (
    !candidateRules &&
    requestedVersion !== null &&
    effectivePolicy &&
    requestedVersion !== effectivePolicy.version
  ) {
    return apiError(
      `策略版本不匹配：${policyKey}@${requestedVersion}（当前 ${effectivePolicy.version}）`,
      409,
      409,
    );
  }

  const fallbackDefault = body.default === undefined ? undefined : String(body.default);
  if (fallbackDefault !== undefined && !DECISIONS.includes(fallbackDefault as PolicyDecision)) {
    return apiError(`default 必须是 ${DECISIONS.join(' / ')}`);
  }

  if (!body.input || typeof body.input !== 'object' || Array.isArray(body.input)) {
    return apiError('input 必须是对象');
  }

  const draft = {
    key: policyKey,
    version: requestedVersion ?? effectivePolicy?.version ?? 1,
    rules: candidateRules ?? effectivePolicy?.rules ?? [],
    condition:
      body.condition === undefined
        ? effectivePolicy?.condition
        : (body.condition as PolicyDraft['condition']),
    default: (fallbackDefault as PolicyDecision | undefined) ?? effectivePolicy?.default,
  };
  const preview = await previewPolicy(draft, body.input as Record<string, unknown>, {
    tenantId,
    scenarioKey: key,
    instanceId:
      typeof (body.input as Record<string, unknown>).instance_id === 'string'
        ? ((body.input as Record<string, unknown>).instance_id as string)
        : null,
  });

  await audit.append({
    category: 'decision',
    action: 'policy.dry_run',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_policy',
    resourceId: `${key}:${policyKey}`,
    result: 'success',
    payload: {
      tenant_id: tenantId,
      scenario_key: key,
      policy_key: policyKey,
      version: preview.version,
      decision: preview.decision,
      decision_source: preview.decisionSource,
      default_decision: preview.defaultDecision,
      default_applied: preview.defaultApplied,
      hit_count: preview.hits.length,
      input_digest: preview.inputDigest,
      candidate_rules: Boolean(candidateRules),
    },
  });

  return apiSuccess({
    dry_run: true,
    side_effects: [],
    tenant_id: tenantId,
    scenario_key: key,
    policy_key: policyKey,
    version: preview.version,
    decision: preview.decision,
    decision_source: preview.decisionSource,
    default_decision: preview.defaultDecision,
    default_applied: preview.defaultApplied,
    hit_count: preview.hits.length,
    hits: preview.hits,
    rules: preview.rules,
    /** 条件树逐节点求值结果（含未命中分支），以及聚合值的计算过程 */
    condition_evaluation: preview.evaluation ?? null,
    aggregates: preview.aggregates ?? [],
    input_digest: preview.inputDigest,
    candidate_rules: Boolean(candidateRules),
    candidate_condition: body.condition !== undefined,
  });
}
