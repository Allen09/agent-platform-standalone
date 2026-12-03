import type {
  ManifestPolicy,
  PolicyApi,
  PolicyArbitration,
  PolicyDecision,
  PolicyHit,
  PolicyOperator,
  PolicyResult,
  PolicyRule,
  Role,
  SafetyLevel,
  ScenarioManifest,
} from '../contracts';
import { KernelError } from '../errors';
import { queryDb } from '@/lib/db';
import { resolveRolloutRevision } from './changes';
import { getPolicyRevisionSnapshot } from './registry';
import { pickField, sha256, stableStringify } from '../util';
import {
  collectAggregateDetails,
  collectConditionHits,
  evaluatePolicyCondition,
  evaluateRuleState,
  flattenConditionLeaves,
  ruleViolated,
  validatePolicyCondition,
  type AggregateDetail,
  type ConditionEvaluation,
  type PolicyCondition,
} from './conditions';
import {
  inputFieldsForPolicy,
  isSignalInputField,
  OPTIONAL_RUNTIME_FIELDS,
  scenarioInputContract,
} from '../scenario/input-contract';

export type { PolicyDecision };
export {
  collectAggregateDetails,
  collectConditionHits,
  evaluatePolicyCondition,
  flattenConditionLeaves,
  validatePolicyCondition,
  type AggregateDetail,
  type ConditionEvaluation,
  type ConditionIssue,
  type PolicyCondition,
} from './conditions';

const DEFAULT_SAFETY_LEVEL: SafetyLevel = 'medium';
const DEFAULT_APPROVER: Role = 'admin';

function toArbitrationDecision(decision: PolicyDecision): PolicyArbitration['decision'] {
  if (decision === 'reject') return 'reject';
  if (decision === 'need_approval') return 'require_approval';
  return 'allow';
}

export interface PolicyEvalContext {
  tenantId?: string | null;
  scenarioKey?: string | null;
  instanceId?: string | null;
}

/**
 * 三态仲裁（生产闸门与试跑共用同一实现）。
 *
 * 语义：
 *   - applies_when 未命中 → 策略不适用于本次输入，直接放行（applicable=false）；
 *   - 声明了 condition 时，以条件树整体命中与否为准（and/or 嵌套、时间窗 / 频率聚合）；
 *   - 命中 hard 规则 → 按策略 default 处置（缺省 reject）；
 *   - 只命中 soft 规则 → 固定转人工确认（软拦截），审批角色取规则级 > 策略级 > admin；
 *   - 无命中 → 放行。
 */
export async function arbitratePolicy(
  policy: ManifestPolicy,
  input: Record<string, unknown>,
  ctx?: PolicyEvalContext,
): Promise<PolicyArbitration> {
  const inputDigest = sha256(stableStringify(input));
  const safetyLevel = policy.safety_level ?? DEFAULT_SAFETY_LEVEL;
  const base = {
    policyKey: policy.key,
    version: policy.version,
    inputDigest,
    safetyLevel,
  };

  const hits: PolicyHit[] = [];
  let evaluation: ConditionEvaluation | undefined;
  let evaluationMatched: boolean | undefined;

  if (policy.applies_when) {
    const appliesState = evaluateRuleState(policy.applies_when, input);
    if (appliesState === 'violation') {
      return {
        ...base,
        decision: 'allow',
        hits: [],
        constraintNote: null,
        approvalRequiredBy: null,
        softBlocked: false,
        applicable: false,
      };
    }
    if (appliesState === 'missing' && !OPTIONAL_RUNTIME_FIELDS.has(policy.applies_when.field)) {
      // 缺字段不能判定“不适用”，按 fail-closed 记录一条硬命中
      hits.push({
        ruleIndex: -1,
        field: policy.applies_when.field,
        op: policy.applies_when.op,
        expected: policy.applies_when.value,
        actual: undefined,
        message: `策略 ${policy.key} 的适用条件字段缺失：${policy.applies_when.field}，按 fail-closed 拒绝`,
        severity: 'hard',
      });
    }
  }

  if (policy.condition) {
    const issues = validatePolicyCondition(policy.condition);
    if (issues.length > 0) {
      throw new KernelError('POLICY_CONDITION_INVALID', `策略条件不合法：${issues[0].message}`, {
        details: { policyKey: policy.key, version: policy.version, issues },
      });
    }
    const tenantId =
      ctx?.tenantId ??
      (typeof input.tenant_id === 'string' ? input.tenant_id : 't-default');
    const scenarioKey =
      ctx?.scenarioKey ??
      (typeof input.scenario_key === 'string' ? input.scenario_key : 'unknown');
    evaluation = await evaluatePolicyCondition(policy.condition, {
      input,
      tenantId,
      scenarioKey,
      instanceId: ctx?.instanceId ?? null,
    });
    evaluationMatched = evaluation.matched;
    if (evaluation.matched) hits.push(...collectConditionHits(evaluation));
  } else {
    for (let index = 0; index < policy.rules.length; index += 1) {
      const rule = policy.rules[index];
      if (!ruleViolated(rule, input)) continue;
      const actual = pickField(input, rule.field);
      const missing = actual === undefined || actual === null;
      hits.push({
        ruleIndex: index,
        field: rule.field,
        op: rule.op,
        expected: rule.value,
        actual,
        message:
          rule.message ??
          (missing && rule.op !== 'absent'
            ? `字段 ${rule.field} 缺失，按 fail-closed 判定命中`
            : undefined),
        severity: rule.severity ?? 'hard',
        approver_role: rule.approver_role,
      });
    }
  }

  const hardHits = hits.filter((hit) => (hit.severity ?? 'hard') === 'hard');
  const softHits = hits.filter((hit) => hit.severity === 'soft');
  const approverFromRule =
    softHits.find((hit) => hit.approver_role)?.approver_role ?? null;

  let decision: PolicyArbitration['decision'] = 'allow';
  let softBlocked = false;
  if (hardHits.length > 0) {
    decision = toArbitrationDecision(policy.default ?? 'reject');
  } else if (softHits.length > 0) {
    decision = 'require_approval';
    softBlocked = true;
  }

  const approvalRequiredBy =
    decision === 'require_approval'
      ? (approverFromRule ?? policy.approver_role ?? DEFAULT_APPROVER)
      : null;

  const noteSource = softHits.length > 0 && hardHits.length === 0 ? softHits : hits;
  const constraintNote =
    decision === 'allow' || noteSource.length === 0
      ? null
      : `${softBlocked ? '软拦截：' : ''}${noteSource.map(hitMessageFromHit).join('；')}`;

  return {
    ...base,
    decision,
    hits,
    constraintNote,
    approvalRequiredBy,
    softBlocked,
    applicable: true,
    ...(evaluation ? { evaluation, evaluationMatched } : {}),
  };
}

function hitMessageFromHit(hit: PolicyHit): string {
  if (hit.message) return hit.message;
  if (hit.actual === undefined && hit.op !== 'absent' && hit.op !== 'exists') {
    return `字段 ${hit.field} 缺失，按 fail-closed 判定命中`;
  }
  const expected = hit.expected === undefined ? '' : ` ${stableStringify(hit.expected)}`;
  const where = hit.path ? `（路径 ${hit.path}）` : '';
  return `${hit.field} 不满足 ${hit.op}${expected}${where}`;
}

export type PolicyDec = PolicyResult['decision'];

/** 单条规则的求值明细（试跑用：命中/未命中都留在结果里） */
export interface PolicyRuleEvaluation {
  ruleIndex: number;
  /** condition 模式下为条件树路径；扁平规则为空 */
  path?: string;
  source?: 'rule' | 'condition';
  field: string;
  op: PolicyOperator;
  expected: unknown;
  actual: unknown;
  /** true = 该规则命中（违反） */
  matched: boolean;
  severity: 'hard' | 'soft';
  message?: string;
}

export interface PolicyPreview {
  policyKey: string;
  version: number;
  /** 历史四值判定（兼容 dry-run 与既有调用方） */
  decision: PolicyDecision;
  hits: PolicyHit[];
  rules: PolicyRuleEvaluation[];
  inputDigest: string;
  /** 命中规则时才会生效的默认分支 */
  defaultDecision: PolicyDecision;
  /** 本次判定是否走了默认分支 */
  defaultApplied: boolean;
  /** no_hits_pass = 无命中直接放行；default = 走策略声明的默认分支 */
  decisionSource: 'no_hits_pass' | 'default';
  /** 三态仲裁（新增） */
  arbitration: PolicyArbitration;
  /** 条件树逐节点求值结果（含未命中分支），扁平规则策略为空 */
  evaluation?: ConditionEvaluation;
  /** 时间窗 / 频率聚合的算法明细（query、params、行数、聚合值） */
  aggregates?: AggregateDetail[];
}

export interface PolicyDraft {
  key: string;
  version: number;
  rules: PolicyRule[];
  condition?: PolicyCondition;
  default?: PolicyDecision;
  applies_when?: PolicyRule;
  safety_level?: SafetyLevel;
  approver_role?: Role;
}

/**
 * 求值（生产判定与试跑共用同一实现）。
 *
 * 语义与 evaluate 完全一致：
 *   - 无命中 → pass（不走默认分支）；
 *   - hard 命中 → policy.default ?? 'reject'；
 *   - 仅 soft 命中 → need_approval（软拦截）。
 * 试跑只是把「每条规则 / 条件叶子的求值明细」和「默认分支是否生效」一并返回，不写任何状态。
 */
export async function previewPolicy(
  policy: PolicyDraft,
  input: Record<string, unknown>,
  ctx?: PolicyEvalContext,
): Promise<PolicyPreview> {
  const arbitration = await arbitratePolicy(policy as ManifestPolicy, input, ctx);
  const hits = arbitration.hits;
  const rules: PolicyRuleEvaluation[] = policy.condition
    ? flattenConditionLeaves(arbitration.evaluation as ConditionEvaluation).map((leaf, index) => ({
        ruleIndex: index,
        path: leaf.path,
        source: 'condition' as const,
        field: leaf.field,
        op: leaf.op as PolicyOperator,
        expected: leaf.expected,
        actual: leaf.actual,
        matched: leaf.matched,
        severity: leaf.severity,
      }))
    : policy.rules.map((rule, index) => ({
        ruleIndex: index,
        source: 'rule' as const,
        field: rule.field,
        op: rule.op,
        expected: rule.value,
        actual: pickField(input, rule.field),
        matched: ruleViolated(rule, input),
        severity: rule.severity ?? 'hard',
        message: rule.message,
      }));

  const defaultDecision: PolicyDecision = policy.default ?? 'reject';
  const defaultApplied = hits.some((hit) => (hit.severity ?? 'hard') === 'hard');
  const decision: PolicyDecision =
    arbitration.decision === 'allow' ? 'pass' : arbitration.decision === 'reject' ? 'reject' : 'need_approval';

  return {
    policyKey: policy.key,
    version: policy.version,
    decision,
    hits,
    rules,
    inputDigest: arbitration.inputDigest,
    defaultDecision,
    defaultApplied,
    decisionSource: defaultApplied ? 'default' : 'no_hits_pass',
    arbitration,
    ...(arbitration.evaluation
      ? {
          evaluation: arbitration.evaluation,
          aggregates: collectAggregateDetails(arbitration.evaluation),
        }
      : {}),
  };
}

interface PolicyDefRow {
  id: string;
  key: string;
  version: number;
  default_decision: PolicyDecision;
  applies_when: PolicyRule | null;
  condition: PolicyCondition | null;
  safety_level: SafetyLevel | null;
  approver_role: Role | null;
}

interface PolicyRuleRow {
  field: string;
  op: PolicyOperator;
  value: unknown;
  severity: 'hard' | 'soft' | null;
  approver_role: Role | null;
  message: string | null;
}

/**
 * 从策略库加载生效规则（K2 表化）。
 *
 * 作用域优先级：tool > scenario > tenant > global。
 * 只认同 key@version 的 active 定义；找不到时回退 manifest 内联声明，
 * 保证「库表化后旧场景照常跑」。
 */
export async function loadPolicyFromDb(input: {
  key: string;
  version: number;
  tenantId?: string | null;
  scenarioKey?: string | null;
  tool?: string | null;
}): Promise<ManifestPolicy | null> {
  const { key, version } = input;
  const { rows } = await queryDb<PolicyDefRow>(
    `SELECT id, key, version, default_decision, applies_when, condition, safety_level, approver_role
       FROM policy_defs
      WHERE key = $1 AND version = $2 AND status = 'active'
        AND (
          scope_type = 'global'
          OR (scope_type = 'tenant' AND scope_key = $3)
          OR (scope_type = 'scenario' AND scope_key = $4)
          OR (scope_type = 'tool' AND scope_key = $5)
        )
      ORDER BY CASE scope_type
                 WHEN 'tool' THEN 3
                 WHEN 'scenario' THEN 2
                 WHEN 'tenant' THEN 1
                 ELSE 0
               END DESC
      LIMIT 1`,
    [key, version, input.tenantId ?? '*', input.scenarioKey ?? '*', input.tool ?? '*'],
  );
  const def = rows[0];
  if (!def) return null;

  // 灰度：活动放量且本租户被覆盖时，用新修订内容求值；否则继续读 policy_defs（旧修订）
  const rollout = await resolveRolloutRevision(def.id, input.tenantId ?? null, key);
  if (rollout) {
    const snapshot = await getPolicyRevisionSnapshot(def.id, rollout.revision);
    if (snapshot) {
      return {
        key: def.key,
        version: Number(def.version),
        default: snapshot.default_decision,
        applies_when: snapshot.applies_when ?? undefined,
        condition: snapshot.condition ?? undefined,
        safety_level: snapshot.safety_level ?? undefined,
        approver_role: snapshot.approver_role ?? undefined,
        rules: snapshot.rules ?? [],
      };
    }
  }

  const ruleRows = await queryDb<PolicyRuleRow>(
    `SELECT field, op, value, severity, approver_role, message
       FROM policy_rules WHERE policy_id = $1 ORDER BY ordinal ASC`,
    [def.id],
  );
  return {
    key: def.key,
    version: Number(def.version),
    default: def.default_decision,
    applies_when: def.applies_when ?? undefined,
    condition: def.condition ?? undefined,
    safety_level: def.safety_level ?? undefined,
    approver_role: def.approver_role ?? undefined,
    rules: ruleRows.rows.map((row) => ({
      field: row.field,
      op: row.op,
      value: row.value,
      severity: row.severity ?? 'hard',
      approver_role: row.approver_role ?? undefined,
      message: row.message ?? undefined,
    })),
  };
}

/** 准入期：把这些 key 在库里已激活的 key@version 取出来，允许 manifest 只引用不内联 */
export async function loadKnownPolicyRefs(keys: string[]): Promise<Set<string>> {
  const unique = Array.from(new Set(keys.filter(Boolean)));
  if (unique.length === 0) return new Set();
  const { rows } = await queryDb<{ key: string; version: number }>(
    `SELECT DISTINCT key, version FROM policy_defs
      WHERE status = 'active' AND key = ANY($1::text[])`,
    [unique],
  );
  return new Set(rows.map((row) => `${row.key}@${Number(row.version)}`));
}

function referencedPolicyKeys(manifest: ScenarioManifest): string[] {
  const keys: string[] = [];
  if (manifest.gate?.policy) keys.push(manifest.gate.policy);
  for (const tool of manifest.tools ?? []) {
    if (tool.policy?.key) keys.push(tool.policy.key);
  }
  return keys;
}

/** 准入辅助：manifest 引用的策略在库里的激活版本 */
export async function loadManifestKnownPolicies(manifest: ScenarioManifest): Promise<Set<string>> {
  return loadKnownPolicyRefs(referencedPolicyKeys(manifest));
}

function hydratePolicyDef(
  def: PolicyDefRow,
  rules: PolicyRuleRow[],
): ManifestPolicy {
  return {
    key: def.key,
    version: Number(def.version),
    default: def.default_decision,
    applies_when: def.applies_when ?? undefined,
    condition: def.condition ?? undefined,
    safety_level: def.safety_level ?? undefined,
    approver_role: def.approver_role ?? undefined,
    rules: rules.map((row) => ({
      field: row.field,
      op: row.op,
      value: row.value,
      severity: row.severity ?? 'hard',
      approver_role: row.approver_role ?? undefined,
      message: row.message ?? undefined,
    })),
  };
}

/**
 * 准入期取策略正文：manifest 内联优先；只引用不内联时从库里取任意作用域的 active 定义。
 * 只用于「字段是否存在于入参契约」的静态检查，不参与运行期求值。
 */
export async function loadManifestPolicyBodies(
  manifest: ScenarioManifest,
): Promise<Map<string, ManifestPolicy>> {
  const bodies = new Map<string, ManifestPolicy>(
    (manifest.policies ?? []).map((policy) => [`${policy.key}@${policy.version}`, policy]),
  );
  for (const tool of manifest.tools ?? []) {
    if (!tool.policy) continue;
    const ref = `${tool.policy.key}@${tool.policy.version}`;
    if (bodies.has(ref)) continue;
    const { rows } = await queryDb<PolicyDefRow>(
      `SELECT id, key, version, default_decision, applies_when, condition, safety_level, approver_role
         FROM policy_defs
        WHERE key = $1 AND version = $2 AND status = 'active'
        ORDER BY CASE scope_type WHEN 'global' THEN 0 ELSE 1 END, id
        LIMIT 1`,
      [tool.policy.key, tool.policy.version],
    );
    const def = rows[0];
    if (!def) continue;
    const ruleRows = await queryDb<PolicyRuleRow>(
      `SELECT field, op, value, severity, approver_role, message
         FROM policy_rules WHERE policy_id = $1 ORDER BY ordinal ASC`,
      [def.id],
    );
    bodies.set(ref, hydratePolicyDef(def, ruleRows.rows));
  }
  if (manifest.gate) {
    const ref = `${manifest.gate.policy}@${manifest.gate.version}`;
    if (!bodies.has(ref)) {
      const { rows } = await queryDb<PolicyDefRow>(
        `SELECT id, key, version, default_decision, applies_when, condition, safety_level, approver_role
           FROM policy_defs
          WHERE key = $1 AND version = $2 AND status = 'active'
          ORDER BY CASE scope_type WHEN 'global' THEN 0 ELSE 1 END, id
          LIMIT 1`,
        [manifest.gate.policy, manifest.gate.version],
      );
      const def = rows[0];
      if (def) {
        const ruleRows = await queryDb<PolicyRuleRow>(
          `SELECT field, op, value, severity, approver_role, message
             FROM policy_rules WHERE policy_id = $1 ORDER BY ordinal ASC`,
          [def.id],
        );
        bodies.set(ref, hydratePolicyDef(def, ruleRows.rows));
      }
    }
  }
  return bodies;
}

/**
 * 策略求值（manifest 固定 key@version）。
 *
 * 数据来源优先级：策略库（policy_defs/policy_rules）→ manifest 内联。
 * 库内更新一条阈值后，下一次求值即生效，不需要重新发布场景版本；
 * 场景包仍固定 key@version，避免运行期漂移。
 */
export function createPolicyApi(input: {
  scenarioKey: string;
  manifest: ScenarioManifest;
  tenantId?: string | null;
}): PolicyApi {
  const { scenarioKey, manifest, tenantId } = input;

  return {
    async evaluate(key: string, version: number, data: Record<string, unknown>): Promise<PolicyResult> {
      const tool =
        typeof data.tool === 'string'
          ? data.tool
          : typeof data.tool_name === 'string'
            ? data.tool_name
            : null;
      const fromDb = tenantId
        ? await loadPolicyFromDb({ key, version, tenantId, scenarioKey, tool })
        : null;
      const policy =
        fromDb ??
        manifest.policies.find((p) => p.key === key && p.version === version) ??
        manifest.policies.find((p) => p.key === key);
      if (!policy) {
        throw new KernelError('POLICY_NOT_FOUND', `场景未声明策略：${key}`, {
          details: { scenarioKey, policyKey: key },
        });
      }
      if (policy.version !== version) {
        throw new KernelError('POLICY_VERSION_UNPINNED', `策略版本不匹配：${key}@${version}（当前 ${policy.version}）`, {
          details: { scenarioKey, policyKey: key, requested: version, current: policy.version },
        });
      }

      const arbitration = await arbitratePolicy(policy, data, {
        tenantId,
        scenarioKey,
        instanceId: typeof data.instance_id === 'string' ? data.instance_id : null,
      });
      return {
        decision:
          arbitration.decision === 'allow'
            ? 'pass'
            : arbitration.decision === 'reject'
              ? 'reject'
              : 'need_approval',
        hits: arbitration.hits,
        inputDigest: arbitration.inputDigest,
        policyKey: key,
        version,
        arbitration,
        safetyLevel: arbitration.safetyLevel,
        approvalRequiredBy: arbitration.approvalRequiredBy,
        constraintNote: arbitration.constraintNote,
        softBlocked: arbitration.softBlocked,
      };
    },
  };
}

export interface PolicyBindingIssue {
  code:
    | 'POLICY_GATE_MISSING'
    | 'POLICY_BINDING_MISSING'
    | 'POLICY_NOT_DECLARED'
    | 'POLICY_SIDE_EFFECT_INVALID'
    | 'POLICY_CONDITION_INVALID'
    | 'POLICY_FIELD_UNKNOWN';
  message: string;
  tool?: string;
}

function conditionInputFields(node: PolicyCondition): string[] {
  if (node.type === 'rule') return [node.field];
  if (node.type === 'aggregate') {
    return (node.filter ?? [])
      .filter((filter) => filter.from_input)
      .map((filter) => filter.from_input as string);
  }
  if (node.type === 'not') return conditionInputFields(node.of);
  return node.of.flatMap(conditionInputFields);
}

function policyInputFields(policy: ManifestPolicy): string[] {
  const fields: string[] = [];
  if (policy.applies_when?.field) fields.push(policy.applies_when.field);
  for (const rule of policy.rules ?? []) fields.push(rule.field);
  if (policy.condition) fields.push(...conditionInputFields(policy.condition));
  return Array.from(new Set(fields.filter(Boolean)));
}

function effectiveSideEffect(tool: { mode?: 'read' | 'write'; side_effect?: 'read' | 'write' | 'destructive' }) {
  if (tool.side_effect) return tool.side_effect;
  return tool.mode === 'write' ? 'write' : 'read';
}

/**
 * 声明期校验（准入调用）：策略闸门不能靠场景自觉。
 *
 *   1. manifest.gate 必须声明，且版本与 policies 中的声明一致；
 *   2. gate.on_reject 若声明，必须是 manifest.states 中的状态；
 *   3. 写/破坏性工具必须绑定策略（key@version 必须在 policies 中，或已在策略库激活）；
 *   4. side_effect 必须与 mode 一致（read 工具不能声明 write/destructive，反之亦然）。
 */
export function validateManifestPolicyBindings(
  manifest: ScenarioManifest,
  knownRefs: Set<string> = new Set(),
  bodies: Map<string, ManifestPolicy> = new Map(),
): PolicyBindingIssue[] {
  const issues: PolicyBindingIssue[] = [];
  const policies = new Map((manifest.policies ?? []).map((p) => [`${p.key}@${p.version}`, p]));
  const declared = (key: string, version: number): boolean =>
    policies.has(`${key}@${version}`) || knownRefs.has(`${key}@${version}`);

  // 条件树在准入期就拒绝：不支持的结构不进入运行期，避免「跑到一半才报错」
  for (const policy of manifest.policies ?? []) {
    if (!policy.condition) continue;
    for (const issue of validatePolicyCondition(policy.condition)) {
      issues.push({
        code: 'POLICY_CONDITION_INVALID',
        message: `策略 ${policy.key}@${policy.version} 条件不合法：${issue.path} ${issue.message}`,
      });
    }
  }

  if (!manifest.gate) {
    issues.push({
      code: 'POLICY_GATE_MISSING',
      message: 'manifest.gate 未声明：场景启动必须在内核策略闸门下求值',
    });
  } else {
    if (!declared(manifest.gate.policy, manifest.gate.version)) {
      issues.push({
        code: 'POLICY_NOT_DECLARED',
        message: `gate 引用的策略未声明：${manifest.gate.policy}@${manifest.gate.version}`,
      });
    }
    if (manifest.gate.on_reject && !manifest.states.includes(manifest.gate.on_reject)) {
      issues.push({
        code: 'POLICY_GATE_MISSING',
        message: `gate.on_reject 不在 states 内：${manifest.gate.on_reject}`,
      });
    }
  }

  for (const tool of manifest.tools ?? []) {
    const sideEffect = effectiveSideEffect(tool);
    if (tool.mode === 'read' && sideEffect !== 'read') {
      issues.push({
        code: 'POLICY_SIDE_EFFECT_INVALID',
        message: `工具 ${tool.name} 声明 mode=read 与 side_effect=${sideEffect} 冲突`,
        tool: tool.name,
      });
    }
    if (tool.mode === 'write' && sideEffect === 'read') {
      issues.push({
        code: 'POLICY_SIDE_EFFECT_INVALID',
        message: `工具 ${tool.name} 声明 mode=write 与 side_effect=read 冲突`,
        tool: tool.name,
      });
    }
    if (sideEffect === 'read') continue;

    if (!tool.policy) {
      issues.push({
        code: 'POLICY_BINDING_MISSING',
        message: `写工具 ${tool.name} 未绑定策略：必须声明 policy.key/version，内核在出口强制求值`,
        tool: tool.name,
      });
      continue;
    }
    if (!declared(tool.policy.key, tool.policy.version)) {
      issues.push({
        code: 'POLICY_NOT_DECLARED',
        message: `工具 ${tool.name} 绑定的策略未声明：${tool.policy.key}@${tool.policy.version}`,
        tool: tool.name,
      });
    }
  }

  // 策略字段必须来自对应工具 input_schema 或场景入参契约：
  // 字段名拼错在准入期就拒绝，避免运行期表现为“莫名拒绝/静默放行”。
  const contract = scenarioInputContract(manifest);
  const hasContract =
    Object.keys(contract.properties).length > 0 ||
    (manifest.tools ?? []).some((tool) => tool.input_schema !== undefined);
  if (hasContract) {
    for (const [ref, body] of bodies) {
      const boundTool = (manifest.tools ?? []).find(
        (tool) => tool.policy && `${tool.policy.key}@${tool.policy.version}` === ref,
      );
      const gateBound =
        manifest.gate && `${manifest.gate.policy}@${manifest.gate.version}` === ref;
      if (!boundTool && !gateBound) continue;

      const allowed = inputFieldsForPolicy(manifest, boundTool?.name ?? null);
      for (const field of policyInputFields(body)) {
        const root = field.split('.')[0];
        // 机理输出 / 平台内信号 / 联锁结果由仲裁前信号层注入，不属于场景入参契约
        if (isSignalInputField(field) || OPTIONAL_RUNTIME_FIELDS.has(root) || allowed.has(root)) {
          continue;
        }
        issues.push({
          code: 'POLICY_FIELD_UNKNOWN',
          message: `策略 ${ref}${boundTool ? `（工具 ${boundTool.name}）` : '（启动闸门）'} 引用的字段 ${field} 不在${
            boundTool ? '该工具 input_schema' : '场景入参契约'
          }中`,
          tool: boundTool?.name,
        });
      }
    }
  }

  return issues;
}
