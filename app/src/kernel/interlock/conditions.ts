import type { PolicyCondition } from '../policy/conditions';
import { validatePolicyCondition, type ConditionIssue } from '../policy/conditions';
import { pickField, stableStringify } from '../util';
import type { InterlockEvaluationResult, InterlockTrigger } from './types';

/** 策略 / 联锁可以引用的信号命名空间根 */
export const SIGNAL_NAMESPACE_ROOTS = ['mechanism', 'signal', 'interlock'] as const;

export function isSignalNamespaceField(field: string): boolean {
  if (!field) return false;
  const root = field.split('.')[0];
  return (SIGNAL_NAMESPACE_ROOTS as readonly string[]).includes(root);
}

/**
 * 联锁条件校验：复用策略条件树规则，但额外禁止 aggregate。
 *
 * 联锁是“当场是否越限”的即时判定，引入时间窗聚合会让停机动作依赖历史统计，
 * 既难解释也可能在故障瞬间失效，因此明确拒绝。
 */
export function validateInterlockCondition(raw: unknown, path = 'condition'): ConditionIssue[] {
  const issues = validatePolicyCondition(raw, path);
  const walk = (node: unknown, at: string): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const record = node as Record<string, unknown>;
    if (record.type === 'aggregate') {
      issues.push({ path: at, message: '联锁条件不支持 aggregate（必须即时可判，不允许时间窗聚合）' });
      return;
    }
    if (record.type === 'rule' && (record.op === 'exists' || record.op === 'absent')) {
      issues.push({
        path: at,
        message: '联锁条件不支持 exists / absent（缺失一律 fail-closed 触发，无需显式判断存在性）',
      });
      return;
    }
    if (record.type === 'all' || record.type === 'any') {
      const children = record.of;
      if (Array.isArray(children)) {
        children.forEach((child, index) => walk(child, `${at}.of[${index}]`));
      }
      return;
    }
    if (record.type === 'not') walk(record.of, `${at}.of`);
  };
  walk(raw, path);
  return issues;
}

export interface SignalConditionEvaluation {
  matched: boolean;
  matchedPaths: string[];
  detail: string;
}

interface NodeResult {
  /** 条件谓词为真（= 触发联锁） */
  truth: boolean;
  missing: boolean;
  matchedPaths: string[];
  detail: string;
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

function equals(a: unknown, b: unknown): boolean {
  const na = asNumber(a);
  const nb = asNumber(b);
  if (na !== null && nb !== null) return na === nb;
  return stableStringify(a) === stableStringify(b);
}

/**
 * 联锁规则是“触发谓词”，不是策略里的“约束必须成立”。
 *
 * 例：`T > 1550` 表示测得 T 大于 1550 就触发联锁；
 * 任一字段缺失一律按 fail-closed 视为触发，避免信号中断时静默放行。
 */
function ruleTruth(node: Extract<PolicyCondition, { type: 'rule' }>, input: Record<string, unknown>): NodeResult {
  const actual = pickField(input, node.field);
  const expected = node.value;
  const path = node.field;
  if (actual === undefined || actual === null) {
    return {
      truth: true,
      missing: true,
      matchedPaths: [path],
      detail: `规则 ${node.field} ${node.op} 字段缺失，按 fail-closed 触发`,
    };
  }
  let truth = false;
  switch (node.op) {
    case 'eq':
      truth = equals(actual, expected);
      break;
    case 'neq':
      truth = !equals(actual, expected);
      break;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = asNumber(actual);
      const b = asNumber(expected);
      if (a === null || b === null) {
        truth = false;
      } else if (node.op === 'gt') {
        truth = a > b;
      } else if (node.op === 'gte') {
        truth = a >= b;
      } else if (node.op === 'lt') {
        truth = a < b;
      } else {
        truth = a <= b;
      }
      break;
    }
    case 'in':
      truth = Array.isArray(expected) && expected.some((item) => equals(actual, item));
      break;
    case 'not_in':
      truth = Array.isArray(expected) && !expected.some((item) => equals(actual, item));
      break;
    case 'contains':
      truth =
        typeof actual === 'string'
          ? String(expected ?? '').length > 0 && actual.includes(String(expected))
          : Array.isArray(actual) && actual.some((item) => equals(item, expected));
      break;
    case 'exists':
      truth = true;
      break;
    case 'absent':
      truth = false;
      break;
    default:
      truth = false;
  }
  return {
    truth,
    missing: false,
    matchedPaths: truth ? [path] : [],
    detail: truth
      ? `规则 ${node.field} ${node.op} 命中`
      : `规则 ${node.field} ${node.op} 未命中`,
  };
}

function evaluateNode(
  node: PolicyCondition,
  input: Record<string, unknown>,
  path: string,
): NodeResult {
  if (node.type === 'rule') {
    const result = ruleTruth(node, input);
    return { ...result, matchedPaths: result.truth ? [path || node.field] : [] };
  }

  if (node.type === 'not') {
    const child = evaluateNode(node.of, input, `${path}.of`);
    return {
      truth: !child.truth,
      missing: child.missing,
      matchedPaths: child.matchedPaths,
      detail: `not(${child.detail})`,
    };
  }

  if (node.type === 'all' || node.type === 'any') {
    const children = node.of.map((child, index) =>
      evaluateNode(child, input, `${path}.of[${index}]`),
    );
    const truth =
      node.type === 'all' ? children.every((item) => item.truth) : children.some((item) => item.truth);
    return {
      truth,
      missing: children.some((item) => item.missing),
      matchedPaths: Array.from(
        new Set(children.filter((item) => item.truth).flatMap((item) => item.matchedPaths)),
      ),
      detail: `${node.type}(${children.map((item) => item.detail).join('；')})`,
    };
  }

  return { truth: false, missing: false, matchedPaths: [], detail: '联锁条件包含不支持的节点类型' };
}

/** 对单条联锁求值（纯函数） */
export function evaluateSignalCondition(
  condition: PolicyCondition,
  input: Record<string, unknown>,
): SignalConditionEvaluation {
  const result = evaluateNode(condition, input, '');
  // 任一分支出现缺失都整体按触发处理：联锁不能因为信号断线而静默放行。
  const matched = result.missing ? true : result.truth;
  return {
    matched,
    matchedPaths: matched ? result.matchedPaths : [],
    detail: result.missing ? `${result.detail}（存在缺失字段，fail-closed 触发）` : result.detail,
  };
}

/** 把联锁求值结果投影成策略输入里的 interlock 命名空间 */
export function buildInterlockNamespace(
  results: InterlockEvaluationResult[],
): Record<string, Record<string, unknown>> {
  const namespace: Record<string, Record<string, unknown>> = {};
  for (const result of results) {
    namespace[result.definition.interlock_key] = {
      triggered: result.triggered,
      action: result.definition.action,
      severity: result.definition.severity,
      requires_approval: result.definition.requires_approval,
      matched_paths: result.matchedPaths,
    };
  }
  return namespace;
}

/** 命中结果 → 可写入仲裁与审批卡的摘要 */
export function toInterlockTrigger(result: InterlockEvaluationResult): InterlockTrigger {
  const def = result.definition;
  return {
    key: def.interlock_key,
    name: def.name,
    severity: def.severity,
    action: def.action,
    requiresApproval: def.requires_approval,
    approverRole: def.approver_role,
    matchedPaths: result.matchedPaths,
    message: `${def.name}（${def.interlock_key}）触发：${result.message}`,
  };
}
