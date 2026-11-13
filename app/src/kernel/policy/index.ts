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
import { pickField, sha256, stableStringify } from '../util';

export type { PolicyDecision };

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function equals(a: unknown, b: unknown): boolean {
  const na = asNumber(a);
  const nb = asNumber(b);
  if (na !== null && nb !== null) return na === nb;
  return stableStringify(a) === stableStringify(b);
}

function violated(rule: PolicyRule, input: Record<string, unknown>): boolean {
  const actual = pickField(input, rule.field);
  const expected = rule.value;
  const op: PolicyOperator = rule.op;
  switch (op) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'absent':
      return actual === undefined || actual === null;
    case 'eq':
      return !equals(actual, expected);
    case 'neq':
      return equals(actual, expected);
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = asNumber(actual);
      const b = asNumber(expected);
      // 无法比较按违反处理（保守），并把原始值记入命中
      if (a === null || b === null) return true;
      if (op === 'gt') return !(a > b);
      if (op === 'gte') return !(a >= b);
      if (op === 'lt') return !(a < b);
      return !(a <= b);
    }
    case 'in':
      return !Array.isArray(expected) || !expected.some((v) => equals(actual, v));
    case 'not_in':
      return Array.isArray(expected) && expected.some((v) => equals(actual, v));
    case 'contains':
      if (typeof actual === 'string') return !String(expected ?? '').length || !actual.includes(String(expected));
      if (Array.isArray(actual)) return !actual.some((v) => equals(v, expected));
      return true;
    default:
      return true;
  }
}

const DEFAULT_SAFETY_LEVEL: SafetyLevel = 'medium';
const DEFAULT_APPROVER: Role = 'admin';

function hitMessage(rule: PolicyRule): string {
  if (rule.message) return rule.message;
  const expected = rule.value === undefined ? '' : ` ${stableStringify(rule.value)}`;
  return `${rule.field} 不满足 ${rule.op}${expected}`;
}

function toArbitrationDecision(decision: PolicyDecision): PolicyArbitration['decision'] {
  if (decision === 'reject') return 'reject';
  if (decision === 'need_approval') return 'require_approval';
  return 'allow';
}

/**
 * 三态仲裁（纯函数，生产闸门与 dry-run 共用）。
 *
 * 语义：
 *   - applies_when 未命中 → 策略不适用于本次输入，直接放行（applicable=false）；
 *   - 命中 hard 规则 → 按策略 default 处置（缺省 reject）；
 *   - 只命中 soft 规则 → 固定转人工确认（软拦截），审批角色取规则级 > 策略级 > admin；
 *   - 无命中 → 放行。
 */
export function arbitratePolicy(
  policy: ManifestPolicy,
  input: Record<string, unknown>,
): PolicyArbitration {
  const inputDigest = sha256(stableStringify(input));
  const safetyLevel = policy.safety_level ?? DEFAULT_SAFETY_LEVEL;
  const base = {
    policyKey: policy.key,
    version: policy.version,
    inputDigest,
    safetyLevel,
  };

  if (policy.applies_when && !violated(policy.applies_when, input)) {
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

  const hits: PolicyHit[] = [];
  let approverFromRule: Role | null = null;
  for (let index = 0; index < policy.rules.length; index += 1) {
    const rule = policy.rules[index];
    if (!violated(rule, input)) continue;
    const severity = rule.severity ?? 'hard';
    hits.push({
      ruleIndex: index,
      field: rule.field,
      op: rule.op,
      expected: rule.value,
      actual: pickField(input, rule.field),
      message: rule.message,
      severity,
    });
    if (severity === 'soft' && !approverFromRule) {
      approverFromRule = rule.approver_role ?? policy.approver_role ?? DEFAULT_APPROVER;
    }
  }

  const hardHits = hits.filter((hit) => (hit.severity ?? 'hard') === 'hard');
  const softHits = hits.filter((hit) => hit.severity === 'soft');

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
  };
}

function hitMessageFromHit(hit: PolicyHit): string {
  if (hit.message) return hit.message;
  const expected = hit.expected === undefined ? '' : ` ${stableStringify(hit.expected)}`;
  return `${hit.field} 不满足 ${hit.op}${expected}`;
}

export type PolicyDec = PolicyResult['decision'];

/** 单条规则的求值明细（试跑用：命中/未命中都留在结果里） */
export interface PolicyRuleEvaluation {
  ruleIndex: number;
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
}

export interface PolicyDraft {
  key: string;
  version: number;
  rules: PolicyRule[];
  default?: PolicyDecision;
  applies_when?: PolicyRule;
  safety_level?: SafetyLevel;
  approver_role?: Role;
}

/**
 * 纯函数求值（生产判定与试跑共用）。
 *
 * 语义与 evaluate 完全一致：
 *   - 无命中 → pass（不走默认分支）；
 *   - hard 命中 → policy.default ?? 'reject'；
 *   - 仅 soft 命中 → need_approval（软拦截）。
 * 试跑只是把「每条规则的求值明细」和「默认分支是否生效」一并返回，不写任何状态。
 */
export function previewPolicy(policy: PolicyDraft, input: Record<string, unknown>): PolicyPreview {
  const arbitration = arbitratePolicy(policy as ManifestPolicy, input);
  const hits = arbitration.hits;
  const rules: PolicyRuleEvaluation[] = policy.rules.map((rule, index) => ({
    ruleIndex: index,
    field: rule.field,
    op: rule.op,
    expected: rule.value,
    actual: pickField(input, rule.field),
    matched: violated(rule, input),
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
  };
}

interface PolicyDefRow {
  id: string;
  key: string;
  version: number;
  default_decision: PolicyDecision;
  applies_when: PolicyRule | null;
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
    `SELECT id, key, version, default_decision, applies_when, safety_level, approver_role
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

      const arbitration = arbitratePolicy(policy, data);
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
  code: 'POLICY_GATE_MISSING' | 'POLICY_BINDING_MISSING' | 'POLICY_NOT_DECLARED' | 'POLICY_SIDE_EFFECT_INVALID';
  message: string;
  tool?: string;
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
): PolicyBindingIssue[] {
  const issues: PolicyBindingIssue[] = [];
  const policies = new Map((manifest.policies ?? []).map((p) => [`${p.key}@${p.version}`, p]));
  const declared = (key: string, version: number): boolean =>
    policies.has(`${key}@${version}`) || knownRefs.has(`${key}@${version}`);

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

  return issues;
}
