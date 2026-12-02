import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import type { KernelActor } from '../contracts';
import { KernelError } from '../errors';
import { newId } from '../util';
import { evaluateQualityGate, isRunFresh, type QualityGateEvaluation, type QualityGateRunInput } from './pure';
import {
  QUALITY_GATE_MODES,
  QUALITY_TARGET_TYPES,
  type QualityGateConfig,
  type QualityGateMode,
  type QualityTargetType,
} from './types';

type Row = Record<string, unknown>;

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

function mapGate(row: Row): QualityGateConfig {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    target_type: row.target_type as QualityTargetType,
    target_key: String(row.target_key),
    required_sets: Array.isArray(row.required_sets)
      ? (row.required_sets as QualityGateConfig['required_sets'])
      : [],
    min_pass_rate: Number(row.min_pass_rate),
    max_regressions: Number(row.max_regressions),
    max_error_rate: Number(row.max_error_rate),
    mode: String(row.mode) as QualityGateMode,
    ttl_minutes: Number(row.ttl_minutes),
    enabled: Boolean(row.enabled),
    updated_by: row.updated_by === null || row.updated_by === undefined ? null : String(row.updated_by),
    updated_at: iso(row.updated_at),
  };
}

function mapRun(row: Row): QualityGateRunInput {
  return {
    id: String(row.id),
    status: String(row.status),
    set_key: String(row.set_key ?? ''),
    set_version: Number(row.set_version),
    candidate_version:
      row.candidate_version === null || row.candidate_version === undefined
        ? null
        : String(row.candidate_version),
    total: Number(row.total),
    passed: Number(row.passed),
    failed: Number(row.failed),
    errored: Number(row.errored),
    skipped: Number(row.skipped),
    stale: Number(row.stale),
    blocker_failed: Number(row.blocker_failed),
    regressions: Number(row.regressions),
    score: row.score === null || row.score === undefined ? null : Number(row.score),
    finished_at: row.finished_at === null || row.finished_at === undefined ? null : iso(row.finished_at),
  };
}

export async function listQualityGates(tenantId: string): Promise<QualityGateConfig[]> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_quality_gates WHERE tenant_id = $1 ORDER BY target_type, target_key`,
    [tenantId],
  );
  return rows.map(mapGate);
}

export async function getQualityGate(
  tenantId: string,
  targetType: string,
  targetKey: string,
): Promise<QualityGateConfig | null> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_quality_gates
      WHERE tenant_id = $1 AND target_type = $2 AND target_key = $3
      LIMIT 1`,
    [tenantId, targetType, targetKey],
  );
  return rows[0] ? mapGate(rows[0]) : null;
}

export async function setQualityGate(input: {
  tenantId: string;
  targetType: unknown;
  targetKey: unknown;
  requiredSets?: unknown;
  minPassRate?: unknown;
  maxRegressions?: unknown;
  maxErrorRate?: unknown;
  mode?: unknown;
  ttlMinutes?: unknown;
  enabled?: unknown;
  actorId?: string | null;
}): Promise<QualityGateConfig> {
  if (!(QUALITY_TARGET_TYPES as readonly string[]).includes(String(input.targetType))) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', `target_type 不合法：${String(input.targetType)}`);
  }
  const targetKey = typeof input.targetKey === 'string' ? input.targetKey.trim() : '';
  if (!targetKey) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', 'target_key 必填');
  }
  const mode = String(input.mode ?? 'report');
  if (!(QUALITY_GATE_MODES as readonly string[]).includes(mode)) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', 'mode 只能是 report / block');
  }
  const requiredSets = Array.isArray(input.requiredSets)
    ? input.requiredSets
        .map((item) => (item ?? {}) as Record<string, unknown>)
        .filter((item) => typeof item.set_key === 'string' && item.set_key)
        .map((item) => ({
          set_key: String(item.set_key),
          min_version: item.min_version === undefined ? undefined : Number(item.min_version),
          required: item.required === undefined ? true : Boolean(item.required),
        }))
    : [];
  const minPassRate = input.minPassRate === undefined ? 0.95 : Number(input.minPassRate);
  const maxErrorRate = input.maxErrorRate === undefined ? 0.02 : Number(input.maxErrorRate);
  const maxRegressions = input.maxRegressions === undefined ? 0 : Number(input.maxRegressions);
  const ttlMinutes = input.ttlMinutes === undefined ? 1440 : Number(input.ttlMinutes);
  if (!Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', 'min_pass_rate 必须在 0-1 之间');
  }
  if (!Number.isFinite(maxErrorRate) || maxErrorRate < 0 || maxErrorRate > 1) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', 'max_error_rate 必须在 0-1 之间');
  }
  if (!Number.isInteger(maxRegressions) || maxRegressions < 0) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', 'max_regressions 必须是非负整数');
  }
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1) {
    throw new KernelError('QUALITY_EVAL_CASE_INVALID', 'ttl_minutes 必须是正整数');
  }

  const { rows } = await queryDb<Row>(
    `INSERT INTO kernel_quality_gates
       (id, tenant_id, target_type, target_key, required_sets, min_pass_rate,
        max_regressions, max_error_rate, mode, ttl_minutes, enabled, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,NOW())
     ON CONFLICT (tenant_id, target_type, target_key) DO UPDATE
       SET required_sets = EXCLUDED.required_sets,
           min_pass_rate = EXCLUDED.min_pass_rate,
           max_regressions = EXCLUDED.max_regressions,
           max_error_rate = EXCLUDED.max_error_rate,
           mode = EXCLUDED.mode,
           ttl_minutes = EXCLUDED.ttl_minutes,
           enabled = EXCLUDED.enabled,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()
     RETURNING *`,
    [
      newId('kqg'),
      input.tenantId,
      input.targetType,
      targetKey,
      JSON.stringify(requiredSets),
      minPassRate,
      maxRegressions,
      maxErrorRate,
      mode,
      ttlMinutes,
      input.enabled === undefined ? true : Boolean(input.enabled),
      input.actorId ?? null,
    ],
  );
  const gate = mapGate(rows[0]);
  try {
    await createAuditApi({ scenarioKey: 'kernel.quality', tenantId: input.tenantId }).append({
      category: 'state_changed',
      action: 'quality.gate.updated',
      actor: input.actorId ? { id: input.actorId, role: 'admin' } : null,
      resourceType: 'kernel_quality_gate',
      resourceId: `${gate.target_type}:${gate.target_key}`,
      payload: {
        mode: gate.mode,
        enabled: gate.enabled,
        required_sets: gate.required_sets,
        min_pass_rate: gate.min_pass_rate,
        max_regressions: gate.max_regressions,
        max_error_rate: gate.max_error_rate,
      },
    });
  } catch (err) {
    console.warn('[kernel/quality] gate audit failed:', err instanceof Error ? err.message : err);
  }
  return gate;
}

async function latestRun(
  tenantId: string,
  targetType: string,
  targetKey: string,
  candidateVersion: string | null,
): Promise<QualityGateRunInput | null> {
  const { rows } = await queryDb<Row>(
    `SELECT * FROM kernel_eval_runs
      WHERE tenant_id = $1 AND target_type = $2 AND target_key = $3
        AND status = 'succeeded'
        AND ($4::text IS NULL OR candidate_version = $4)
      ORDER BY finished_at DESC NULLS LAST, created_at DESC
      LIMIT 1`,
    [tenantId, targetType, targetKey, candidateVersion],
  );
  return rows[0] ? mapRun(rows[0]) : null;
}

export interface QualityGateDecision extends QualityGateEvaluation {
  gate: QualityGateConfig | null;
  runId: string | null;
  overridden: boolean;
}

/**
 * 读取闸门配置 + 最近一次有效回归，给出结论。
 * 只读；不产生 side effect（审计由 requireQualityGate 负责）。
 */
export async function inspectQualityGate(input: {
  tenantId: string;
  targetType: string;
  targetKey: string;
  candidateVersion?: string | null;
  fallback?: { targetType: string; targetKey: string } | null;
}): Promise<QualityGateDecision> {
  let gate = await getQualityGate(input.tenantId, input.targetType, input.targetKey);
  if (!gate && input.fallback) {
    gate = await getQualityGate(input.tenantId, input.fallback.targetType, input.fallback.targetKey);
  }
  if (!gate || !gate.enabled) {
    return { gate: gate ?? null, runId: null, overridden: false, decision: 'pass', blocking: false, reasons: [] };
  }
  let run = await latestRun(input.tenantId, input.targetType, input.targetKey, input.candidateVersion ?? null);
  if (!run && input.fallback) {
    run = await latestRun(input.tenantId, input.fallback.targetType, input.fallback.targetKey, input.candidateVersion ?? null);
  }
  if (run && !isRunFresh(run.finished_at, gate.ttl_minutes)) {
    run = null;
  }
  const evaluation = evaluateQualityGate({
    gate,
    run,
    candidateVersion: input.candidateVersion ?? null,
  });
  return { ...evaluation, gate, runId: run?.id ?? null, overridden: false };
}

async function auditGate(
  tenantId: string,
  action: string,
  category: 'decision' | 'denied' | 'manual_intervention',
  result: 'success' | 'denied',
  actor: { id: string; role: string } | null,
  payload: Record<string, unknown>,
  failClosed: boolean,
): Promise<void> {
  try {
    await createAuditApi({ scenarioKey: 'kernel.quality', tenantId }).append({
      category,
      action,
      actor,
      resourceType: 'kernel_quality_gate',
      resourceId: String(payload.target ?? ''),
      result,
      payload,
    });
  } catch (err) {
    if (failClosed) {
      throw new KernelError('QUALITY_AUDIT_UNAVAILABLE', '质量闸门审计写入失败，拒绝放行', {
        cause: err,
      });
    }
    console.warn('[kernel/quality] gate audit failed:', err instanceof Error ? err.message : err);
  }
}

/**
 * 发布前置闸门：block 结论直接抛 QUALITY_GATE_FAILED。
 * 管理员豁免必须提供非空原因，并写 quality.gate.overridden（失败即拒绝）。
 */
export async function requireQualityGate(input: {
  tenantId: string;
  targetType: string;
  targetKey: string;
  candidateVersion?: string | null;
  actor: KernelActor | { id: string; role: string };
  scenarioKey?: string | null;
  overrideReason?: string | null;
  fallback?: { targetType: string; targetKey: string } | null;
}): Promise<QualityGateDecision> {
  const decision = await inspectQualityGate(input);
  const actor = { id: input.actor.id, role: String(input.actor.role) };
  const payload = {
    target: `${input.targetType}:${input.targetKey}`,
    candidate_version: input.candidateVersion ?? null,
    run_id: decision.runId,
    mode: decision.gate?.mode ?? null,
    reasons: decision.reasons,
  };

  if (!decision.blocking) {
    if (decision.decision === 'report') {
      await auditGate(input.tenantId, 'quality.gate.reported', 'decision', 'success', actor, payload, false);
    }
    return decision;
  }

  if (input.overrideReason !== undefined && input.overrideReason !== null) {
    const reason = String(input.overrideReason).trim();
    if (!reason) {
      throw new KernelError('QUALITY_GATE_FAILED', '质量闸门豁免必须填写原因');
    }
    await auditGate(
      input.tenantId,
      'quality.gate.overridden',
      'manual_intervention',
      'success',
      actor,
      { ...payload, reason },
      true,
    );
    return { ...decision, decision: 'pass', blocking: false, overridden: true };
  }

  await auditGate(input.tenantId, 'quality.gate.blocked', 'denied', 'denied', actor, payload, true);
  throw new KernelError('QUALITY_GATE_FAILED', '质量回归未通过，发布被阻断', {
    details: {
      target: `${input.targetType}:${input.targetKey}`,
      candidate_version: input.candidateVersion ?? null,
      run_id: decision.runId,
      reasons: decision.reasons,
    },
  });
}
