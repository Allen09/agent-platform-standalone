import { invokeModel } from '@/lib/mechanism';
import { queryDb } from '@/lib/db';
import { newId } from '../util';
import {
  INTERLOCK_ACTIONS,
  INTERLOCK_LABELS,
  INTERLOCK_SEVERITIES,
  type InterlockAction,
  type InterlockActionRecord,
  type InterlockActionStatus,
  type InterlockDefinition,
  type InterlockEvaluationResult,
  type InterlockLabel,
  type InterlockSeverity,
  type InterlockStatsSummary,
  type PolicySignalBinding,
  type ResolvedSignalSnapshot,
} from './types';
import {
  emptyInterlockStatsCounts,
  finalizeInterlockStats,
  mapBindingInputs,
  normalizeSignalKey,
  type InterlockStatsCounts,
} from './pure';

export interface SignalResolveContext {
  tenantId?: string | null;
  scenarioKey?: string | null;
  instanceId?: string | null;
  actor?: { id: string; role?: string | null } | null;
  lineId?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function severityOf(value: unknown): InterlockSeverity {
  return INTERLOCK_SEVERITIES.includes(value as InterlockSeverity)
    ? (value as InterlockSeverity)
    : 'critical';
}

function actionOf(value: unknown): InterlockAction {
  return INTERLOCK_ACTIONS.includes(value as InterlockAction)
    ? (value as InterlockAction)
    : 'reject';
}

export function rowToInterlockDefinition(row: Record<string, unknown>): InterlockDefinition {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id ?? 't-default'),
    interlock_key: String(row.interlock_key),
    name: String(row.name),
    description: (row.description as string | null) ?? null,
    scenario_key: (row.scenario_key as string | null) ?? null,
    policy_key: (row.policy_key as string | null) ?? null,
    policy_version: Number(row.policy_version ?? 0),
    line_id: (row.line_id as string | null) ?? null,
    severity: severityOf(row.severity),
    action: actionOf(row.action),
    requires_approval: row.requires_approval === undefined ? true : Boolean(row.requires_approval),
    approver_role: (row.approver_role as InterlockDefinition['approver_role']) ?? 'admin',
    condition: asRecord(row.condition) as unknown as InterlockDefinition['condition'],
    signal_keys: asStringArray(row.signal_keys),
    enabled: row.enabled === undefined ? true : Boolean(row.enabled),
    version: Number(row.version ?? 1),
    created_by: (row.created_by as string | null) ?? null,
  };
}

/**
 * 加载与本次策略求值匹配的联锁。
 *
 * 匹配口径：租户必中；联锁声明了 scenario/policy 时收敛到对应值；
 * policy_version=0 表示该 key 的所有版本生效。
 */
export async function loadApplicableInterlocks(input: {
  tenantId: string;
  scenarioKey?: string | null;
  policyKey: string;
  policyVersion: number;
}): Promise<InterlockDefinition[]> {
  const { rows } = await queryDb(
    `SELECT * FROM safety_interlocks
      WHERE tenant_id = $1 AND enabled = TRUE
        AND (scenario_key IS NULL OR scenario_key = $2)
        AND (policy_key IS NULL OR policy_key = $3)
        AND (policy_version = 0 OR policy_version = $4)
      ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, interlock_key`,
    [input.tenantId, input.scenarioKey ?? '', input.policyKey, input.policyVersion],
  );
  return rows.map((row) => rowToInterlockDefinition(row as Record<string, unknown>));
}

export async function loadPolicySignalBindings(input: {
  tenantId: string;
  scenarioKey?: string | null;
  policyKey: string;
  policyVersion: number;
}): Promise<PolicySignalBinding[]> {
  const { rows } = await queryDb(
    `SELECT * FROM policy_signal_bindings
      WHERE tenant_id = $1 AND enabled = TRUE
        AND policy_key = $2
        AND (policy_version = 0 OR policy_version = $3)
        AND (scenario_key IS NULL OR scenario_key = $4)
      ORDER BY id`,
    [input.tenantId, input.policyKey, input.policyVersion, input.scenarioKey ?? ''],
  );
  return rows.map((row) => {
    const record = row as Record<string, unknown>;
    return {
      id: String(record.id),
      tenant_id: String(record.tenant_id ?? 't-default'),
      policy_key: String(record.policy_key),
      policy_version: Number(record.policy_version ?? 0),
      scenario_key: (record.scenario_key as string | null) ?? null,
      model_id: String(record.model_id),
      version_policy:
        record.version_policy === 'pinned' ? ('pinned' as const) : ('latest_published' as const),
      pinned_version:
        record.pinned_version === null || record.pinned_version === undefined
          ? null
          : Number(record.pinned_version),
      input_mapping: asRecord(record.input_mapping),
      output_prefix: (record.output_prefix as string | null) ?? null,
      enabled: record.enabled === undefined ? true : Boolean(record.enabled),
    };
  });
}

interface SignalValueRow {
  signal_key: string;
  line_id: string | null;
  value_number: string | number | null;
  value_boolean: boolean | null;
  value_text: string | null;
  quality: string;
  observed_at: string | Date;
}

async function loadSignalValues(
  tenantId: string,
  lineId?: string | null,
): Promise<Record<string, Record<string, unknown>>> {
  const { rows } = await queryDb<SignalValueRow>(
    `SELECT signal_key, line_id, value_number, value_boolean, value_text, quality, observed_at
       FROM safety_signal_values
      WHERE tenant_id = $1 AND ($2::text IS NULL OR line_id IS NULL OR line_id = $2)
      ORDER BY observed_at DESC`,
    [tenantId, lineId ?? null],
  );
  const signal: Record<string, Record<string, unknown>> = {};
  for (const row of rows) {
    const key = normalizeSignalKey(row.signal_key);
    if (!key || signal[key]) continue; // 先到先得：SQL 已按 observed_at DESC
    const number = row.value_number === null ? null : Number(row.value_number);
    signal[key] = {
      value: number ?? row.value_boolean ?? row.value_text,
      number,
      boolean: row.value_boolean,
      text: row.value_text,
      quality: row.quality,
      observed_at: toIso(row.observed_at),
      line_id: row.line_id,
    };
  }
  return signal;
}

/**
 * 仲裁前信号解析：机理模型输出 + 平台内信号值。
 *
 * 任何单个绑定失败都不会中断仲裁：失败写入 `_status/_error`，
 * 策略若引用该字段会因缺失而 fail-closed。
 */
export async function resolvePolicySignals(
  policyKey: string,
  policyVersion: number,
  input: Record<string, unknown>,
  ctx?: SignalResolveContext,
): Promise<ResolvedSignalSnapshot> {
  const snapshot: ResolvedSignalSnapshot = { mechanism: {}, signal: {}, errors: [] };
  if (!ctx?.tenantId) return snapshot;

  const tenantId = ctx.tenantId;
  const [bindingsResult, signalResult] = await Promise.all([
    loadPolicySignalBindings({
      tenantId,
      scenarioKey: ctx.scenarioKey ?? null,
      policyKey,
      policyVersion,
    }).catch((err: unknown) => {
      snapshot.errors.push({
        source: 'policy_signal_bindings',
        message: err instanceof Error ? err.message : String(err),
      });
      return [] as PolicySignalBinding[];
    }),
    loadSignalValues(tenantId, ctx.lineId ?? null).catch((err: unknown) => {
      snapshot.errors.push({
        source: 'safety_signal_values',
        message: err instanceof Error ? err.message : String(err),
      });
      return {};
    }),
  ]);
  snapshot.signal = signalResult;

  await Promise.all(
    bindingsResult.map(async (binding) => {
      const key = normalizeSignalKey(binding.output_prefix || binding.model_id);
      try {
        const result = await invokeModel({
          modelId: binding.model_id,
          versionPolicy: binding.version_policy,
          version: binding.pinned_version ?? undefined,
          lineId: ctx.lineId ?? null,
          tenantId,
          userId: ctx.actor?.id ?? null,
          requestTags: { policy_key: policyKey, scenario_key: ctx.scenarioKey ?? null },
          inputs: mapBindingInputs(binding.input_mapping, input),
          source: 'policy',
          actor: ctx.actor ? { id: ctx.actor.id, role: ctx.actor.role ?? null } : null,
        });
        snapshot.mechanism[key] = {
          ...result.result.outputs,
          _status: 'success',
          _model_id: result.model.id,
          _model_code: result.model.code,
          _version: result.version.version,
          _version_id: result.version.id,
          _invocation_id: result.invocation_id,
          _unit_warnings: result.result.unit_warnings,
        };
      } catch (err) {
        snapshot.mechanism[key] = {
          _status: 'failed',
          _error: err instanceof Error ? err.message : String(err),
          _model_id: binding.model_id,
        };
        snapshot.errors.push({
          source: `mechanism:${binding.model_id}`,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  return snapshot;
}

export interface PersistInterlockInput {
  tenantId: string;
  scenarioKey?: string | null;
  instanceId?: string | null;
  policyKey: string;
  policyVersion: number;
  decision: string;
  inputDigest: string;
  results: InterlockEvaluationResult[];
  signals: ResolvedSignalSnapshot;
  requestedBy?: string | null;
}

/**
 * 落求值记录与待审批动作。
 *
 * 同一 (联锁, 实例) 只保留一条 pending_approval 动作，避免重复触发刷屏；
 * 求值记录每次保留，作为误报 / 漏报统计样本。
 */
export async function persistInterlockOutcome(
  input: PersistInterlockInput,
): Promise<InterlockActionRecord[]> {
  const actions: InterlockActionRecord[] = [];
  for (const result of input.results) {
    const definition = result.definition;
    const evaluationId = newId('sil_ev');
    try {
      await queryDb(
        `INSERT INTO safety_interlock_evaluations
           (id, tenant_id, interlock_id, interlock_key, scenario_key, instance_id, policy_key, policy_version,
            action, severity, triggered, decision, matched_paths, signals, input_digest, latency_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16)`,
        [
          evaluationId,
          input.tenantId,
          definition.id,
          definition.interlock_key,
          input.scenarioKey ?? null,
          input.instanceId ?? null,
          input.policyKey,
          input.policyVersion,
          definition.action,
          definition.severity,
          result.triggered,
          input.decision,
          JSON.stringify(result.matchedPaths),
          JSON.stringify({
            mechanism: input.signals.mechanism,
            signal: input.signals.signal,
          }),
          input.inputDigest,
          result.latencyMs,
        ],
      );
    } catch {
      // 记录失败不改变仲裁结论；联锁仍按已求值结果生效
      continue;
    }

    if (!result.triggered || !definition.requires_approval) continue;
    const actionId = newId('sil_act');
    try {
      const inserted = await queryDb(
        `INSERT INTO safety_interlock_actions
           (id, tenant_id, evaluation_id, interlock_id, interlock_key, scenario_key, instance_id,
            action, status, requested_by, approver_role)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,'pending_approval',$9,$10
          WHERE NOT EXISTS (
            SELECT 1 FROM safety_interlock_actions
             WHERE tenant_id = $2 AND interlock_id = $4 AND status = 'pending_approval'
               AND COALESCE(instance_id, '') = COALESCE($7, '')
          )
         RETURNING id, tenant_id, evaluation_id, interlock_id, interlock_key, scenario_key,
                   instance_id, action, status, approver_role`,
        [
          actionId,
          input.tenantId,
          evaluationId,
          definition.id,
          definition.interlock_key,
          input.scenarioKey ?? null,
          input.instanceId ?? null,
          definition.action,
          input.requestedBy ?? null,
          definition.approver_role,
        ],
      );
      if (inserted.rows[0]) {
        actions.push(mapActionRow(inserted.rows[0] as Record<string, unknown>));
      }
    } catch {
      // 动作落库失败时保持仲裁阻塞，但不阻断主流程
    }
  }
  return actions;
}

function mapActionRow(row: Record<string, unknown>): InterlockActionRecord {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id ?? 't-default'),
    evaluation_id: String(row.evaluation_id),
    interlock_id: String(row.interlock_id),
    interlock_key: String(row.interlock_key),
    scenario_key: (row.scenario_key as string | null) ?? null,
    instance_id: (row.instance_id as string | null) ?? null,
    action: actionOf(row.action),
    status: (row.status as InterlockActionStatus) ?? 'pending_approval',
    approver_role: (row.approver_role as InterlockActionRecord['approver_role']) ?? 'admin',
    requested_by: (row.requested_by as string | null) ?? null,
    execution_note: (row.execution_note as string | null) ?? null,
    created_at: toIso(row.created_at),
  };
}

export async function labelInterlockEvaluation(input: {
  id: string;
  tenantId: string;
  label: InterlockLabel;
  note?: string | null;
  actorId: string;
}): Promise<boolean> {
  const { rowCount } = await queryDb(
    `UPDATE safety_interlock_evaluations
        SET label = $1, label_note = $2, labeled_by = $3, labeled_at = NOW()
      WHERE id = $4 AND tenant_id = $5`,
    [input.label, input.note ?? null, input.actorId, input.id, input.tenantId],
  );
  return Number(rowCount ?? 0) > 0;
}

export async function loadInterlockStats(input: {
  tenantId: string;
  interlockKey?: string | null;
  windowHours?: number;
}): Promise<{ overall: InterlockStatsSummary; items: Array<InterlockStatsSummary & { interlock_key: string }> }> {
  const windowHours = Math.max(1, Math.min(24 * 365, Number(input.windowHours) || 168));
  const sql = `SELECT interlock_key,
                      COUNT(*)::int AS total,
                      COUNT(*) FILTER (WHERE triggered)::int AS triggered,
                      COUNT(*) FILTER (WHERE label = 'unlabeled')::int AS unlabeled,
                      COUNT(*) FILTER (WHERE label = 'true_positive')::int AS true_positive,
                      COUNT(*) FILTER (WHERE label = 'false_positive')::int AS false_positive,
                      COUNT(*) FILTER (WHERE label = 'false_negative')::int AS false_negative,
                      COUNT(*) FILTER (WHERE label = 'true_negative')::int AS true_negative
                 FROM safety_interlock_evaluations
                WHERE tenant_id = $1
                  AND created_at >= NOW() - make_interval(hours => $2)
                  AND ($3::text IS NULL OR interlock_key = $3)
                GROUP BY interlock_key
                ORDER BY interlock_key`;
  const { rows } = await queryDb(sql, [input.tenantId, windowHours, input.interlockKey ?? null]);
  const overallCounts = emptyInterlockStatsCounts();
  const items: Array<InterlockStatsSummary & { interlock_key: string }> = [];
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    const counts: InterlockStatsCounts = {
      total: Number(row.total ?? 0),
      triggered: Number(row.triggered ?? 0),
      unlabeled: Number(row.unlabeled ?? 0),
      true_positive: Number(row.true_positive ?? 0),
      false_positive: Number(row.false_positive ?? 0),
      false_negative: Number(row.false_negative ?? 0),
      true_negative: Number(row.true_negative ?? 0),
    };
    overallCounts.total += counts.total;
    overallCounts.triggered += counts.triggered;
    overallCounts.unlabeled += counts.unlabeled;
    overallCounts.true_positive += counts.true_positive;
    overallCounts.false_positive += counts.false_positive;
    overallCounts.false_negative += counts.false_negative;
    overallCounts.true_negative += counts.true_negative;
    items.push({ interlock_key: String(row.interlock_key), ...finalizeInterlockStats(counts) });
  }
  return { overall: finalizeInterlockStats(overallCounts), items };
}

export async function listInterlockActions(input: {
  tenantId: string;
  status?: string | null;
  limit?: number;
}): Promise<InterlockActionRecord[]> {
  const limit = Math.max(1, Math.min(200, Number(input.limit) || 50));
  const { rows } = await queryDb(
    `SELECT id, tenant_id, evaluation_id, interlock_id, interlock_key, scenario_key, instance_id,
            action, status, approver_role, requested_by, execution_note, created_at
       FROM safety_interlock_actions
      WHERE tenant_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC
      LIMIT $3`,
    [input.tenantId, input.status ?? null, limit],
  );
  return rows.map((row) => mapActionRow(row as Record<string, unknown>));
}

export async function decideInterlockAction(input: {
  id: string;
  tenantId: string;
  decision: 'approve' | 'reject';
  actorId: string;
  comment?: string | null;
}): Promise<InterlockActionRecord | null> {
  const status: InterlockActionStatus = input.decision === 'approve' ? 'executed' : 'rejected';
  const note =
    input.decision === 'approve'
      ? '审批通过：动作已登记执行（本期不直连 PLC/MES，仅记录执行意图）'
      : '审批拒绝：动作未执行';
  const { rows } = await queryDb(
    `UPDATE safety_interlock_actions
        SET status = $1, decided_by = $2, decided_at = NOW(), decision_comment = $3,
            execution_note = $4, executed_at = CASE WHEN $1 = 'executed' THEN NOW() ELSE NULL END,
            updated_at = NOW()
      WHERE id = $5 AND tenant_id = $6 AND status = 'pending_approval'
      RETURNING id, tenant_id, evaluation_id, interlock_id, interlock_key, scenario_key,
                instance_id, action, status, approver_role, requested_by, execution_note, created_at`,
    [status, input.actorId, input.comment ?? null, note, input.id, input.tenantId],
  );
  return rows[0] ? mapActionRow(rows[0] as Record<string, unknown>) : null;
}

export interface InterlockDefinitionInput {
  tenantId: string;
  interlockKey: string;
  name: string;
  description?: string | null;
  scenarioKey?: string | null;
  policyKey?: string | null;
  policyVersion?: number;
  lineId?: string | null;
  severity?: InterlockSeverity;
  action?: InterlockAction;
  requiresApproval?: boolean;
  approverRole?: InterlockDefinition['approver_role'];
  condition: Record<string, unknown>;
  signalKeys?: string[];
  enabled?: boolean;
  createdBy?: string | null;
}

export async function upsertInterlockDefinition(
  input: InterlockDefinitionInput,
): Promise<InterlockDefinition> {
  const existing = await queryDb<{ id: string; version: number }>(
    `SELECT id, version FROM safety_interlocks WHERE tenant_id = $1 AND interlock_key = $2 LIMIT 1`,
    [input.tenantId, input.interlockKey],
  );
  const id = existing.rows[0]?.id ?? newId('sil_def');
  const version = Number(existing.rows[0]?.version ?? 0) + 1;
  const { rows } = await queryDb(
    `INSERT INTO safety_interlocks
       (id, tenant_id, interlock_key, name, description, scenario_key, policy_key, policy_version,
        line_id, severity, action, requires_approval, approver_role, condition, signal_keys, enabled, version, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17,$18)
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       scenario_key = EXCLUDED.scenario_key,
       policy_key = EXCLUDED.policy_key,
       policy_version = EXCLUDED.policy_version,
       line_id = EXCLUDED.line_id,
       severity = EXCLUDED.severity,
       action = EXCLUDED.action,
       requires_approval = EXCLUDED.requires_approval,
       approver_role = EXCLUDED.approver_role,
       condition = EXCLUDED.condition,
       signal_keys = EXCLUDED.signal_keys,
       enabled = EXCLUDED.enabled,
       version = EXCLUDED.version,
       updated_at = NOW()
     RETURNING *`,
    [
      id,
      input.tenantId,
      input.interlockKey,
      input.name,
      input.description ?? null,
      input.scenarioKey ?? null,
      input.policyKey ?? null,
      input.policyVersion ?? 0,
      input.lineId ?? null,
      input.severity ?? 'critical',
      input.action ?? 'reject',
      input.requiresApproval ?? true,
      input.approverRole ?? 'admin',
      JSON.stringify(input.condition),
      JSON.stringify(input.signalKeys ?? []),
      input.enabled ?? true,
      version,
      input.createdBy ?? null,
    ],
  );
  return rowToInterlockDefinition(rows[0] as Record<string, unknown>);
}

export async function listInterlockDefinitions(
  tenantId: string,
  enabled?: boolean | null,
): Promise<InterlockDefinition[]> {
  const { rows } = await queryDb(
    `SELECT * FROM safety_interlocks
      WHERE tenant_id = $1 AND ($2::boolean IS NULL OR enabled = $2)
      ORDER BY created_at DESC`,
    [tenantId, enabled ?? null],
  );
  return rows.map((row) => rowToInterlockDefinition(row as Record<string, unknown>));
}

export async function upsertSignalValue(input: {
  tenantId: string;
  signalKey: string;
  lineId?: string | null;
  valueNumber?: number | null;
  valueBoolean?: boolean | null;
  valueText?: string | null;
  quality?: 'good' | 'uncertain' | 'bad';
  source?: string;
}): Promise<Record<string, unknown>> {
  const { rows } = await queryDb(
    `INSERT INTO safety_signal_values
       (id, tenant_id, signal_key, line_id, value_number, value_boolean, value_text, quality, source, observed_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),NOW())
     ON CONFLICT (tenant_id, signal_key, (COALESCE(line_id, '*'))) DO UPDATE SET
       value_number = EXCLUDED.value_number,
       value_boolean = EXCLUDED.value_boolean,
       value_text = EXCLUDED.value_text,
       quality = EXCLUDED.quality,
       source = EXCLUDED.source,
       observed_at = NOW(),
       updated_at = NOW()
     RETURNING *`,
    [
      newId('ssv'),
      input.tenantId,
      input.signalKey,
      input.lineId ?? null,
      input.valueNumber ?? null,
      input.valueBoolean ?? null,
      input.valueText ?? null,
      input.quality ?? 'good',
      input.source ?? 'manual',
    ],
  );
  return (rows[0] as Record<string, unknown>) ?? {};
}

export async function listSignalValues(
  tenantId: string,
  limit = 200,
): Promise<Array<Record<string, unknown>>> {
  const { rows } = await queryDb(
    `SELECT * FROM safety_signal_values WHERE tenant_id = $1 ORDER BY observed_at DESC LIMIT $2`,
    [tenantId, Math.max(1, Math.min(500, limit))],
  );
  return rows as Array<Record<string, unknown>>;
}

export async function upsertPolicySignalBinding(input: {
  tenantId: string;
  policyKey: string;
  policyVersion?: number;
  scenarioKey?: string | null;
  modelId: string;
  versionPolicy?: 'latest_published' | 'pinned';
  pinnedVersion?: number | null;
  inputMapping?: Record<string, unknown>;
  outputPrefix?: string | null;
  enabled?: boolean;
  createdBy?: string | null;
}): Promise<Record<string, unknown>> {
  const { rows } = await queryDb(
    `INSERT INTO policy_signal_bindings
       (id, tenant_id, policy_key, policy_version, scenario_key, model_id, version_policy,
        pinned_version, input_mapping, output_prefix, enabled, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12)
     ON CONFLICT (tenant_id, policy_key, policy_version, (COALESCE(scenario_key, '*')), model_id)
     DO UPDATE SET
       version_policy = EXCLUDED.version_policy,
       pinned_version = EXCLUDED.pinned_version,
       input_mapping = EXCLUDED.input_mapping,
       output_prefix = EXCLUDED.output_prefix,
       enabled = EXCLUDED.enabled,
       updated_at = NOW()
     RETURNING *`,
    [
      newId('psb'),
      input.tenantId,
      input.policyKey,
      input.policyVersion ?? 0,
      input.scenarioKey ?? null,
      input.modelId,
      input.versionPolicy ?? 'latest_published',
      input.pinnedVersion ?? null,
      JSON.stringify(input.inputMapping ?? {}),
      input.outputPrefix ?? null,
      input.enabled ?? true,
      input.createdBy ?? null,
    ],
  );
  return (rows[0] as Record<string, unknown>) ?? {};
}

export async function listPolicySignalBindings(
  tenantId: string,
  policyKey?: string | null,
): Promise<Array<Record<string, unknown>>> {
  const { rows } = await queryDb(
    `SELECT * FROM policy_signal_bindings
      WHERE tenant_id = $1 AND ($2::text IS NULL OR policy_key = $2)
      ORDER BY created_at DESC`,
    [tenantId, policyKey ?? null],
  );
  return rows as Array<Record<string, unknown>>;
}

export { INTERLOCK_LABELS };
