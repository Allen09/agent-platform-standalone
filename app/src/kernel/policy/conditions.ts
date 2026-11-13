import type { PolicyHit, PolicyOperator, Role } from '../contracts';
import { pickField, stableStringify } from '../util';
import { OPTIONAL_RUNTIME_FIELDS } from '../scenario/input-contract';
import { queryDb } from '@/lib/db';

/**
 * 策略条件树（受限结构，**不是**脚本）。
 *
 * 设计边界：
 *   - 只允许白名单节点：rule / all / any / not / aggregate；
 *   - 字段名只允许「白名单列」或 `payload.<a.b.c>`，逐段做标识符校验；
 *   - 阈值/过滤值一律走查询参数，不拼接进 SQL；
 *   - 不解析表达式字符串、不 eval、不允许自定义函数。
 *
 * 时间窗 / 频率聚合（aggregate）只读既有事实表：
 *   - `instances`      → kernel_instances
 *   - `audit_events`   → kernel_audit_events
 * 不新建影子计数表：每次求值都按时间窗直接聚合事实行。
 */

export type ConditionOperator = PolicyOperator;
export type AggregateSource = 'instances' | 'audit_events';
export type AggregateMetric = 'count' | 'sum' | 'max' | 'min' | 'avg';
export type CompareOperator = 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq';

export interface ConditionFilter {
  field: string;
  op: PolicyOperator;
  value?: unknown;
  /** 过滤值取自本次求值输入（例如同一主体：from_input: 'subject_id'） */
  from_input?: string;
}

export interface ConditionRuleNode {
  type: 'rule';
  id?: string;
  field: string;
  op: PolicyOperator;
  value?: unknown;
  severity?: 'hard' | 'soft';
  approver_role?: Role;
  message?: string;
}

export interface ConditionAllNode {
  type: 'all';
  id?: string;
  of: PolicyCondition[];
}

export interface ConditionAnyNode {
  type: 'any';
  id?: string;
  of: PolicyCondition[];
}

export interface ConditionNotNode {
  type: 'not';
  id?: string;
  of: PolicyCondition;
}

export interface ConditionAggregateNode {
  type: 'aggregate';
  id?: string;
  source: AggregateSource;
  /** 时间窗（秒），例如 3600 = 近 1 小时 */
  window_seconds: number;
  metric: AggregateMetric;
  /** sum/max/min/avg 必填：payload 内数值字段路径（如 payload.amount_cents） */
  value_field?: string;
  /** 过滤条件（同一主体、同一状态…），值可来自本次输入 */
  filter?: ConditionFilter[];
  /** 聚合口径：默认只统计同场景事实；tenant = 本租户全部场景 */
  scope?: 'scenario' | 'tenant';
  /** 是否排除当前实例，默认 true（避免「第 3 次」把自己算进去） */
  exclude_current_instance?: boolean;
  op: CompareOperator;
  value: number;
  severity?: 'hard' | 'soft';
  approver_role?: Role;
  message?: string;
}

export type PolicyCondition =
  | ConditionRuleNode
  | ConditionAllNode
  | ConditionAnyNode
  | ConditionNotNode
  | ConditionAggregateNode;

export interface ConditionIssue {
  path: string;
  message: string;
}

const MAX_DEPTH = 8;
const MAX_NODES = 64;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RULE_OPS: PolicyOperator[] = [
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
const COMPARE_OPS: CompareOperator[] = ['gt', 'gte', 'lt', 'lte', 'eq', 'neq'];
const SOURCES: AggregateSource[] = ['instances', 'audit_events'];
const METRICS: AggregateMetric[] = ['count', 'sum', 'max', 'min', 'avg'];

/** 事实表可用列白名单（payload 之外的列） */
const SOURCE_COLUMNS: Record<AggregateSource, string[]> = {
  instances: ['state', 'outcome', 'scenario_key', 'initiator_user_id', 'org_unit_id'],
  audit_events: [
    'action',
    'category',
    'result',
    'resource_type',
    'resource_id',
    'instance_id',
    'actor_id',
    'scenario_key',
  ],
};

const SOURCE_LABEL: Record<AggregateSource, string> = {
  instances: 'kernel_instances',
  audit_events: 'kernel_audit_events',
};

const ALLOWED_KEYS: Record<PolicyCondition['type'], string[]> = {
  rule: ['type', 'id', 'field', 'op', 'value', 'severity', 'approver_role', 'message'],
  all: ['type', 'id', 'of'],
  any: ['type', 'id', 'of'],
  not: ['type', 'id', 'of'],
  aggregate: [
    'type',
    'id',
    'source',
    'window_seconds',
    'metric',
    'value_field',
    'filter',
    'scope',
    'exclude_current_instance',
    'op',
    'value',
    'severity',
    'approver_role',
    'message',
  ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPayloadField(field: string): boolean {
  if (!field.startsWith('payload.')) return false;
  const parts = field.slice('payload.'.length).split('.');
  return parts.length > 0 && parts.length <= 6 && parts.every((part) => IDENT.test(part));
}

function isFactField(source: AggregateSource, field: string): boolean {
  return isPayloadField(field) || SOURCE_COLUMNS[source].includes(field);
}

/** 校验条件树；返回的问题都带可读路径（例如 all.of[1].window_seconds） */
export function validatePolicyCondition(
  raw: unknown,
  path = 'condition',
): ConditionIssue[] {
  const issues: ConditionIssue[] = [];
  let nodes = 0;

  const walk = (node: unknown, at: string, depth: number): void => {
    if (depth > MAX_DEPTH) {
      issues.push({ path: at, message: `条件嵌套超过 ${MAX_DEPTH} 层` });
      return;
    }
    nodes += 1;
    if (nodes > MAX_NODES) {
      if (nodes === MAX_NODES + 1) {
        issues.push({ path, message: `条件节点超过 ${MAX_NODES} 个` });
      }
      return;
    }
    if (!isRecord(node)) {
      issues.push({ path: at, message: '条件节点必须是对象' });
      return;
    }
    const type = node.type;
    if (
      type !== 'rule' &&
      type !== 'all' &&
      type !== 'any' &&
      type !== 'not' &&
      type !== 'aggregate'
    ) {
      issues.push({
        path: at,
        message: `不支持的条件类型：${String(type)}（允许 rule / all / any / not / aggregate）`,
      });
      return;
    }
    const allowed = ALLOWED_KEYS[type];
    for (const key of Object.keys(node)) {
      if (!allowed.includes(key)) {
        issues.push({ path: `${at}.${key}`, message: `不支持的字段：${key}（受限条件结构，不允许扩展键）` });
      }
    }
    if (node.id !== undefined && (typeof node.id !== 'string' || !IDENT.test(node.id))) {
      issues.push({ path: `${at}.id`, message: 'id 必须是标识符（字母/数字/下划线）' });
    }
    if (node.severity !== undefined && node.severity !== 'hard' && node.severity !== 'soft') {
      issues.push({ path: `${at}.severity`, message: 'severity 只能是 hard / soft' });
    }
    if (node.approver_role !== undefined && !['admin', 'member', 'viewer'].includes(String(node.approver_role))) {
      issues.push({ path: `${at}.approver_role`, message: 'approver_role 只能是 admin / member / viewer' });
    }

    if (type === 'rule') {
      if (typeof node.field !== 'string' || node.field.trim() === '') {
        issues.push({ path: `${at}.field`, message: '规则缺少 field' });
      }
      if (!RULE_OPS.includes(node.op as PolicyOperator)) {
        issues.push({
          path: `${at}.op`,
          message: `算子非法：${String(node.op)}（允许 ${RULE_OPS.join(', ')}）`,
        });
      }
      if ((node.op === 'in' || node.op === 'not_in') && !Array.isArray(node.value)) {
        issues.push({ path: `${at}.value`, message: `${String(node.op)} 的 value 必须是数组` });
      }
      if ((node.op === 'gt' || node.op === 'gte' || node.op === 'lt' || node.op === 'lte') &&
        !Number.isFinite(Number(node.value))) {
        issues.push({ path: `${at}.value`, message: `${String(node.op)} 的 value 必须是数字` });
      }
      return;
    }

    if (type === 'not') {
      if (!isRecord(node.of)) {
        issues.push({ path: `${at}.of`, message: 'not 必须包含一个子条件对象' });
        return;
      }
      walk(node.of, `${at}.of`, depth + 1);
      return;
    }

    if (type === 'all' || type === 'any') {
      if (!Array.isArray(node.of) || node.of.length === 0) {
        issues.push({ path: `${at}.of`, message: `${type} 必须包含非空子条件数组` });
        return;
      }
      node.of.forEach((child, index) => walk(child, `${at}.of[${index}]`, depth + 1));
      return;
    }

    // aggregate
    const source = node.source as AggregateSource;
    if (!SOURCES.includes(source)) {
      issues.push({
        path: `${at}.source`,
        message: `聚合数据源只允许 ${SOURCES.join(' / ')}（既有事实表，不新增影子计数表）`,
      });
    }
    const windowSeconds = Number(node.window_seconds);
    if (!Number.isInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > 2_592_000) {
      issues.push({ path: `${at}.window_seconds`, message: 'window_seconds 必须是 1..2592000 的整数' });
    }
    const metric = node.metric as AggregateMetric;
    if (!METRICS.includes(metric)) {
      issues.push({ path: `${at}.metric`, message: `metric 只允许 ${METRICS.join(' / ')}` });
    }
    if (metric !== 'count') {
      if (typeof node.value_field !== 'string' || !isPayloadField(node.value_field)) {
        issues.push({
          path: `${at}.value_field`,
          message: `${metric} 必须声明 value_field，且只能是 payload.<路径>（数值字段）`,
        });
      }
    }
    if (node.scope !== undefined && node.scope !== 'scenario' && node.scope !== 'tenant') {
      issues.push({ path: `${at}.scope`, message: 'scope 只能是 scenario / tenant' });
    }
    if (node.exclude_current_instance !== undefined && typeof node.exclude_current_instance !== 'boolean') {
      issues.push({ path: `${at}.exclude_current_instance`, message: 'exclude_current_instance 必须是布尔值' });
    }
    if (!COMPARE_OPS.includes(node.op as CompareOperator)) {
      issues.push({
        path: `${at}.op`,
        message: `聚合判定算子只允许 ${COMPARE_OPS.join(' / ')}`,
      });
    }
    if (!Number.isFinite(Number(node.value))) {
      issues.push({ path: `${at}.value`, message: '聚合判定阈值 value 必须是数字' });
    }
    if (node.filter !== undefined) {
      if (!Array.isArray(node.filter)) {
        issues.push({ path: `${at}.filter`, message: 'filter 必须是数组' });
      } else if (node.filter.length > 10) {
        issues.push({ path: `${at}.filter`, message: 'filter 最多 10 条' });
      } else {
        node.filter.forEach((item, index) => {
          const at2 = `${at}.filter[${index}]`;
          if (!isRecord(item)) {
            issues.push({ path: at2, message: 'filter 项必须是对象' });
            return;
          }
          for (const key of Object.keys(item)) {
            if (!['field', 'op', 'value', 'from_input'].includes(key)) {
              issues.push({ path: `${at2}.${key}`, message: `不支持的过滤键：${key}` });
            }
          }
          if (typeof item.field !== 'string' || !SOURCES.includes(source) || !isFactField(source, item.field)) {
            issues.push({
              path: `${at2}.field`,
              message: `过滤字段必须是白名单列或 payload.<路径>：${String(item.field)}`,
            });
          }
          if (!RULE_OPS.includes(item.op as PolicyOperator)) {
            issues.push({ path: `${at2}.op`, message: `过滤算子非法：${String(item.op)}` });
          }
          if (item.from_input !== undefined) {
            if (typeof item.from_input !== 'string' || item.from_input.trim() === '') {
              issues.push({ path: `${at2}.from_input`, message: 'from_input 必须是非空字段路径' });
            }
            if (item.value !== undefined) {
              issues.push({ path: at2, message: 'value 与 from_input 只能二选一' });
            }
          }
        });
      }
    }
  };

  walk(raw, path, 0);
  return issues;
}

export function conditionHasAggregate(node: PolicyCondition): boolean {
  if (node.type === 'aggregate') return true;
  if (node.type === 'all' || node.type === 'any') return node.of.some(conditionHasAggregate);
  if (node.type === 'not') return conditionHasAggregate(node.of);
  return false;
}

export interface AggregateDetail {
  source: AggregateSource;
  table: string;
  metric: AggregateMetric;
  window_seconds: number;
  value_field: string | null;
  scope: 'scenario' | 'tenant';
  filter: Array<{ field: string; op: string; value: unknown; from_input?: string }>;
  query: string;
  params: unknown[];
  rows: number;
  value: number | null;
  threshold: number;
  op: CompareOperator;
  matched: boolean;
  explain: string;
}

export interface ConditionEvaluation {
  path: string;
  type: PolicyCondition['type'];
  matched: boolean;
  detail: string;
  severity?: 'hard' | 'soft';
  approver_role?: Role;
  field?: string;
  op?: string;
  expected?: unknown;
  actual?: unknown;
  /** 字段缺失/无法判定（按 fail-closed 命中处理） */
  missing?: boolean;
  children?: ConditionEvaluation[];
  aggregate?: AggregateDetail;
}

export interface ConditionEvalContext {
  input: Record<string, unknown>;
  tenantId: string;
  scenarioKey: string;
  instanceId?: string | null;
}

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

export type RuleState = 'pass' | 'violation' | 'missing';

/**
 * 规则三态求值（与 guard 同构，不再各自取反）：
 *   pass      约束成立；
 *   violation 约束被违反（命中）；
 *   missing   字段缺失/为 null，无法判定。
 *
 * 策略侧把 missing 一律按命中（fail-closed）处理；`exists` 缺字段记为 missing，
 * `absent` 缺字段记为 pass，与 guardPasses 的语义一致。
 */
export function evaluateRuleState(rule: {
  field: string;
  op: PolicyOperator;
  value?: unknown;
}, input: Record<string, unknown>): RuleState {
  const actual = pickField(input, rule.field);
  const expected = rule.value;
  const isMissing = actual === undefined || actual === null;
  switch (rule.op) {
    case 'exists':
      return isMissing ? 'missing' : 'pass';
    case 'absent':
      return isMissing ? 'pass' : 'violation';
    case 'eq':
      return isMissing ? 'missing' : equals(actual, expected) ? 'pass' : 'violation';
    case 'neq':
      return isMissing ? 'missing' : equals(actual, expected) ? 'violation' : 'pass';
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (isMissing) return 'missing';
      const a = asNumber(actual);
      const b = asNumber(expected);
      if (a === null || b === null) return 'violation';
      if (rule.op === 'gt') return a > b ? 'pass' : 'violation';
      if (rule.op === 'gte') return a >= b ? 'pass' : 'violation';
      if (rule.op === 'lt') return a < b ? 'pass' : 'violation';
      return a <= b ? 'pass' : 'violation';
    }
    case 'in':
      if (isMissing) return 'missing';
      return Array.isArray(expected) && expected.some((v) => equals(actual, v)) ? 'pass' : 'violation';
    case 'not_in':
      if (isMissing) return 'missing';
      return Array.isArray(expected) && expected.some((v) => equals(actual, v)) ? 'violation' : 'pass';
    case 'contains':
      if (isMissing) return 'missing';
      if (typeof actual === 'string') {
        return String(expected ?? '').length > 0 && actual.includes(String(expected))
          ? 'pass'
          : 'violation';
      }
      if (Array.isArray(actual)) return actual.some((v) => equals(v, expected)) ? 'pass' : 'violation';
      return 'violation';
    default:
      return 'violation';
  }
}

/** 兼容既有调用方：缺失/违反都算命中（fail-closed） */
export function ruleViolated(rule: {
  field: string;
  op: PolicyOperator;
  value?: unknown;
}, input: Record<string, unknown>): boolean {
  return evaluateRuleState(rule, input) !== 'pass';
}

function compare(actual: number | null, op: CompareOperator, expected: number): boolean {
  if (actual === null) return false;
  switch (op) {
    case 'gt':
      return actual > expected;
    case 'gte':
      return actual >= expected;
    case 'lt':
      return actual < expected;
    case 'lte':
      return actual <= expected;
    case 'eq':
      return actual === expected;
    case 'neq':
      return actual !== expected;
    default:
      return false;
  }
}

interface BuiltAggregate {
  text: string;
  params: unknown[];
}

/**
 * 生成聚合查询。
 *
 * 只拼接白名单列名；字段路径数组、过滤值、窗口、阈值全部走参数。
 * `payload #>> $n::text[]` 的路径参数在 SQL 中以 text[] 传入，无法注入。
 */
function buildAggregateQuery(
  node: ConditionAggregateNode,
  ctx: ConditionEvalContext,
): BuiltAggregate {
  const params: unknown[] = [];
  const push = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  const source = node.source;
  const scope = node.scope ?? 'scenario';
  const where: string[] = [];
  where.push(`tenant_id = ${push(ctx.tenantId)}`);
  if (scope === 'scenario') where.push(`scenario_key = ${push(ctx.scenarioKey)}`);
  where.push(`created_at >= NOW() - make_interval(secs => ${push(node.window_seconds)})`);

  if (source === 'instances' && (node.exclude_current_instance ?? true) && ctx.instanceId) {
    where.push(`id <> ${push(ctx.instanceId)}`);
  }

  const fieldExpr = (field: string): string => {
    if (!isPayloadField(field)) return `"${field}"`;
    const segments = field.slice('payload.'.length).split('.');
    return `(payload #>> ${push(segments)}::text[])`;
  };

  for (const filter of node.filter ?? []) {
    const expr = fieldExpr(filter.field);
    let value = filter.value;
    if (filter.from_input) {
      value = pickField(ctx.input, filter.from_input);
    }
    switch (filter.op) {
      case 'exists':
        where.push(`${expr} IS NOT NULL`);
        break;
      case 'absent':
        where.push(`${expr} IS NULL`);
        break;
      case 'in':
      case 'not_in': {
        const list = Array.isArray(value) ? value.map((item) => String(item)) : [];
        const placeholder = push(list);
        where.push(filter.op === 'in' ? `${expr} = ANY(${placeholder}::text[])` : `NOT (${expr} = ANY(${placeholder}::text[]))`);
        break;
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const num = asNumber(value);
        const placeholder = push(num);
        const sqlOp = filter.op === 'gt' ? '>' : filter.op === 'gte' ? '>=' : filter.op === 'lt' ? '<' : '<=';
        where.push(`NULLIF(${expr}, '')::numeric ${sqlOp} ${placeholder}::numeric`);
        break;
      }
      case 'neq': {
        const placeholder = push(value === undefined || value === null ? null : String(value));
        where.push(`(${expr} IS DISTINCT FROM ${placeholder}::text)`);
        break;
      }
      case 'contains': {
        const placeholder = push(String(value ?? ''));
        where.push(`(${expr} LIKE '%' || ${placeholder} || '%')`);
        break;
      }
      default: {
        const placeholder = push(value === undefined || value === null ? null : String(value));
        where.push(`(${expr} IS NOT DISTINCT FROM ${placeholder}::text)`);
      }
    }
  }

  const metric = node.metric;
  let metricExpr = 'COUNT(*)::numeric';
  if (metric !== 'count') {
    const valueExpr = fieldExpr(node.value_field as string);
    const numeric = `NULLIF(${valueExpr}, '')::numeric`;
    metricExpr =
      metric === 'sum'
        ? `COALESCE(SUM(${numeric}), 0)`
        : metric === 'max'
          ? `MAX(${numeric})`
          : metric === 'min'
            ? `MIN(${numeric})`
            : `AVG(${numeric})`;
  }

  const text = `SELECT COUNT(*)::int AS rows, ${metricExpr} AS value FROM ${SOURCE_LABEL[source]} WHERE ${where.join(' AND ')}`;
  return { text, params };
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  return stableStringify(value);
}

function filterText(filter: ConditionFilter): string {
  if (filter.from_input) return `${filter.field} ${filter.op} 输入.${filter.from_input}`;
  return `${filter.field} ${filter.op} ${formatValue(filter.value)}`;
}

async function evaluateAggregate(
  node: ConditionAggregateNode,
  path: string,
  ctx: ConditionEvalContext,
): Promise<ConditionEvaluation> {
  const built = buildAggregateQuery(node, ctx);
  const { rows } = await queryDb<{ rows: number; value: string | number | null }>(built.text, built.params);
  const rowCount = Number(rows[0]?.rows ?? 0);
  const rawValue = rows[0]?.value;
  const value = node.metric === 'count'
    ? rowCount
    : rawValue === null || rawValue === undefined
      ? null
      : Number(rawValue);
  const missingInputs = (node.filter ?? [])
    .filter((filter) => filter.from_input)
    .map((filter) => filter.from_input as string)
    .filter((field) => !OPTIONAL_RUNTIME_FIELDS.has(field))
    .filter((field) => pickField(ctx.input, field) === undefined || pickField(ctx.input, field) === null);
  const failClosed = missingInputs.length > 0;
  const matched = failClosed ? true : compare(value, node.op, Number(node.value));
  const scope = node.scope ?? 'scenario';
  const windowText =
    node.window_seconds % 3600 === 0
      ? `${node.window_seconds / 3600} 小时`
      : node.window_seconds % 60 === 0
        ? `${node.window_seconds / 60} 分钟`
        : `${node.window_seconds} 秒`;
  const filterTexts = (node.filter ?? []).map(filterText);
  const explain =
    `近 ${windowText}（${node.window_seconds}s）在 ${SOURCE_LABEL[node.source]}` +
    `（${scope === 'scenario' ? `本场景 ${ctx.scenarioKey}` : `本租户 ${ctx.tenantId}`}）` +
    (filterTexts.length ? `，按 ${filterTexts.join(' 且 ')} 过滤` : '') +
    (node.exclude_current_instance !== false && ctx.instanceId ? '，排除当前实例' : '') +
    ` 计算 ${node.metric}${node.value_field ? `(${node.value_field})` : '(*)'} = ${value === null ? 'null' : value}` +
    `（命中 ${rowCount} 行），判定 ${node.metric} ${node.op} ${node.value} → ${matched ? '命中' : '未命中'}` +
    (failClosed ? `；输入字段缺失（${missingInputs.join(', ')}），按 fail-closed 判定命中` : '');

  return {
    path,
    type: 'aggregate',
    matched,
    detail: explain,
    missing: failClosed,
    severity: node.severity ?? 'hard',
    approver_role: node.approver_role,
    field: node.value_field ?? node.metric,
    op: node.op,
    expected: node.value,
    actual: value,
    aggregate: {
      source: node.source,
      table: SOURCE_LABEL[node.source],
      metric: node.metric,
      window_seconds: node.window_seconds,
      value_field: node.value_field ?? null,
      scope,
      filter: (node.filter ?? []).map((filter) => ({
        field: filter.field,
        op: filter.op,
        value: filter.from_input ? pickField(ctx.input, filter.from_input) : filter.value,
        from_input: filter.from_input,
      })),
      query: built.text,
      params: built.params,
      rows: rowCount,
      value,
      threshold: Number(node.value),
      op: node.op,
      matched,
      explain,
    },
  };
}

async function evaluateNode(
  node: PolicyCondition,
  path: string,
  ctx: ConditionEvalContext,
): Promise<ConditionEvaluation> {
  if (node.type === 'rule') {
    const state = evaluateRuleState(node, ctx.input);
    const matched = state !== 'pass';
    const actual = pickField(ctx.input, node.field);
    return {
      path,
      type: 'rule',
      matched,
      detail:
        state === 'missing'
          ? `${node.field} ${node.op} ${formatValue(node.value)} → 字段缺失，按 fail-closed 判定命中`
          : `${node.field} ${node.op} ${formatValue(node.value)} → 实际 ${formatValue(actual)} → ${matched ? '命中' : '未命中'}`,
      missing: state === 'missing',
      severity: node.severity ?? 'hard',
      approver_role: node.approver_role,
      field: node.field,
      op: node.op,
      expected: node.value,
      actual,
    };
  }
  if (node.type === 'aggregate') return evaluateAggregate(node, path, ctx);
  if (node.type === 'not') {
    const child = await evaluateNode(node.of, `${path}.of`, ctx);
    return {
      path,
      type: 'not',
      matched: !child.matched,
      detail: `not(${child.matched ? '子条件命中' : '子条件未命中'}) → ${!child.matched ? '命中' : '未命中'}`,
      severity: child.severity,
      children: [child],
    };
  }
  const children: ConditionEvaluation[] = [];
  for (let index = 0; index < node.of.length; index += 1) {
    children.push(await evaluateNode(node.of[index], `${path}.of[${index}]`, ctx));
  }
  const matched = node.type === 'all'
    ? children.every((child) => child.matched)
    : children.some((child) => child.matched);
  return {
    path,
    type: node.type,
    matched,
    detail:
      node.type === 'all'
        ? `all：${children.filter((c) => c.matched).length}/${children.length} 个子条件命中 → ${matched ? '命中' : '未命中'}`
        : `any：${children.filter((c) => c.matched).length}/${children.length} 个子条件命中 → ${matched ? '命中' : '未命中'}`,
    children,
  };
}

/** 求值条件树（试跑与线上共用这一份实现） */
export async function evaluatePolicyCondition(
  condition: PolicyCondition,
  ctx: ConditionEvalContext,
): Promise<ConditionEvaluation> {
  return evaluateNode(condition, 'condition', ctx);
}

/** 深度优先收集命中叶子（保持声明顺序 = 既有优先级） */
export function collectConditionHits(tree: ConditionEvaluation): PolicyHit[] {
  const hits: PolicyHit[] = [];
  const walk = (node: ConditionEvaluation): void => {
    if (node.type === 'rule' || node.type === 'aggregate') {
      if (node.matched) {
        hits.push({
          ruleIndex: hits.length,
          path: node.path,
          field: node.field ?? node.type,
          op: node.op as PolicyOperator,
          expected: node.expected,
          actual: node.actual,
          message: undefined,
          severity: node.severity ?? 'hard',
          approver_role: node.approver_role,
        });
      }
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return hits;
}

export interface ConditionLeaf {
  path: string;
  type: 'rule' | 'aggregate';
  field: string;
  op: string;
  expected: unknown;
  actual: unknown;
  matched: boolean;
  severity: 'hard' | 'soft';
}

/** 展开所有叶子（命中与未命中都返回，供试跑逐条展示） */
export function flattenConditionLeaves(tree: ConditionEvaluation): ConditionLeaf[] {
  const leaves: ConditionLeaf[] = [];
  const walk = (node: ConditionEvaluation): void => {
    if (node.type === 'rule' || node.type === 'aggregate') {
      leaves.push({
        path: node.path,
        type: node.type,
        field: node.field ?? node.type,
        op: node.op ?? '',
        expected: node.expected,
        actual: node.actual,
        matched: node.matched,
        severity: node.severity ?? 'hard',
      });
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return leaves;
}

/** 收集所有聚合节点明细（含未命中），供试跑展示「聚合值怎么算出来的」 */
export function collectAggregateDetails(tree: ConditionEvaluation): AggregateDetail[] {
  const details: AggregateDetail[] = [];
  const walk = (node: ConditionEvaluation): void => {
    if (node.aggregate) details.push(node.aggregate);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return details;
}
