'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  History,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Undo2,
  X,
} from 'lucide-react';

interface ApiEnvelope<T> {
  code: number;
  msg?: string;
  data: T;
}

type PolicyOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'exists'
  | 'absent';

type Severity = 'hard' | 'soft';
type PolicyScopeType = 'global' | 'tenant' | 'scenario' | 'tool';
type PolicyStatus = 'active' | 'draft' | 'retired';
type PolicyDecision = 'pass' | 'warn' | 'reject' | 'need_approval';

interface PolicyRule {
  field: string;
  op: PolicyOperator;
  value?: unknown;
  message?: string;
  severity?: Severity;
  approver_role?: string;
}

interface PolicyDefinition {
  id: string;
  key: string;
  version: number;
  scopeType: PolicyScopeType;
  scopeKey: string;
  status: PolicyStatus;
  defaultDecision: PolicyDecision;
  appliesWhen: PolicyRule | null;
  safetyLevel: string;
  approverRole: string | null;
  description: string | null;
  revision: number;
  checksum: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  rules: PolicyRule[];
  // 条件树（库表来源）：存在时优先于扁平规则求值，这里仅用于列表标识。
  condition?: Record<string, unknown> | null;
}

interface PolicyBinding {
  scenario_key: string;
  scenario_version: string;
  policy_key: string;
  policy_version: number;
}

interface PolicyListResponse {
  items: PolicyDefinition[];
  total: number;
  bindings: PolicyBinding[];
  visibility: 'platform' | 'tenant';
  tenant_id: string | null;
}

interface PolicySnapshot {
  status: PolicyStatus;
  default_decision: PolicyDecision;
  applies_when: PolicyRule | null;
  safety_level: string;
  approver_role: string | null;
  description: string | null;
  rules: PolicyRule[];
}

interface ChangeRecord {
  id: string;
  key: string;
  version: number;
  scopeType: PolicyScopeType;
  scopeKey: string;
  action: 'create' | 'update' | 'rollback' | 'migrate';
  revision: number;
  actorId: string | null;
  before: PolicySnapshot | null;
  after: PolicySnapshot | null;
  beforeChecksum: string | null;
  afterChecksum: string | null;
  requestedAt: string;
  activatedAt: string;
  durationMs: number | null;
}

interface RuleEvaluation {
  ruleIndex: number;
  field: string;
  op: PolicyOperator;
  expected: unknown;
  actual: unknown;
  matched: boolean;
  severity: Severity;
  message?: string;
}

interface DryRunResult {
  dry_run: boolean;
  decision: PolicyDecision;
  decision_source: 'no_hits_pass' | 'default';
  default_decision: PolicyDecision;
  default_applied: boolean;
  hit_count: number;
  hits: Array<Record<string, unknown>>;
  rules: RuleEvaluation[];
  input_digest: string;
  candidate_rules: boolean;
  version: number;
}

interface RuleDraft {
  field: string;
  op: PolicyOperator;
  value: string;
  severity: Severity;
  approver_role: string;
  message: string;
}

interface DraftState {
  status: PolicyStatus;
  defaultDecision: PolicyDecision;
  safetyLevel: string;
  approverRole: string;
  description: string;
  appliesWhenEnabled: boolean;
  appliesWhen: { field: string; op: PolicyOperator; value: string };
  rules: RuleDraft[];
}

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

const OPERATOR_LABELS: Record<PolicyOperator, string> = {
  eq: '等于',
  neq: '不等于',
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  in: '属于白名单',
  not_in: '不属于白名单',
  contains: '包含',
  exists: '字段存在',
  absent: '字段缺失',
};

const DECISION_LABELS: Record<string, string> = {
  pass: '放行',
  warn: '告警后放行',
  reject: '拒绝',
  need_approval: '转人工确认',
  allow: '放行',
  require_approval: '需人工确认',
};

const STATUS_LABELS: Record<PolicyStatus, string> = {
  active: '生效中',
  draft: '草稿',
  retired: '已停用',
};

const SCOPE_LABELS: Record<PolicyScopeType, string> = {
  global: '平台全局',
  tenant: '租户',
  scenario: '场景',
  tool: '工具',
};

const SAFETY_LABELS: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  critical: '极高',
};

const ROLE_LABELS: Record<string, string> = {
  admin: '管理员',
  member: '成员',
  viewer: '查看者',
};

const SEVERITY_LABELS: Record<Severity, string> = {
  hard: '硬拦截',
  soft: '软拦截（可人工放行）',
};

const ACTION_LABELS: Record<ChangeRecord['action'], string> = {
  create: '新建',
  update: '更新',
  rollback: '回滚',
  migrate: '迁移导入',
};

/**
 * 字段可读名与取值提示。
 *
 * 策略规则里存的是 `amount_cents` 这类原始字段名；业务人员需要看到
 * 「金额（分）」以及「100 = 1 元」这样的提示，否则改阈值就是在猜。
 * 未收录的字段按命名规则humanize，并保留原始名，避免隐藏真实字段。
 */
const FIELD_META: Record<string, { label: string; hint?: string }> = {
  amount_cents: { label: '金额（分）', hint: '以「分」存储：100 = 1 元' },
  standard_cents: { label: '标准额度（分）', hint: '与金额同单位（分）' },
  currency: { label: '币种', hint: '如 CNY / USD' },
  category: { label: '类别', hint: '业务分类枚举值' },
  vendor: { label: '供应商', hint: '供应方名称或编码' },
  mode: { label: '运行模式', hint: '场景选择的执行模式' },
  risk_level: { label: '风险等级', hint: 'low / medium / high / critical' },
  recommendation: { label: '模型建议', hint: '模型给出的处置建议' },
  actor_id: { label: '操作人', hint: '当前登录用户标识' },
  actor_role: { label: '操作人角色', hint: 'admin / member / viewer' },
  tenant_id: { label: '租户', hint: '当前实例所属租户' },
  instance_id: { label: '实例', hint: '当前内核实例标识' },
  subject: { label: '标题/事由', hint: '业务单据的标题或摘要' },
  quantity: { label: '数量', hint: '整数或小数' },
  target: { label: '操作对象', hint: '被操作资源的标识' },
};

function humanize(field: string): string {
  const suffix = field.slice(field.lastIndexOf('.') + 1);
  return suffix
    .split(/[_.]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function fieldLabel(field: string): string {
  const meta = FIELD_META[field];
  if (meta) return meta.label;
  if (field.endsWith('_cents')) return `${humanize(field.slice(0, -6))}（分）`;
  if (field.endsWith('_at')) return `${humanize(field.slice(0, -3))}（时间）`;
  if (field.endsWith('_id')) return `${humanize(field.slice(0, -3))}（标识）`;
  if (field.endsWith('_count')) return `${humanize(field.slice(0, -6))}（数量）`;
  return humanize(field);
}

function fieldHint(field: string): string {
  const meta = FIELD_META[field];
  if (meta?.hint) return meta.hint;
  if (field.endsWith('_cents')) return '以「分」存储：100 = 1 元';
  return `原始字段名：${field}`;
}

function fmtTime(value: string | null): string {
  if (!value) return '-';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function fmtValue(value: unknown): string {
  if (value === undefined) return '（未设置）';
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.map((item) => fmtValue(item)).join('、');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function shortChecksum(value: string | null): string {
  if (!value) return '-';
  return `${value.slice(0, 12)}…`;
}

function decisionBadge(decision: string) {
  const variant =
    decision === 'reject' ? 'destructive' : decision === 'pass' || decision === 'allow' ? 'default' : 'secondary';
  return <Badge variant={variant}>{DECISION_LABELS[decision] ?? decision}</Badge>;
}

function parseRuleValue(raw: string, op: PolicyOperator): unknown {
  if (op === 'exists' || op === 'absent') return undefined;
  const text = raw.trim();
  if (text === '') return undefined;
  if (op === 'in' || op === 'not_in') {
    if (text.startsWith('[')) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return text
      .split(/[,，]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  if (text.startsWith('{') || text.startsWith('[') || text.startsWith('"')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

function valueToText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === 'string' || typeof item === 'number')) {
      return value.join(',');
    }
    return JSON.stringify(value);
  }
  return JSON.stringify(value);
}

function ruleToDraft(rule: PolicyRule): RuleDraft {
  return {
    field: rule.field,
    op: rule.op,
    value: valueToText(rule.value),
    severity: rule.severity ?? 'hard',
    approver_role: rule.approver_role ?? '',
    message: rule.message ?? '',
  };
}

function draftFromDefinition(definition: PolicyDefinition): DraftState {
  return {
    status: definition.status,
    defaultDecision: definition.defaultDecision,
    safetyLevel: definition.safetyLevel,
    approverRole: definition.approverRole ?? '',
    description: definition.description ?? '',
    appliesWhenEnabled: Boolean(definition.appliesWhen),
    appliesWhen: {
      field: definition.appliesWhen?.field ?? '',
      op: definition.appliesWhen?.op ?? 'exists',
      value: valueToText(definition.appliesWhen?.value),
    },
    rules: definition.rules.map(ruleToDraft),
  };
}

function serializeRules(rules: RuleDraft[]): PolicyRule[] {
  return rules
    .filter((rule) => rule.field.trim() !== '')
    .map((rule) => ({
      field: rule.field.trim(),
      op: rule.op,
      value: parseRuleValue(rule.value, rule.op),
      severity: rule.severity,
      approver_role: rule.approver_role ? (rule.approver_role as PolicyRule['approver_role']) : undefined,
      message: rule.message.trim() ? rule.message.trim() : undefined,
    }));
}

function ruleSignature(rule: PolicyRule): string {
  return JSON.stringify([
    rule.field,
    rule.op,
    rule.value ?? null,
    rule.severity ?? 'hard',
    rule.approver_role ?? null,
    rule.message ?? null,
  ]);
}

interface RuleDiff {
  added: PolicyRule[];
  removed: PolicyRule[];
  changed: Array<{ before: PolicyRule; after: PolicyRule }>;
}

function diffRules(before: PolicyRule[], after: PolicyRule[]): RuleDiff {
  const beforeMap = new Map(before.map((rule) => [rule.field, rule]));
  const afterMap = new Map(after.map((rule) => [rule.field, rule]));
  const added: PolicyRule[] = [];
  const removed: PolicyRule[] = [];
  const changed: Array<{ before: PolicyRule; after: PolicyRule }> = [];
  for (const [field, rule] of afterMap) {
    const previous = beforeMap.get(field);
    if (!previous) added.push(rule);
    else if (ruleSignature(previous) !== ruleSignature(rule)) changed.push({ before: previous, after: rule });
  }
  for (const [field, rule] of beforeMap) {
    if (!afterMap.has(field)) removed.push(rule);
  }
  return { added, removed, changed };
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: 'no-store' });
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.code !== 0) {
    throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
  }
  return body.data;
}

async function postJson<T>(url: string, payload?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.code !== 0) {
    throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
  }
  return body.data;
}

function buildSampleInput(rules: PolicyRule[]): string {
  const sample: Record<string, unknown> = {};
  for (const rule of rules) {
    if (!rule.field || rule.field in sample) continue;
    if (rule.field.endsWith('_cents')) sample[rule.field] = 100000;
    else if (rule.field.endsWith('_at')) sample[rule.field] = new Date().toISOString();
    else if (rule.field.endsWith('_id')) sample[rule.field] = 'sample-id';
    else if (typeof rule.value === 'number') sample[rule.field] = rule.value;
    else if (Array.isArray(rule.value) && rule.value.length > 0) sample[rule.field] = rule.value[0];
    else sample[rule.field] = 'sample';
  }
  return JSON.stringify(sample, null, 2);
}

export default function PolicyRegistryPage() {
  const [role, setRole] = useState('');
  const [visibility, setVisibility] = useState<'platform' | 'tenant'>('tenant');
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [policies, setPolicies] = useState<PolicyDefinition[]>([]);
  const [bindings, setBindings] = useState<PolicyBinding[]>([]);
  const [selected, setSelected] = useState<PolicyDefinition | null>(null);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [keyFilter, setKeyFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  const [createMode, setCreateMode] = useState(false);
  const [createForm, setCreateForm] = useState({
    key: '',
    version: '1',
    scopeType: 'global',
    scopeKey: '*',
    description: '',
    defaultDecision: 'reject' as PolicyDecision,
    safetyLevel: 'medium',
    status: 'active' as PolicyStatus,
  });

  const [dryScenario, setDryScenario] = useState('');
  const [dryInput, setDryInput] = useState('{}');
  const [dryRunning, setDryRunning] = useState(false);
  const [savedRun, setSavedRun] = useState<DryRunResult | null>(null);
  const [draftRun, setDraftRun] = useState<DryRunResult | null>(null);
  const [dryError, setDryError] = useState<string | null>(null);

  const [history, setHistory] = useState<ChangeRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [expandedChange, setExpandedChange] = useState<string | null>(null);

  const [pendingChanges, setPendingChanges] = useState<
    Array<{
      id: string;
      policy_key: string;
      version: number;
      base_revision: number;
      proposed_revision: number;
      change_type: string;
      rollout_mode: string;
      rollout_percent: number;
      requested_by: string;
      requested_at: string | null;
    }>
  >([]);

  const scenarioOptions = useMemo(() => {
    if (!selected) return [];
    const matched = bindings.filter(
      (binding) =>
        binding.policy_key === selected.key &&
        Number(binding.policy_version) === Number(selected.version),
    );
    const unique = new Map<string, PolicyBinding>();
    for (const item of matched) unique.set(item.scenario_key, item);
    return Array.from(unique.values());
  }, [bindings, selected]);

  useEffect(() => {
    fetch('/api/v1/auth/me')
      .then((response) => response.json())
      .then((body) => {
        if (body?.code === 0) setRole(body.data?.role ?? '');
      })
      .catch(() => {});
  }, []);

  const loadPolicies = useCallback(async () => {
    const params = new URLSearchParams();
    if (keyFilter.trim()) params.set('key', keyFilter.trim());
    if (statusFilter) params.set('status', statusFilter);
    const data = await getJson<PolicyListResponse>(`/api/v1/kernel/policies?${params.toString()}`);
    setPolicies(data.items);
    setBindings(data.bindings ?? []);
    setVisibility(data.visibility);
    setTenantId(data.tenant_id);
    setSelected((current) => {
      if (!current) return current;
      return (
        data.items.find(
          (item) =>
            item.key === current.key &&
            item.version === current.version &&
            item.scopeType === current.scopeType &&
            item.scopeKey === current.scopeKey,
        ) ?? null
      );
    });
  }, [keyFilter, statusFilter]);

  const loadHistory = useCallback(async (definition: PolicyDefinition) => {
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams({
        version: String(definition.version),
        scope_type: definition.scopeType,
        scope_key: definition.scopeKey,
        limit: '50',
      });
      const data = await getJson<{ items: ChangeRecord[] }>(
        `/api/v1/kernel/policies/${encodeURIComponent(definition.key)}/rollback?${params.toString()}`,
      );
      setHistory(data.items);
    } catch (err) {
      setHistory([]);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const loadPendingChanges = useCallback(async () => {
    try {
      const data = await getJson<{ items: typeof pendingChanges }>(
        '/api/v1/kernel/policies/changes?status=pending',
      );
      setPendingChanges(data.items);
    } catch {
      setPendingChanges([]);
    }
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await loadPolicies();
      await loadPendingChanges();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [loadPolicies, loadPendingChanges]);

  const decideChange = async (id: string, action: 'approve' | 'reject') => {
    setSaving(true);
    setError(null);
    try {
      await postJson(`/api/v1/kernel/policies/changes/${encodeURIComponent(id)}/decide`, { action });
      setNotice(action === 'approve' ? '变更单已批准并生效' : '变更单已驳回');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!selected) {
      setDraft(null);
      setHistory([]);
      return;
    }
    setDraft(draftFromDefinition(selected));
    setSavedRun(null);
    setDraftRun(null);
    setDryError(null);
    setDryScenario('');
    setExpandedChange(null);
    setDryInput(buildSampleInput(selected.rules));
    void loadHistory(selected);
  }, [selected, loadHistory]);

  useEffect(() => {
    if (!selected) return;
    setDryScenario((current) => current || scenarioOptions[0]?.scenario_key || '');
  }, [selected, scenarioOptions]);

  const canWrite = role === 'admin';

  const draftPayload = useMemo(() => {
    if (!selected || !draft) return null;
    return {
      key: selected.key,
      version: selected.version,
      scopeType: selected.scopeType,
      scopeKey: selected.scopeKey,
      status: draft.status,
      defaultDecision: draft.defaultDecision,
      safetyLevel: draft.safetyLevel,
      approverRole: draft.approverRole || null,
      description: draft.description.trim() ? draft.description.trim() : null,
      appliesWhen: draft.appliesWhenEnabled
        ? {
            field: draft.appliesWhen.field.trim(),
            op: draft.appliesWhen.op,
            value: parseRuleValue(draft.appliesWhen.value, draft.appliesWhen.op),
          }
        : null,
      rules: serializeRules(draft.rules),
    };
  }, [selected, draft]);

  const originalPayload = useMemo(() => {
    if (!selected) return null;
    return {
      key: selected.key,
      version: selected.version,
      scopeType: selected.scopeType,
      scopeKey: selected.scopeKey,
      status: selected.status,
      defaultDecision: selected.defaultDecision,
      safetyLevel: selected.safetyLevel,
      approverRole: selected.approverRole,
      description: selected.description,
      appliesWhen: selected.appliesWhen,
      rules: selected.rules.map((rule) => ({
        field: rule.field,
        op: rule.op,
        value: rule.value ?? null,
        severity: rule.severity ?? 'hard',
        approver_role: rule.approver_role ?? null,
        message: rule.message ?? null,
      })),
    };
  }, [selected]);

  const dirty = useMemo(() => {
    if (!draftPayload || !originalPayload) return false;
    return JSON.stringify(draftPayload) !== JSON.stringify(originalPayload);
  }, [draftPayload, originalPayload]);

  const fieldRows = useMemo(() => {
    if (!draft) return [];
    const fields = new Set<string>();
    for (const rule of draft.rules) if (rule.field.trim()) fields.add(rule.field.trim());
    if (draft.appliesWhenEnabled && draft.appliesWhen.field.trim()) fields.add(draft.appliesWhen.field.trim());
    return Array.from(fields).map((field) => {
      const currentRules = (selected?.rules ?? []).filter((rule) => rule.field === field);
      const observed = (draftRun?.rules ?? []).find((rule) => rule.field === field)?.actual;
      return { field, currentRules, observed };
    });
  }, [draft, selected, draftRun]);

  const selectPolicy = (definition: PolicyDefinition) => {
    setCreateMode(false);
    setNotice(null);
    setError(null);
    setSelected(definition);
  };

  const startCreate = () => {
    setCreateMode(true);
    setSelected(null);
    setNotice(null);
    setError(null);
    setCreateForm({
      key: '',
      version: '1',
      scopeType: visibility === 'platform' ? 'global' : 'tenant',
      scopeKey: visibility === 'platform' ? '*' : tenantId ?? '',
      description: '',
      defaultDecision: 'reject',
      safetyLevel: 'medium',
      status: 'active',
    });
  };

  const updateRule = (index: number, patch: Partial<RuleDraft>) => {
    setDraft((current) => {
      if (!current) return current;
      const rules = current.rules.map((rule, position) =>
        position === index ? { ...rule, ...patch } : rule,
      );
      return { ...current, rules };
    });
  };

  const addRule = () => {
    setDraft((current) =>
      current
        ? {
            ...current,
            rules: [
              ...current.rules,
              { field: '', op: 'lte', value: '', severity: 'hard', approver_role: '', message: '' },
            ],
          }
        : current,
    );
  };

  const removeRule = (index: number) => {
    setDraft((current) =>
      current ? { ...current, rules: current.rules.filter((_, position) => position !== index) } : current,
    );
  };

  const submit = async () => {
    if (!draftPayload) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const data = await postJson<{ definition: PolicyDefinition | null; change?: { id: string; proposed_revision: number } }>(
        '/api/v1/kernel/policies',
        draftPayload,
      );
      if (data.change) {
        setNotice(
          `已提交变更单 ${data.change.id}（revision ${data.change.proposed_revision}），待审批通过后生效；可在上方「待审批变更单」中批准或驳回。`,
        );
        await refresh();
        return;
      }
      if (!data.definition) return;
      setNotice(
        `已提交：${data.definition.key}@${data.definition.version}（revision ${data.definition.revision}，checksum ${shortChecksum(data.definition.checksum)}）。下一次求值即生效，无需发布场景包。`,
      );
      await loadPolicies();
      setSelected(data.definition);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const createPolicy = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const data = await postJson<{ definition: PolicyDefinition }>('/api/v1/kernel/policies', {
        key: createForm.key.trim(),
        version: Number(createForm.version),
        scopeType: createForm.scopeType,
        scopeKey: createForm.scopeKey.trim(),
        status: createForm.status,
        defaultDecision: createForm.defaultDecision,
        safetyLevel: createForm.safetyLevel,
        description: createForm.description.trim() ? createForm.description.trim() : null,
        rules: [],
      });
      setCreateMode(false);
      setNotice(`策略已创建：${data.definition.key}@${data.definition.version}。现在可以添加规则并试跑。`);
      const list = await getJson<PolicyListResponse>('/api/v1/kernel/policies');
      setPolicies(list.items);
      setBindings(list.bindings ?? []);
      setSelected(data.definition);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const runDry = async () => {
    if (!selected || !draft) return;
    setDryRunning(true);
    setDryError(null);
    setSavedRun(null);
    setDraftRun(null);
    const scenarioKey = (dryScenario.trim() || scenarioOptions[0]?.scenario_key || '').trim();
    if (!scenarioKey) {
      setDryError('该策略未被任何已准入场景声明，无法试跑。请确认策略 key@version 已被场景 manifest 引用。');
      setDryRunning(false);
      return;
    }
    let input: Record<string, unknown>;
    try {
      const parsed = JSON.parse(dryInput) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('输入必须是 JSON 对象');
      input = parsed as Record<string, unknown>;
    } catch (err) {
      setDryError(`试跑输入不是合法 JSON 对象：${err instanceof Error ? err.message : String(err)}`);
      setDryRunning(false);
      return;
    }

    const candidateRules = serializeRules(draft.rules);
    const base = `/api/v1/kernel/scenarios/${encodeURIComponent(scenarioKey)}/policies/${encodeURIComponent(selected.key)}/dry-run`;
    const requests: Array<Promise<unknown>> = [
      postJson<DryRunResult>(base, { input }).then((result) => setSavedRun(result)),
    ];
    if (candidateRules.length > 0) {
      requests.push(
        postJson<DryRunResult>(base, {
          input,
          rules: candidateRules,
          default: draft.defaultDecision,
          version: selected.version,
        }).then((result) => setDraftRun(result)),
      );
    } else {
      // 0 条规则 = 无命中，按内核语义直接放行；不伪造后端结果，明确标注为本地语义。
      setDraftRun({
        dry_run: true,
        decision: 'pass',
        decision_source: 'no_hits_pass',
        default_decision: draft.defaultDecision,
        default_applied: false,
        hit_count: 0,
        hits: [],
        rules: [],
        input_digest: '-',
        candidate_rules: true,
        version: selected.version,
      });
    }
    const results = await Promise.allSettled(requests);
    const errors = results
      .filter((item): item is PromiseRejectedResult => item.status === 'rejected')
      .map((item) => (item.reason instanceof Error ? item.reason.message : String(item.reason)));
    if (errors.length > 0) setDryError(errors.join('；'));
    setDryRunning(false);
  };

  const rollback = async (record: ChangeRecord) => {
    if (!selected) return;
    const currentSnapshot: PolicySnapshot = {
      status: selected.status,
      default_decision: selected.defaultDecision,
      applies_when: selected.appliesWhen,
      safety_level: selected.safetyLevel,
      approver_role: selected.approverRole,
      description: selected.description,
      rules: selected.rules,
    };
    const targetRules = record.after?.rules ?? [];
    const diff = diffRules(currentSnapshot.rules, targetRules);
    const summary = [
      `恢复到 revision ${record.revision}（${ACTION_LABELS[record.action]}）`,
      `目标 checksum：${record.afterChecksum ?? '-'}`,
      `规则变化：新增 ${diff.added.length} 条、删除 ${diff.removed.length} 条、修改 ${diff.changed.length} 条`,
      diff.changed
        .slice(0, 5)
        .map(
          (item) =>
            `· ${item.before.field}：${fmtValue(item.before.value)} → ${fmtValue(item.after.value)}`,
        )
        .join('\n'),
    ]
      .filter(Boolean)
      .join('\n');
    if (!window.confirm(`确认回滚？\n\n${summary}`)) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const data = await postJson<{ definition: PolicyDefinition }>(
        `/api/v1/kernel/policies/${encodeURIComponent(selected.key)}/rollback`,
        {
          version: selected.version,
          scope_type: selected.scopeType,
          scope_key: selected.scopeKey,
          target_revision: record.revision,
        },
      );
      setNotice(
        `已回滚到 revision ${record.revision}，并按新 revision ${data.definition.revision} 记录（checksum ${shortChecksum(data.definition.checksum)}）。`,
      );
      await loadPolicies();
      setSelected(data.definition);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (role && role !== 'admin') {
    return (
      <div className="p-6">
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground">
            策略管理仅对管理员开放。当前角色：{ROLE_LABELS[role] ?? role}。
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <ShieldCheck className="h-6 w-6 text-blue-500" />
            策略管理
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            选策略 → 改阈值/白名单 → 试跑对比 → 提交变更单 → 审批 → 按租户/比例灰度 → 可暂停、可回滚。租户作用域的改动不会直接生效。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline">
            {visibility === 'platform' ? '平台管理员视角（全量作用域）' : `租户管理员视角（${tenantId ?? '-'}）`}
          </Badge>
          <Button variant="outline" onClick={() => void refresh()} disabled={loading}>
            <RefreshCw className={`h-4 w-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </Button>
          <Button onClick={startCreate} disabled={!canWrite}>
            <Plus className="h-4 w-4 mr-2" />
            新建策略
          </Button>
        </div>
      </div>

      {notice && (
        <div className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 flex items-center gap-2">
          <AlertCircle className="h-4 w-4" />
          {error}
        </div>
      )}

      {pendingChanges.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">待审批变更单（{pendingChanges.length}）</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {pendingChanges.map((change) => (
              <div
                key={change.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm"
              >
                <div>
                  <span className="font-medium">
                    {change.policy_key}@{change.version}
                  </span>
                  <span className="ml-2 text-muted-foreground">
                    revision {change.base_revision} → {change.proposed_revision}
                    （{change.change_type === 'rollback' ? '回滚' : '修改'}
                    {change.rollout_mode !== 'immediate'
                      ? `，灰度 ${change.rollout_mode === 'percent' ? `${change.rollout_percent}%` : '指定租户'}`
                      : '，立即生效'}）
                  </span>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" disabled={saving} onClick={() => void decideChange(change.id, 'approve')}>
                    批准
                  </Button>
                  <Button size="sm" variant="outline" disabled={saving} onClick={() => void decideChange(change.id, 'reject')}>
                    驳回
                  </Button>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <Card className="xl:col-span-4">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">策略库（{policies.length}）</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex gap-2">
              <Input
                className="h-9"
                placeholder="按 key 过滤，如 expense.gate"
                value={keyFilter}
                onChange={(event) => setKeyFilter(event.target.value)}
              />
              <select
                className="h-9 rounded-md border bg-background px-2 text-sm"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value)}
              >
                <option value="">全部状态</option>
                <option value="active">生效中</option>
                <option value="draft">草稿</option>
                <option value="retired">已停用</option>
              </select>
            </div>

            <div className="max-h-[680px] space-y-2 overflow-auto pr-1">
              {policies.length === 0 && (
                <p className="text-sm text-muted-foreground py-6 text-center">
                  当前作用域没有可见策略
                </p>
              )}
              {policies.map((item) => {
                const active =
                  selected?.key === item.key &&
                  selected.version === item.version &&
                  selected.scopeType === item.scopeType &&
                  selected.scopeKey === item.scopeKey;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => selectPolicy(item)}
                    className={`w-full rounded-lg border p-3 text-left transition-colors ${
                      active ? 'border-blue-400 bg-blue-50' : 'hover:bg-muted/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-sm">
                        {item.key}@{item.version}
                      </span>
                      <Badge variant={item.status === 'active' ? 'default' : 'outline'}>
                        {STATUS_LABELS[item.status]}
                      </Badge>
                    </div>
                    <div className="mt-1 text-xs text-muted-foreground">
                      {SCOPE_LABELS[item.scopeType]}
                      {item.scopeType !== 'global' ? ` · ${item.scopeKey}` : ''} ·{' '}
                      {item.condition ? '条件树' : `${item.rules.length} 条规则`}
                    </div>
                    <div className="mt-1 text-[11px] text-muted-foreground font-mono">
                      r{item.revision} · {shortChecksum(item.checksum)}
                    </div>
                    {item.description && (
                      <div className="mt-1 text-xs line-clamp-2">{item.description}</div>
                    )}
                  </button>
                );
              })}
            </div>
          </CardContent>
        </Card>

        <div className="xl:col-span-8 space-y-4">
          {createMode && (
            <Card>
              <CardHeader className="pb-2 flex flex-row items-center justify-between">
                <CardTitle className="text-base">新建策略</CardTitle>
                <Button size="sm" variant="ghost" onClick={() => setCreateMode(false)}>
                  <X className="h-4 w-4" />
                </Button>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <label className="text-sm space-y-1">
                    <span className="text-muted-foreground">策略 key（domain.action）</span>
                    <Input
                      placeholder="例如 order.gate"
                      value={createForm.key}
                      onChange={(event) => setCreateForm({ ...createForm, key: event.target.value })}
                    />
                  </label>
                  <label className="text-sm space-y-1">
                    <span className="text-muted-foreground">版本</span>
                    <Input
                      type="number"
                      min={1}
                      value={createForm.version}
                      onChange={(event) => setCreateForm({ ...createForm, version: event.target.value })}
                    />
                  </label>
                  <label className="text-sm space-y-1">
                    <span className="text-muted-foreground">作用域</span>
                    <select
                      className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                      value={createForm.scopeType}
                      onChange={(event) => {
                        const scopeType = event.target.value;
                        setCreateForm({
                          ...createForm,
                          scopeType,
                          scopeKey:
                            scopeType === 'global'
                              ? '*'
                              : scopeType === 'tenant'
                                ? tenantId ?? ''
                                : '',
                        });
                      }}
                      disabled={visibility === 'tenant'}
                    >
                      {visibility === 'platform' && <option value="global">平台全局</option>}
                      <option value="tenant">租户</option>
                      {visibility === 'platform' && <option value="scenario">场景</option>}
                      {visibility === 'platform' && <option value="tool">工具</option>}
                    </select>
                  </label>
                  <label className="text-sm space-y-1">
                    <span className="text-muted-foreground">作用域值</span>
                    <Input
                      placeholder={createForm.scopeType === 'global' ? '*' : 'tenant / scenario / tool'}
                      value={createForm.scopeKey}
                      onChange={(event) => setCreateForm({ ...createForm, scopeKey: event.target.value })}
                      disabled={createForm.scopeType === 'global'}
                    />
                  </label>
                  <label className="text-sm space-y-1">
                    <span className="text-muted-foreground">默认处置（命中硬规则时）</span>
                    <select
                      className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                      value={createForm.defaultDecision}
                      onChange={(event) =>
                        setCreateForm({ ...createForm, defaultDecision: event.target.value as PolicyDecision })
                      }
                    >
                      <option value="reject">拒绝</option>
                      <option value="need_approval">转人工确认</option>
                      <option value="pass">放行</option>
                      <option value="warn">告警后放行</option>
                    </select>
                  </label>
                  <label className="text-sm space-y-1">
                    <span className="text-muted-foreground">安全等级</span>
                    <select
                      className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                      value={createForm.safetyLevel}
                      onChange={(event) => setCreateForm({ ...createForm, safetyLevel: event.target.value })}
                    >
                      {Object.entries(SAFETY_LABELS).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="text-sm space-y-1 block">
                  <span className="text-muted-foreground">说明（给业务人员看）</span>
                  <Textarea
                    className="min-h-16"
                    value={createForm.description}
                    onChange={(event) => setCreateForm({ ...createForm, description: event.target.value })}
                  />
                </label>
                <div className="flex gap-2">
                  <Button onClick={() => void createPolicy()} disabled={saving || !createForm.key.trim()}>
                    <Save className="h-4 w-4 mr-2" />
                    创建
                  </Button>
                  <Button variant="outline" onClick={() => setCreateMode(false)}>
                    取消
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  创建后是 0 条规则的策略；添加规则 → 试跑 → 提交，同样不需要发版。
                </p>
              </CardContent>
            </Card>
          )}

          {!selected && !createMode && (
            <Card>
              <CardContent className="p-8 text-sm text-muted-foreground text-center">
                从左侧选择一个策略，或新建一条策略开始。
              </CardContent>
            </Card>
          )}

          {selected && draft && (
            <>
              <Card>
                <CardHeader className="pb-2 flex flex-row items-start justify-between gap-3">
                  <div>
                    <CardTitle className="text-base">
                      {selected.key}@{selected.version}
                      <span className="ml-2 text-xs font-normal text-muted-foreground">
                        {SCOPE_LABELS[selected.scopeType]}
                        {selected.scopeType !== 'global' ? ` · ${selected.scopeKey}` : ''}
                      </span>
                    </CardTitle>
                    <div className="mt-1 text-xs text-muted-foreground font-mono">
                      revision {selected.revision} · checksum {selected.checksum ?? '-'} · 更新于{' '}
                      {fmtTime(selected.updatedAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {dirty && <Badge variant="secondary">有未提交修改</Badge>}
                    <Button onClick={() => void submit()} disabled={!canWrite || saving || !dirty}>
                      <Save className="h-4 w-4 mr-2" />
                      提交变更
                    </Button>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <label className="text-sm space-y-1">
                      <span className="text-muted-foreground">状态</span>
                      <select
                        className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                        value={draft.status}
                        onChange={(event) =>
                          setDraft({ ...draft, status: event.target.value as PolicyStatus })
                        }
                      >
                        {Object.entries(STATUS_LABELS).map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-sm space-y-1">
                      <span className="text-muted-foreground">默认处置（硬规则命中）</span>
                      <select
                        className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                        value={draft.defaultDecision}
                        onChange={(event) =>
                          setDraft({ ...draft, defaultDecision: event.target.value as PolicyDecision })
                        }
                      >
                        <option value="reject">拒绝</option>
                        <option value="need_approval">转人工确认</option>
                        <option value="pass">放行</option>
                        <option value="warn">告警后放行</option>
                      </select>
                    </label>
                    <label className="text-sm space-y-1">
                      <span className="text-muted-foreground">安全等级</span>
                      <select
                        className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                        value={draft.safetyLevel}
                        onChange={(event) => setDraft({ ...draft, safetyLevel: event.target.value })}
                      >
                        {Object.entries(SAFETY_LABELS).map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-sm space-y-1">
                      <span className="text-muted-foreground">默认审批角色</span>
                      <select
                        className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                        value={draft.approverRole}
                        onChange={(event) => setDraft({ ...draft, approverRole: event.target.value })}
                      >
                        <option value="">未指定</option>
                        <option value="admin">管理员</option>
                        <option value="member">成员</option>
                      </select>
                    </label>
                    <label className="text-sm space-y-1 md:col-span-2">
                      <span className="text-muted-foreground">说明</span>
                      <Input
                        value={draft.description}
                        onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                        placeholder="这条策略管什么、为什么这样设"
                      />
                    </label>
                  </div>

                  <div className="rounded-md border p-3 space-y-2">
                    <label className="flex items-center gap-2 text-sm font-medium">
                      <input
                        type="checkbox"
                        checked={draft.appliesWhenEnabled}
                        onChange={(event) =>
                          setDraft({ ...draft, appliesWhenEnabled: event.target.checked })
                        }
                      />
                      适用条件（不满足时策略不参与判定，直接放行）
                    </label>
                    {draft.appliesWhenEnabled && (
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                        <Input
                          placeholder="字段，如 amount_cents"
                          value={draft.appliesWhen.field}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              appliesWhen: { ...draft.appliesWhen, field: event.target.value },
                            })
                          }
                        />
                        <select
                          className="h-9 rounded-md border bg-background px-2 text-sm"
                          value={draft.appliesWhen.op}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              appliesWhen: {
                                ...draft.appliesWhen,
                                op: event.target.value as PolicyOperator,
                              },
                            })
                          }
                        >
                          {OPERATORS.map((op) => (
                            <option key={op} value={op}>
                              {OPERATOR_LABELS[op]}
                            </option>
                          ))}
                        </select>
                        <Input
                          placeholder="值"
                          value={draft.appliesWhen.value}
                          disabled={draft.appliesWhen.op === 'exists' || draft.appliesWhen.op === 'absent'}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              appliesWhen: { ...draft.appliesWhen, value: event.target.value },
                            })
                          }
                        />
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <div className="text-sm font-medium">规则（{draft.rules.length}）</div>
                      <Button size="sm" variant="outline" onClick={addRule} disabled={!canWrite}>
                        <Plus className="h-3.5 w-3.5 mr-1" />
                        添加规则
                      </Button>
                    </div>
                    <div className="overflow-auto rounded border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-[170px]">字段</TableHead>
                            <TableHead className="w-[130px]">算子</TableHead>
                            <TableHead className="w-[180px]">阈值 / 白名单</TableHead>
                            <TableHead className="w-[110px]">强度</TableHead>
                            <TableHead className="w-[110px]">审批角色</TableHead>
                            <TableHead>提示文案</TableHead>
                            <TableHead className="w-[60px]">操作</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {draft.rules.length === 0 && (
                            <TableRow>
                              <TableCell colSpan={7} className="text-center text-muted-foreground py-5">
                                还没有规则：无命中时按「放行」处理
                              </TableCell>
                            </TableRow>
                          )}
                          {draft.rules.map((rule, index) => (
                            <TableRow key={`${index}-${rule.field}`}>
                              <TableCell>
                                <Input
                                  className="h-8 font-mono text-xs"
                                  placeholder="amount_cents"
                                  value={rule.field}
                                  onChange={(event) => updateRule(index, { field: event.target.value })}
                                />
                                {rule.field.trim() && (
                                  <div className="mt-1 text-[11px] text-muted-foreground">
                                    {fieldLabel(rule.field.trim())}
                                    <span className="ml-1 font-mono">({rule.field.trim()})</span>
                                  </div>
                                )}
                              </TableCell>
                              <TableCell>
                                <select
                                  className="h-8 w-full rounded-md border bg-background px-1 text-xs"
                                  value={rule.op}
                                  onChange={(event) =>
                                    updateRule(index, { op: event.target.value as PolicyOperator })
                                  }
                                >
                                  {OPERATORS.map((op) => (
                                    <option key={op} value={op}>
                                      {OPERATOR_LABELS[op]}
                                    </option>
                                  ))}
                                </select>
                              </TableCell>
                              <TableCell>
                                <Input
                                  className="h-8 text-xs"
                                  placeholder={
                                    rule.op === 'in' || rule.op === 'not_in'
                                      ? 'A,B,C 或 ["A","B"]'
                                      : rule.op === 'exists' || rule.op === 'absent'
                                        ? '无需填写'
                                        : '阈值'
                                  }
                                  value={rule.value}
                                  disabled={rule.op === 'exists' || rule.op === 'absent'}
                                  onChange={(event) => updateRule(index, { value: event.target.value })}
                                />
                                {rule.field.trim() && (
                                  <div className="mt-1 text-[11px] text-muted-foreground">
                                    {fieldHint(rule.field.trim())}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell>
                                <select
                                  className="h-8 w-full rounded-md border bg-background px-1 text-xs"
                                  value={rule.severity}
                                  onChange={(event) =>
                                    updateRule(index, { severity: event.target.value as Severity })
                                  }
                                >
                                  <option value="hard">硬拦截</option>
                                  <option value="soft">软拦截</option>
                                </select>
                              </TableCell>
                              <TableCell>
                                <select
                                  className="h-8 w-full rounded-md border bg-background px-1 text-xs"
                                  value={rule.approver_role}
                                  onChange={(event) =>
                                    updateRule(index, { approver_role: event.target.value })
                                  }
                                >
                                  <option value="">跟随策略</option>
                                  <option value="admin">管理员</option>
                                  <option value="member">成员</option>
                                </select>
                              </TableCell>
                              <TableCell>
                                <Input
                                  className="h-8 text-xs"
                                  placeholder="命中时给业务人员看的说明"
                                  value={rule.message}
                                  onChange={(event) => updateRule(index, { message: event.target.value })}
                                />
                              </TableCell>
                              <TableCell>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => removeRule(index)}
                                  disabled={!canWrite}
                                >
                                  <X className="h-4 w-4" />
                                </Button>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base flex items-center gap-2">
                    <FlaskConical className="h-4 w-4" />
                    试跑对比（不创建实例、不写业务表）
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <label className="text-sm space-y-1">
                      <span className="text-muted-foreground">试跑场景（来自已准入场景的引用）</span>
                      {scenarioOptions.length > 0 ? (
                        <select
                          className="h-9 w-full rounded-md border bg-background px-2 text-sm"
                          value={dryScenario}
                          onChange={(event) => setDryScenario(event.target.value)}
                        >
                          {scenarioOptions.map((option) => (
                            <option key={option.scenario_key} value={option.scenario_key}>
                              {option.scenario_key}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <Input
                          placeholder="没有绑定场景，可手动输入已准入场景 key"
                          value={dryScenario}
                          onChange={(event) => setDryScenario(event.target.value)}
                        />
                      )}
                    </label>
                    <div className="text-xs text-muted-foreground self-end pb-2">
                      同一份输入分别按「库中已保存规则」和「当前草稿」求值，右侧是改后结果。
                    </div>
                  </div>
                  <label className="text-sm space-y-1 block">
                    <span className="text-muted-foreground">试跑输入（JSON 对象）</span>
                    <Textarea
                      className="min-h-32 font-mono text-xs"
                      value={dryInput}
                      onChange={(event) => setDryInput(event.target.value)}
                    />
                  </label>
                  <Button onClick={() => void runDry()} disabled={dryRunning}>
                    <FlaskConical className={`h-4 w-4 mr-2 ${dryRunning ? 'animate-pulse' : ''}`} />
                    试跑并对比
                  </Button>

                  {dryError && (
                    <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                      {dryError}
                    </div>
                  )}

                  {(savedRun || draftRun) && (
                    <>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <Card>
                          <CardHeader className="pb-2">
                            <CardTitle className="text-sm">改前（库中已保存）</CardTitle>
                          </CardHeader>
                          <CardContent className="text-sm space-y-1">
                            {savedRun ? (
                              <>
                                <div className="flex items-center gap-2">
                                  {decisionBadge(savedRun.decision)}
                                  <span className="text-xs text-muted-foreground">
                                    命中 {savedRun.hit_count} 条 ·{' '}
                                    {savedRun.decision_source === 'no_hits_pass' ? '无命中放行' : '走默认分支'} · v
                                    {savedRun.version}
                                  </span>
                                </div>
                                <div className="text-[11px] text-muted-foreground font-mono">
                                  input {savedRun.input_digest.slice(0, 16)}…
                                </div>
                              </>
                            ) : (
                              <span className="text-muted-foreground">未取得改前结果</span>
                            )}
                          </CardContent>
                        </Card>
                        <Card>
                          <CardHeader className="pb-2">
                            <CardTitle className="text-sm">改后（当前草稿）</CardTitle>
                          </CardHeader>
                          <CardContent className="text-sm space-y-1">
                            {draftRun ? (
                              <>
                                <div className="flex items-center gap-2">
                                  {decisionBadge(draftRun.decision)}
                                  <span className="text-xs text-muted-foreground">
                                    命中 {draftRun.hit_count} 条 ·{' '}
                                    {draftRun.decision_source === 'no_hits_pass' ? '无命中放行' : '走默认分支'} · v
                                    {draftRun.version}
                                  </span>
                                </div>
                                <div className="text-[11px] text-muted-foreground font-mono">
                                  {draftRun.rules.length === 0
                                    ? '草稿无规则：按无命中放行'
                                    : `input ${draftRun.input_digest.slice(0, 16)}…`}
                                </div>
                              </>
                            ) : (
                              <span className="text-muted-foreground">未取得改后结果</span>
                            )}
                          </CardContent>
                        </Card>
                      </div>

                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                        <div>
                          <div className="text-xs text-muted-foreground mb-1">改前逐条规则求值</div>
                          <div className="max-h-64 overflow-auto rounded border">
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead>字段</TableHead>
                                  <TableHead>算子</TableHead>
                                  <TableHead>阈值</TableHead>
                                  <TableHead>实际</TableHead>
                                  <TableHead>命中</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {(savedRun?.rules ?? []).length === 0 && (
                                  <TableRow>
                                    <TableCell colSpan={5} className="text-xs text-muted-foreground">
                                      没有规则
                                    </TableCell>
                                  </TableRow>
                                )}
                                {(savedRun?.rules ?? []).map((rule) => (
                                  <TableRow key={`saved-${rule.ruleIndex}`}>
                                    <TableCell className="text-xs">
                                      {fieldLabel(rule.field)}
                                      <div className="font-mono text-[10px] text-muted-foreground">
                                        {rule.field}
                                      </div>
                                    </TableCell>
                                    <TableCell className="text-xs">{OPERATOR_LABELS[rule.op]}</TableCell>
                                    <TableCell className="text-xs">{fmtValue(rule.expected)}</TableCell>
                                    <TableCell className="text-xs">{fmtValue(rule.actual)}</TableCell>
                                    <TableCell>
                                      <Badge variant={rule.matched ? 'destructive' : 'outline'}>
                                        {rule.matched ? '命中' : '未命中'}
                                      </Badge>
                                    </TableCell>
                                  </TableRow>
                                ))}
                              </TableBody>
                            </Table>
                          </div>
                        </div>
                        <div>
                          <div className="text-xs text-muted-foreground mb-1">改后逐条规则求值</div>
                          <div className="max-h-64 overflow-auto rounded border">
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead>字段</TableHead>
                                  <TableHead>算子</TableHead>
                                  <TableHead>阈值</TableHead>
                                  <TableHead>实际</TableHead>
                                  <TableHead>命中</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {(draftRun?.rules ?? []).length === 0 && (
                                  <TableRow>
                                    <TableCell colSpan={5} className="text-xs text-muted-foreground">
                                      没有规则
                                    </TableCell>
                                  </TableRow>
                                )}
                                {(draftRun?.rules ?? []).map((rule) => (
                                  <TableRow key={`draft-${rule.ruleIndex}`}>
                                    <TableCell className="text-xs">
                                      {fieldLabel(rule.field)}
                                      <div className="font-mono text-[10px] text-muted-foreground">
                                        {rule.field}
                                      </div>
                                    </TableCell>
                                    <TableCell className="text-xs">{OPERATOR_LABELS[rule.op]}</TableCell>
                                    <TableCell className="text-xs">{fmtValue(rule.expected)}</TableCell>
                                    <TableCell className="text-xs">{fmtValue(rule.actual)}</TableCell>
                                    <TableCell>
                                      <Badge variant={rule.matched ? 'destructive' : 'outline'}>
                                        {rule.matched ? '命中' : '未命中'}
                                      </Badge>
                                    </TableCell>
                                  </TableRow>
                                ))}
                              </TableBody>
                            </Table>
                          </div>
                        </div>
                      </div>

                      {fieldRows.length > 0 && (
                        <div>
                          <div className="text-xs text-muted-foreground mb-1">
                            字段说明与当前值（当前生效阈值 / 本次试跑实际值）
                          </div>
                          <div className="rounded border">
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead>可读名称</TableHead>
                                  <TableHead>原始字段</TableHead>
                                  <TableHead>说明</TableHead>
                                  <TableHead>当前生效阈值</TableHead>
                                  <TableHead>本次试跑实际值</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {fieldRows.map((row) => (
                                  <TableRow key={row.field}>
                                    <TableCell className="text-xs">{fieldLabel(row.field)}</TableCell>
                                    <TableCell className="font-mono text-[11px]">{row.field}</TableCell>
                                    <TableCell className="text-xs text-muted-foreground">
                                      {fieldHint(row.field)}
                                    </TableCell>
                                    <TableCell className="text-xs">
                                      {row.currentRules.length === 0
                                        ? '（无规则）'
                                        : row.currentRules
                                            .map(
                                              (rule) =>
                                                `${OPERATOR_LABELS[rule.op]} ${fmtValue(rule.value)}`,
                                            )
                                            .join('；')}
                                    </TableCell>
                                    <TableCell className="text-xs">{fmtValue(row.observed)}</TableCell>
                                  </TableRow>
                                ))}
                              </TableBody>
                            </Table>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2 flex flex-row items-center justify-between">
                  <CardTitle className="text-base flex items-center gap-2">
                    <History className="h-4 w-4" />
                    变更历史与回滚
                  </CardTitle>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => selected && void loadHistory(selected)}
                    disabled={historyLoading}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 mr-1 ${historyLoading ? 'animate-spin' : ''}`} />
                    刷新历史
                  </Button>
                </CardHeader>
                <CardContent>
                  <div className="rounded border overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-[80px]">revision</TableHead>
                          <TableHead className="w-[90px]">动作</TableHead>
                          <TableHead className="w-[150px]">checksum</TableHead>
                          <TableHead className="w-[80px]">规则数</TableHead>
                          <TableHead className="w-[140px]">操作人</TableHead>
                          <TableHead className="w-[170px]">时间</TableHead>
                          <TableHead>影响</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {history.length === 0 && (
                          <TableRow>
                            <TableCell colSpan={7} className="text-center text-muted-foreground py-5">
                              {historyLoading ? '加载中…' : '暂无变更记录'}
                            </TableCell>
                          </TableRow>
                        )}
                        {history.map((record) => {
                          const currentSnapshot: PolicySnapshot | null = selected
                            ? {
                                status: selected.status,
                                default_decision: selected.defaultDecision,
                                applies_when: selected.appliesWhen,
                                safety_level: selected.safetyLevel,
                                approver_role: selected.approverRole,
                                description: selected.description,
                                rules: selected.rules,
                              }
                            : null;
                          const targetRules = record.after?.rules ?? [];
                          const diff = diffRules(currentSnapshot?.rules ?? [], targetRules);
                          const expanded = expandedChange === record.id;
                          return (
                            <TableRow key={record.id}>
                              <TableCell className="text-xs font-mono">r{record.revision}</TableCell>
                              <TableCell className="text-xs">{ACTION_LABELS[record.action]}</TableCell>
                              <TableCell className="text-[11px] font-mono">
                                {shortChecksum(record.afterChecksum)}
                              </TableCell>
                              <TableCell className="text-xs">{targetRules.length}</TableCell>
                              <TableCell className="text-xs">{record.actorId ?? '-'}</TableCell>
                              <TableCell className="text-xs">{fmtTime(record.activatedAt)}</TableCell>
                              <TableCell>
                                <div className="flex items-center gap-2">
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => setExpandedChange(expanded ? null : record.id)}
                                  >
                                    {expanded ? (
                                      <ChevronDown className="h-3.5 w-3.5" />
                                    ) : (
                                      <ChevronRight className="h-3.5 w-3.5" />
                                    )}
                                    {expanded ? '收起' : '查看影响'}
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={!canWrite || saving || record.revision === selected?.revision}
                                    onClick={() => void rollback(record)}
                                  >
                                    <Undo2 className="h-3.5 w-3.5 mr-1" />
                                    回滚到此版本
                                  </Button>
                                </div>
                                {expanded && (
                                  <div className="mt-2 rounded bg-muted p-2 text-xs space-y-1">
                                    <div className="font-mono text-[11px]">
                                      目标 checksum：{record.afterChecksum ?? '-'}
                                    </div>
                                    <div>
                                      规则变化：新增 {diff.added.length} / 删除 {diff.removed.length} / 修改{' '}
                                      {diff.changed.length}
                                    </div>
                                    {diff.added.map((rule) => (
                                      <div key={`add-${record.id}-${rule.field}`} className="text-emerald-700">
                                        + {fieldLabel(rule.field)}（{rule.field}） {OPERATOR_LABELS[rule.op]}{' '}
                                        {fmtValue(rule.value)}
                                      </div>
                                    ))}
                                    {diff.removed.map((rule) => (
                                      <div key={`del-${record.id}-${rule.field}`} className="text-red-700">
                                        − {fieldLabel(rule.field)}（{rule.field}） {OPERATOR_LABELS[rule.op]}{' '}
                                        {fmtValue(rule.value)}
                                      </div>
                                    ))}
                                    {diff.changed.map((item) => (
                                      <div key={`chg-${record.id}-${item.after.field}`} className="text-amber-700">
                                        ~ {fieldLabel(item.after.field)}（{item.after.field}）：{' '}
                                        {OPERATOR_LABELS[item.before.op]} {fmtValue(item.before.value)} →{' '}
                                        {OPERATOR_LABELS[item.after.op]} {fmtValue(item.after.value)}
                                      </div>
                                    ))}
                                    {diff.added.length + diff.removed.length + diff.changed.length === 0 && (
                                      <div className="text-muted-foreground">规则正文与当前一致，仅元数据/状态可能变化</div>
                                    )}
                                  </div>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </CardContent>
              </Card>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
