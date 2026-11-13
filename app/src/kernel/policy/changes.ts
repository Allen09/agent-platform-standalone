import { getDbPool, queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { notifyEvent } from '../notify';
import { newId, sha256 } from '../util';
import type { PolicyRule } from '../contracts';
import { validatePolicyCondition, type PolicyCondition } from './conditions';
import {
  getPolicyDefinition,
  getPolicyRevisionSnapshot,
  ensurePolicyRevision,
  validatePolicyRules,
  type PolicyDefinition,
  type PolicyRuleInput,
  type PolicyScopeType,
  type PolicySnapshot,
} from './registry';

/**
 * 策略变更单 + 灰度放量。
 *
 * 目标：策略变更不再「提交即生效」，而是复用既有审批闸门语义：
 *   提交（pending）→ 审批（approved/rejected，CAS 防并发覆盖）→ 生效（immediate / 灰度）。
 *
 * 灰度：
 *   - mode=tenant  ：仅 target_tenant_id 命中新修订；
 *   - mode=percent ：按 (tenantId + policyKey) 稳定分桶，percent 以内的租户命中新修订；
 *   - 未覆盖流量继续读 policy_defs（旧修订内容），行为可预期；
 *   - pause 视作全部回落旧修订（避免「半暂停」口径不可解释）；可 complete 全量或 rollback 到指定修订。
 *
 * 跨租户：scope_type=tenant 的变更单只能由该租户管理员操作，越界 403 并写审计。
 */

export const POLICY_CHANGE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type PolicyChangeStatus = (typeof POLICY_CHANGE_STATUSES)[number];
export type PolicyRolloutMode = 'immediate' | 'percent' | 'tenant';
export type PolicyRolloutStatus = 'running' | 'paused' | 'completed' | 'rolled_back';

export interface PolicyChangeRow {
  id: string;
  tenant_id: string;
  policy_id: string | null;
  policy_key: string;
  version: number;
  scope_type: PolicyScopeType;
  scope_key: string;
  change_type: 'upsert' | 'rollback';
  base_revision: number;
  proposed_revision: number;
  proposed: PolicySnapshot;
  proposed_checksum: string;
  target_revision: number | null;
  status: PolicyChangeStatus;
  approval_version: number;
  requested_by: string;
  requested_at: Date | string;
  assignee_user_id: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  decision_comment: string | null;
  applied_at: Date | string | null;
  applied_revision: number | null;
  rollout_mode: PolicyRolloutMode;
  rollout_percent: number;
  rollout_tenant_id: string | null;
  reason: string | null;
}

export interface PolicyRolloutRow {
  id: string;
  tenant_id: string;
  change_id: string;
  policy_id: string;
  policy_key: string;
  version: number;
  scope_type: PolicyScopeType;
  scope_key: string;
  from_revision: number;
  to_revision: number;
  mode: 'tenant' | 'percent';
  percent: number;
  target_tenant_id: string | null;
  status: PolicyRolloutStatus;
  paused_at: Date | string | null;
  pause_reason: string | null;
  rolled_back_at: Date | string | null;
  completed_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const CHANGE_COLUMNS = `id, tenant_id, policy_id, policy_key, version, scope_type, scope_key, change_type,
  base_revision, proposed_revision, proposed, proposed_checksum, target_revision, status, approval_version,
  requested_by, requested_at, assignee_user_id, decided_by, decided_at, decision_comment, applied_at,
  applied_revision, rollout_mode, rollout_percent, rollout_tenant_id, reason`;

const ROLLOUT_COLUMNS = `id, tenant_id, change_id, policy_id, policy_key, version, scope_type, scope_key,
  from_revision, to_revision, mode, percent, target_tenant_id, status, paused_at, pause_reason,
  rolled_back_at, completed_at, created_by, created_at, updated_at`;

function iso(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function mapPolicyChange(row: PolicyChangeRow): Record<string, unknown> {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    policy_id: row.policy_id,
    policy_key: row.policy_key,
    version: Number(row.version),
    scope_type: row.scope_type,
    scope_key: row.scope_key,
    change_type: row.change_type,
    base_revision: Number(row.base_revision),
    proposed_revision: Number(row.proposed_revision),
    proposed_checksum: row.proposed_checksum,
    target_revision: row.target_revision === null ? null : Number(row.target_revision),
    status: row.status,
    approval_version: Number(row.approval_version),
    requested_by: row.requested_by,
    requested_at: iso(row.requested_at),
    assignee_user_id: row.assignee_user_id,
    decided_by: row.decided_by,
    decided_at: iso(row.decided_at),
    decision_comment: row.decision_comment,
    applied_at: iso(row.applied_at),
    applied_revision: row.applied_revision === null ? null : Number(row.applied_revision),
    rollout_mode: row.rollout_mode,
    rollout_percent: Number(row.rollout_percent),
    rollout_tenant_id: row.rollout_tenant_id,
    reason: row.reason,
    proposed: row.proposed,
  };
}

export function mapPolicyRollout(row: PolicyRolloutRow): Record<string, unknown> {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    change_id: row.change_id,
    policy_id: row.policy_id,
    policy_key: row.policy_key,
    version: Number(row.version),
    scope_type: row.scope_type,
    scope_key: row.scope_key,
    from_revision: Number(row.from_revision),
    to_revision: Number(row.to_revision),
    mode: row.mode,
    percent: Number(row.percent),
    target_tenant_id: row.target_tenant_id,
    status: row.status,
    paused_at: iso(row.paused_at),
    pause_reason: row.pause_reason,
    rolled_back_at: iso(row.rolled_back_at),
    completed_at: iso(row.completed_at),
    created_by: row.created_by,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

/** 稳定分桶：同一租户对同一策略永远落在同一桶，灰度放量才有可预期性 */
export function policyBucket(tenantId: string, policyKey: string): number {
  return parseInt(sha256(`${tenantId}:${policyKey}`).slice(0, 8), 16) % 100;
}

/**
 * 解析「本租户当前应该读哪个修订」。
 * 没有活动灰度、或本租户未被覆盖 → null（读 policy_defs 当前内容，即旧修订）。
 * paused 视作未覆盖。
 */
export async function resolveRolloutRevision(
  policyId: string,
  tenantId: string | null,
  policyKey: string,
): Promise<{ revision: number; rolloutId: string; fromRevision: number } | null> {
  const { rows } = await queryDb<PolicyRolloutRow>(
    `SELECT ${ROLLOUT_COLUMNS} FROM kernel_policy_rollouts
      WHERE policy_id = $1 AND status = 'running'
      ORDER BY created_at DESC LIMIT 1`,
    [policyId],
  );
  const rollout = rows[0];
  if (!rollout) return null;
  const covered =
    rollout.mode === 'tenant'
      ? Boolean(tenantId) && rollout.target_tenant_id === tenantId
      : policyBucket(tenantId ?? '*', policyKey) < Number(rollout.percent);
  if (!covered) return null;
  return {
    revision: Number(rollout.to_revision),
    rolloutId: rollout.id,
    fromRevision: Number(rollout.from_revision),
  };
}

function mergeSnapshot(def: PolicyDefinition, input: Partial<PolicySnapshot>): PolicySnapshot {
  return {
    status: input.status ?? def.status,
    default_decision: input.default_decision ?? def.defaultDecision,
    applies_when: input.applies_when === undefined ? def.appliesWhen : input.applies_when,
    condition: input.condition === undefined ? (def.condition ?? undefined) : (input.condition ?? undefined),
    safety_level: input.safety_level ?? def.safetyLevel,
    approver_role: input.approver_role === undefined ? def.approverRole : input.approver_role,
    description: input.description === undefined ? def.description : input.description,
    rules: input.rules ?? def.rules,
  };
}

async function pickAssignee(tenantId: string, requesterId: string): Promise<string | null> {
  const { rows } = await queryDb<{ id: string }>(
    `SELECT id FROM users
      WHERE role = 'admin' AND tenant_id = $1 AND id <> $2 AND status = 'active'
      ORDER BY created_at ASC LIMIT 1`,
    [tenantId, requesterId],
  );
  // 单人管理员租户：指回提交人（审计里标注 self_approval_allowed），避免 assignee 为空
  return rows[0]?.id ?? requesterId;
}

export interface SubmitPolicyChangeInput {
  key: string;
  version: number;
  scopeType: PolicyScopeType;
  scopeKey: string;
  tenantId: string;
  actorId: string;
  changeType?: 'upsert' | 'rollback';
  snapshot?: {
    status?: PolicySnapshot['status'];
    default_decision?: PolicySnapshot['default_decision'];
    defaultDecision?: PolicySnapshot['default_decision'];
    applies_when?: PolicySnapshot['applies_when'];
    appliesWhen?: PolicySnapshot['applies_when'];
    condition?: PolicyCondition | null;
    safety_level?: PolicySnapshot['safety_level'];
    safetyLevel?: PolicySnapshot['safety_level'];
    approver_role?: PolicySnapshot['approver_role'];
    approverRole?: PolicySnapshot['approver_role'];
    description?: string | null;
    rules?: PolicyRuleInput[];
  };
  targetRevision?: number;
  rollout?: { mode?: PolicyRolloutMode; percent?: number; tenantId?: string };
  reason?: string;
}

/** 提交变更单（不改变当前生效内容） */
export async function submitPolicyChange(input: SubmitPolicyChangeInput): Promise<Record<string, unknown>> {
  if (input.scopeType === 'tenant' && input.scopeKey !== input.tenantId) {
    throw new KernelError('AUTHZ_DENIED', '不能提交其它租户作用域的策略变更', {
      details: { scope_key: input.scopeKey, actor_tenant: input.tenantId },
    });
  }
  const def = await getPolicyDefinition({
    key: input.key,
    version: input.version,
    scopeType: input.scopeType,
    scopeKey: input.scopeKey,
  });
  if (!def) {
    throw new KernelError('POLICY_NOT_FOUND', `策略不存在：${input.key}@${input.version}`, {
      details: { scope_type: input.scopeType, scope_key: input.scopeKey },
    });
  }

  const changeType = input.changeType ?? 'upsert';
  let proposed: PolicySnapshot;
  if (changeType === 'rollback') {
    const target = Number(input.targetRevision ?? 0);
    if (!Number.isInteger(target) || target < 1) {
      throw new KernelError('POLICY_DEFINITION_INVALID', '回滚变更必须声明 targetRevision（正整数）');
    }
    const snapshot = await getPolicyRevisionSnapshot(def.id, target);
    if (!snapshot) {
      throw new KernelError('POLICY_NOT_FOUND', `目标修订不存在：revision ${target}`, {
        details: { policy_id: def.id },
      });
    }
    proposed = snapshot;
  } else {
    const payload = input.snapshot ?? {};
    proposed = mergeSnapshot(def, {
      status: payload.status,
      default_decision: payload.default_decision ?? payload.defaultDecision,
      applies_when: payload.applies_when ?? payload.appliesWhen,
      condition: payload.condition,
      safety_level: payload.safety_level ?? payload.safetyLevel,
      approver_role: payload.approver_role ?? payload.approverRole,
      description: payload.description,
      rules: payload.rules ? validatePolicyRules(payload.rules) : undefined,
    });
    if (proposed.condition) {
      const issues = validatePolicyCondition(proposed.condition);
      if (issues.length > 0) {
        throw new KernelError(
          'POLICY_CONDITION_INVALID',
          `策略条件不合法：${issues[0].path} ${issues[0].message}`,
          { details: { issues } },
        );
      }
    }
  }

  // 旧修订必须先固化，否则灰度/回滚时无法按 revision 取回旧内容
  await ensurePolicyRevision(def, def.revision);

  const rolloutMode = input.rollout?.mode ?? 'immediate';
  if (rolloutMode !== 'immediate' && rolloutMode !== 'percent' && rolloutMode !== 'tenant') {
    throw new KernelError('POLICY_DEFINITION_INVALID', `灰度模式非法：${rolloutMode}`);
  }
  const percent = Math.max(0, Math.min(100, Math.trunc(Number(input.rollout?.percent ?? 0))));
  if (rolloutMode === 'percent' && percent <= 0) {
    throw new KernelError('POLICY_DEFINITION_INVALID', '按比例灰度时 percent 必须大于 0');
  }
  if (rolloutMode === 'tenant') {
    if (!input.rollout?.tenantId) {
      throw new KernelError('POLICY_DEFINITION_INVALID', '按租户灰度时必须声明 rollout.tenantId');
    }
    if (input.scopeType === 'tenant' && input.rollout.tenantId !== input.tenantId) {
      throw new KernelError('AUTHZ_DENIED', '灰度租户必须是本租户');
    }
  }

  const checksum = sha256(JSON.stringify(proposed));
  const id = newId('pchg');
  const assignee = await pickAssignee(input.tenantId, input.actorId);
  const { rows } = await queryDb<PolicyChangeRow>(
    `INSERT INTO kernel_policy_change_requests
       (id, tenant_id, policy_id, policy_key, version, scope_type, scope_key, change_type,
        base_revision, proposed_revision, proposed, proposed_checksum, target_revision, status,
        approval_version, requested_by, assignee_user_id, rollout_mode, rollout_percent,
        rollout_tenant_id, reason, requested_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,'pending',1,$14,$15,$16,$17,$18,$19,NOW())
     RETURNING ${CHANGE_COLUMNS}`,
    [
      id,
      input.tenantId,
      def.id,
      input.key,
      input.version,
      input.scopeType,
      input.scopeKey,
      changeType,
      def.revision,
      def.revision + 1,
      JSON.stringify(proposed),
      checksum,
      input.targetRevision ?? null,
      input.actorId,
      assignee,
      rolloutMode,
      percent,
      input.rollout?.tenantId ?? null,
      input.reason ?? null,
    ],
  );
  const change = rows[0];

  await createAuditApi({ scenarioKey: 'policy.registry', tenantId: input.tenantId })
    .append({
      category: 'decision',
      action: 'policy.change_requested',
      actor: { id: input.actorId, role: 'admin' },
      resourceType: 'kernel_policy_change',
      resourceId: id,
      payload: {
        policy_key: input.key,
        version: input.version,
        scope_type: input.scopeType,
        scope_key: input.scopeKey,
        base_revision: def.revision,
        proposed_revision: def.revision + 1,
        proposed_checksum: checksum,
        change_type: changeType,
        rollout_mode: rolloutMode,
        rollout_percent: percent,
        rollout_tenant_id: input.rollout?.tenantId ?? null,
        assignee_user_id: assignee,
        self_approval_allowed: assignee === input.actorId,
      },
    })
    .catch(() => undefined);

  await notifyEvent({
    tenantId: input.tenantId,
    eventKey: 'policy.change_requested',
    title: `策略变更待审批：${input.key}@${input.version}`,
    body: `revision ${def.revision} → ${def.revision + 1}（${rolloutMode}），请审批`,
    resourceType: 'kernel_policy_change',
    resourceId: id,
    userId: assignee,
    payload: { policy_key: input.key, version: input.version, change_id: id },
  }).catch(() => undefined);

  return mapPolicyChange(change);
}

export async function listPolicyChangeRequests(filter: {
  tenantId: string;
  key?: string | null;
  status?: string | null;
  limit?: number;
}): Promise<Record<string, unknown>[]> {
  const { rows } = await queryDb<PolicyChangeRow>(
    `SELECT ${CHANGE_COLUMNS} FROM kernel_policy_change_requests
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR policy_key = $2)
        AND ($3::text IS NULL OR status = $3)
      ORDER BY requested_at DESC LIMIT $4`,
    [filter.tenantId, filter.key ?? null, filter.status ?? null, Math.min(Math.max(filter.limit ?? 50, 1), 200)],
  );
  return rows.map(mapPolicyChange);
}

export async function listPolicyRollouts(filter: {
  tenantId: string;
  key?: string | null;
  limit?: number;
}): Promise<Record<string, unknown>[]> {
  const { rows } = await queryDb<PolicyRolloutRow>(
    `SELECT ${ROLLOUT_COLUMNS} FROM kernel_policy_rollouts
      WHERE tenant_id = $1 AND ($2::text IS NULL OR policy_key = $2)
      ORDER BY created_at DESC LIMIT $3`,
    [filter.tenantId, filter.key ?? null, Math.min(Math.max(filter.limit ?? 50, 1), 200)],
  );
  return rows.map(mapPolicyRollout);
}

interface DefRow {
  id: string;
  key: string;
  version: number;
  scope_type: PolicyScopeType;
  scope_key: string;
  status: string;
  default_decision: string;
  applies_when: PolicyRule | null;
  condition: PolicyCondition | null;
  safety_level: string;
  approver_role: string | null;
  description: string | null;
  revision: number;
  active_revision: number | null;
  checksum: string | null;
}

/** 把某个修订内容落成「当前生效内容」（事务内执行，调用方负责 BEGIN/COMMIT） */
async function writeDefinitionSnapshot(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  def: DefRow,
  snapshot: PolicySnapshot,
  revision: number,
  actorId: string | null,
): Promise<void> {
  const checksum = sha256(JSON.stringify(snapshot));
  await client.query(
    `UPDATE policy_defs
        SET status = $2, default_decision = $3, applies_when = $4::jsonb, condition = $5::jsonb,
            safety_level = $6, approver_role = $7, description = $8,
            revision = $9, active_revision = $9, checksum = $10, updated_at = NOW()
      WHERE id = $1`,
    [
      def.id,
      snapshot.status,
      snapshot.default_decision,
      snapshot.applies_when ? JSON.stringify(snapshot.applies_when) : null,
      snapshot.condition ? JSON.stringify(snapshot.condition) : null,
      snapshot.safety_level,
      snapshot.approver_role,
      snapshot.description,
      revision,
      checksum,
    ],
  );
  await client.query('DELETE FROM policy_rules WHERE policy_id = $1', [def.id]);
  let ordinal = 1;
  for (const rule of snapshot.rules ?? []) {
    await client.query(
      `INSERT INTO policy_rules (id, policy_id, ordinal, field, op, value, severity, approver_role, message)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
      [
        newId('prl'),
        def.id,
        ordinal,
        rule.field,
        rule.op,
        JSON.stringify(rule.value ?? null),
        rule.severity ?? 'hard',
        rule.approver_role ?? null,
        rule.message ?? null,
      ],
    );
    ordinal += 1;
  }
  await client.query(
    `INSERT INTO policy_revisions
       (policy_id, policy_key, version, scope_type, scope_key, revision, status, snapshot, checksum, applied_at)
     VALUES ($1,$2,$3,$4,$5,$6,'active',$7::jsonb,$8,NOW())
     ON CONFLICT (policy_id, revision) DO UPDATE
       SET snapshot = EXCLUDED.snapshot, checksum = EXCLUDED.checksum, status = 'active', applied_at = NOW()`,
    [
      def.id,
      def.key,
      def.version,
      def.scope_type,
      def.scope_key,
      revision,
      JSON.stringify(snapshot),
      checksum,
    ],
  );
  await client.query(
    `UPDATE policy_revisions
        SET status = 'superseded', superseded_at = NOW()
      WHERE policy_id = $1 AND revision <> $2 AND status IN ('active','gated')`,
    [def.id, revision],
  );
  void actorId;
}

export interface DecidePolicyChangeInput {
  id: string;
  action: 'approve' | 'reject';
  comment?: string | null;
  actorId: string;
  actorTenantId: string;
  actorRole: string;
  actorIsPlatform?: boolean;
  approvalVersion?: number;
}

/** 审批变更单（CAS：status=pending 且 approval_version 未变；并发审批只有一个成功） */
export async function decidePolicyChange(input: DecidePolicyChangeInput): Promise<Record<string, unknown>> {
  const pool = getDbPool();
  const client = await pool.connect();
  let outcome: Record<string, unknown>;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT ${CHANGE_COLUMNS} FROM kernel_policy_change_requests WHERE id = $1 FOR UPDATE`,
      [input.id],
    );
    const change = (rows as PolicyChangeRow[])[0];
    if (!change) throw new KernelError('POLICY_NOT_FOUND', `变更单不存在：${input.id}`);
    if (change.scope_type === 'tenant' && change.scope_key !== input.actorTenantId && !input.actorIsPlatform) {
      throw new KernelError('AUTHZ_DENIED', '不能审批其它租户作用域的变更', {
        details: { scope_key: change.scope_key, actor_tenant: input.actorTenantId },
      });
    }
    if (
      change.assignee_user_id &&
      change.assignee_user_id !== input.actorId &&
      !input.actorIsPlatform
    ) {
      throw new KernelError('AUTHZ_DENIED', '非指定审批人（assignee）不能处理该变更单', {
        details: { assignee_user_id: change.assignee_user_id, actor_id: input.actorId },
      });
    }
    if (change.status !== 'pending') {
      throw new KernelError('POLICY_CHANGE_CONFLICT', `变更单已处理：${change.status}`, {
        details: { status: change.status },
      });
    }
    if (
      input.approvalVersion !== undefined &&
      Number(input.approvalVersion) !== Number(change.approval_version)
    ) {
      throw new KernelError('POLICY_CHANGE_CONFLICT', '审批版本已变化，请刷新后重试', {
        details: { expected: change.approval_version, received: input.approvalVersion },
      });
    }

    const defRows = await client.query(
      `SELECT id, key, version, scope_type, scope_key, status, default_decision, applies_when,
              condition, safety_level, approver_role, description, revision, active_revision, checksum
         FROM policy_defs WHERE id = $1 FOR UPDATE`,
      [change.policy_id],
    );
    const def = (defRows.rows as DefRow[])[0];
    if (!def) throw new KernelError('POLICY_NOT_FOUND', `策略已不存在：${change.policy_key}`);

    if (input.action === 'reject') {
      await client.query(
        `UPDATE kernel_policy_change_requests
            SET status = 'rejected', decided_by = $2, decided_at = NOW(),
                decision_comment = $3, approval_version = approval_version + 1
          WHERE id = $1 AND status = 'pending'`,
        [input.id, input.actorId, input.comment ?? null],
      );
      await client.query('COMMIT');
      outcome = { ...mapPolicyChange(change), status: 'rejected', decided_by: input.actorId };
    } else {
      const snapshot = change.proposed;
      const revision = Number(change.proposed_revision);
      const mode = change.rollout_mode;
      if (mode === 'immediate') {
        await writeDefinitionSnapshot(client, def, snapshot, revision, input.actorId);
        await client.query(
          `UPDATE kernel_policy_change_requests
              SET status = 'approved', decided_by = $2, decided_at = NOW(), decision_comment = $3,
                  applied_at = NOW(), applied_revision = $4, approval_version = approval_version + 1
            WHERE id = $1 AND status = 'pending'`,
          [input.id, input.actorId, input.comment ?? null, revision],
        );
        outcome = {
          ...mapPolicyChange(change),
          status: 'approved',
          applied_revision: revision,
          rollout: null,
        };
      } else {
        // 先落「待放量」修订内容，policy_defs 仍是旧内容（未覆盖流量走旧 revision）
        await client.query(
          `INSERT INTO policy_revisions
             (policy_id, policy_key, version, scope_type, scope_key, revision, status, snapshot, checksum, change_id)
           VALUES ($1,$2,$3,$4,$5,$6,'gated',$7::jsonb,$8,$9)
           ON CONFLICT (policy_id, revision) DO UPDATE
             SET snapshot = EXCLUDED.snapshot, checksum = EXCLUDED.checksum, status = 'gated', change_id = EXCLUDED.change_id`,
          [
            change.policy_id,
            change.policy_key,
            change.version,
            change.scope_type,
            change.scope_key,
            revision,
            JSON.stringify(snapshot),
            change.proposed_checksum,
            change.id,
          ],
        );
        const rolloutId = newId('pgr');
        await client.query(
          `INSERT INTO kernel_policy_rollouts
             (id, tenant_id, change_id, policy_id, policy_key, version, scope_type, scope_key,
              from_revision, to_revision, mode, percent, target_tenant_id, status, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'running',$14)`,
          [
            rolloutId,
            change.tenant_id,
            change.id,
            change.policy_id,
            change.policy_key,
            change.version,
            change.scope_type,
            change.scope_key,
            Number(change.base_revision),
            revision,
            mode === 'tenant' ? 'tenant' : 'percent',
            Number(change.rollout_percent),
            change.rollout_tenant_id,
            input.actorId,
          ],
        );
        await client.query(
          `UPDATE kernel_policy_change_requests
              SET status = 'approved', decided_by = $2, decided_at = NOW(), decision_comment = $3,
                  applied_revision = $4, approval_version = approval_version + 1
            WHERE id = $1 AND status = 'pending'`,
          [input.id, input.actorId, input.comment ?? null, revision],
        );
        outcome = {
          ...mapPolicyChange(change),
          status: 'approved',
          applied_revision: null,
          rollout: { id: rolloutId, mode, to_revision: revision },
        };
      }
      await client.query('COMMIT');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  const status = String(outcome.status);
  await createAuditApi({ scenarioKey: 'policy.registry', tenantId: input.actorTenantId })
    .append({
      category: status === 'rejected' ? 'denied' : 'decision',
      action: status === 'rejected' ? 'policy.change_rejected' : 'policy.change_approved',
      actor: { id: input.actorId, role: input.actorRole },
      resourceType: 'kernel_policy_change',
      resourceId: input.id,
      result: status === 'rejected' ? 'denied' : 'success',
      payload: {
        status,
        applied_revision: outcome.applied_revision ?? null,
        rollout: outcome.rollout ?? null,
        comment: input.comment ?? null,
      },
    })
    .catch(() => undefined);

  await notifyEvent({
    tenantId: input.actorTenantId,
    eventKey: status === 'rejected' ? 'policy.change_rejected' : 'policy.change_approved',
    title: `策略变更${status === 'rejected' ? '被驳回' : '已批准'}：${String(outcome.policy_key)}@${String(outcome.version)}`,
    body: `revision ${String(outcome.proposed_revision)}${outcome.applied_revision ? ' 已生效' : ' 进入灰度'}`,
    resourceType: 'kernel_policy_change',
    resourceId: input.id,
    userId: typeof outcome.requested_by === 'string' ? outcome.requested_by : null,
  }).catch(() => undefined);

  return outcome;
}

export interface RolloutActionInput {
  id: string;
  action: 'pause' | 'resume' | 'advance' | 'complete' | 'rollback';
  percent?: number;
  revision?: number;
  comment?: string | null;
  actorId: string;
  actorTenantId: string;
  actorRole: string;
  actorIsPlatform?: boolean;
}

/** 灰度操作：暂停 / 继续 / 放量 / 全量生效 / 回滚到指定修订 */
export async function actOnRollout(input: RolloutActionInput): Promise<Record<string, unknown>> {
  const pool = getDbPool();
  const client = await pool.connect();
  let outcome: Record<string, unknown> = {};
  let action = input.action;
  try {
    await client.query('BEGIN');
    const rolloutRows = await client.query(
      `SELECT ${ROLLOUT_COLUMNS} FROM kernel_policy_rollouts WHERE id = $1 FOR UPDATE`,
      [input.id],
    );
    const rollout = (rolloutRows.rows as PolicyRolloutRow[])[0];
    if (!rollout) throw new KernelError('POLICY_NOT_FOUND', `灰度单不存在：${input.id}`);
    if (rollout.scope_type === 'tenant' && rollout.scope_key !== input.actorTenantId && !input.actorIsPlatform) {
      throw new KernelError('AUTHZ_DENIED', '不能操作其它租户的灰度', {
        details: { scope_key: rollout.scope_key, actor_tenant: input.actorTenantId },
      });
    }
    const active = ['running', 'paused'].includes(rollout.status);
    // 已全量生效的灰度也允许回滚（发布后回退），其他动作只允许在活动灰度上执行
    if (!active && !(input.action === 'rollback' && rollout.status === 'completed')) {
      throw new KernelError('POLICY_CHANGE_CONFLICT', `灰度已结束：${rollout.status}`);
    }

    const defRows = await client.query(
      `SELECT id, key, version, scope_type, scope_key, status, default_decision, applies_when,
              condition, safety_level, approver_role, description, revision, active_revision, checksum
         FROM policy_defs WHERE id = $1 FOR UPDATE`,
      [rollout.policy_id],
    );
    const def = (defRows.rows as DefRow[])[0];
    if (!def) throw new KernelError('POLICY_NOT_FOUND', `策略已不存在：${rollout.policy_key}`);

    if (input.action === 'pause') {
      await client.query(
        `UPDATE kernel_policy_rollouts
            SET status = 'paused', paused_at = NOW(), pause_reason = $2, updated_at = NOW()
          WHERE id = $1`,
        [input.id, input.comment ?? null],
      );
      outcome = { ...mapPolicyRollout(rollout), status: 'paused' };
    } else if (input.action === 'resume') {
      await client.query(
        `UPDATE kernel_policy_rollouts SET status = 'running', paused_at = NULL, updated_at = NOW() WHERE id = $1`,
        [input.id],
      );
      outcome = { ...mapPolicyRollout(rollout), status: 'running' };
    } else if (input.action === 'advance') {
      const next = Math.max(
        Number(rollout.percent),
        Math.min(100, Math.trunc(Number(input.percent ?? Number(rollout.percent) + 10))),
      );
      if (next >= 100) {
        const snapshot =
          (await getSnapshotTx(client, rollout.policy_id, Number(rollout.to_revision))) ??
          (await getChangeTx(client, rollout.change_id));
        if (!snapshot) throw new KernelError('POLICY_NOT_FOUND', '找不到待生效的修订内容');
        const revision = Number(def.revision) + 1;
        await writeDefinitionSnapshot(client, def, snapshot, revision, input.actorId);
        await client.query(
          `UPDATE kernel_policy_rollouts
              SET percent = 100, status = 'completed', completed_at = NOW(), updated_at = NOW()
            WHERE id = $1`,
          [input.id],
        );
        await client.query(
          `UPDATE kernel_policy_change_requests SET applied_at = NOW(), applied_revision = $2 WHERE id = $1`,
          [rollout.change_id, revision],
        );
        action = 'complete';
        outcome = { ...mapPolicyRollout(rollout), status: 'completed', applied_revision: revision };
      } else {
        await client.query(
          `UPDATE kernel_policy_rollouts SET percent = $2, updated_at = NOW() WHERE id = $1`,
          [input.id, next],
        );
        outcome = { ...mapPolicyRollout(rollout), status: 'running', percent: next };
      }
    } else if (input.action === 'complete') {
      const snapshot =
        (await getSnapshotTx(client, rollout.policy_id, Number(rollout.to_revision))) ??
        (await getChangeTx(client, rollout.change_id));
      if (!snapshot) throw new KernelError('POLICY_NOT_FOUND', '找不到待生效的修订内容');
      const revision = Number(def.revision) + 1;
      await writeDefinitionSnapshot(client, def, snapshot, revision, input.actorId);
      await client.query(
        `UPDATE kernel_policy_rollouts
            SET status = 'completed', percent = 100, completed_at = NOW(), updated_at = NOW()
          WHERE id = $1`,
        [input.id],
      );
      await client.query(
        `UPDATE kernel_policy_change_requests SET applied_at = NOW(), applied_revision = $2 WHERE id = $1`,
        [rollout.change_id, revision],
      );
      outcome = { ...mapPolicyRollout(rollout), status: 'completed', applied_revision: revision };
    } else {
      // rollback：回到指定修订（缺省 from_revision）
      const target = Number(input.revision ?? rollout.from_revision);
      const snapshot = await getSnapshotTx(client, rollout.policy_id, target);
      if (!snapshot) {
        throw new KernelError('POLICY_NOT_FOUND', `目标修订不存在：revision ${target}`);
      }
      const revision = Number(def.revision) + 1;
      await writeDefinitionSnapshot(client, def, snapshot, revision, input.actorId);
      await client.query(
        `UPDATE kernel_policy_rollouts
            SET status = 'rolled_back', rolled_back_at = NOW(), updated_at = NOW()
          WHERE id = $1`,
        [input.id],
      );
      outcome = {
        ...mapPolicyRollout(rollout),
        status: 'rolled_back',
        applied_revision: revision,
        rolled_back_to_revision: target,
      };
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  await createAuditApi({ scenarioKey: 'policy.registry', tenantId: input.actorTenantId })
    .append({
      category: action === 'rollback' ? 'manual_intervention' : 'state_changed',
      action: `policy.rollout_${action}`,
      actor: { id: input.actorId, role: input.actorRole },
      resourceType: 'kernel_policy_rollout',
      resourceId: input.id,
      payload: {
        action,
        rollout: input.id,
        percent: outcome.percent ?? null,
        applied_revision: outcome.applied_revision ?? null,
        rolled_back_to_revision: outcome.rolled_back_to_revision ?? null,
        comment: input.comment ?? null,
      },
    })
    .catch(() => undefined);

  await notifyEvent({
    tenantId: input.actorTenantId,
    eventKey: 'policy.rollout_updated',
    title: `策略灰度${action}：${String(outcome.policy_key)}@${String(outcome.version)}`,
    body: `灰度 ${input.id} → ${String(outcome.status)}（percent=${String(outcome.percent ?? 0)}）`,
    resourceType: 'kernel_policy_rollout',
    resourceId: input.id,
  }).catch(() => undefined);

  return outcome;
}

async function getSnapshotTx(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  policyId: string,
  revision: number,
): Promise<PolicySnapshot | null> {
  const { rows } = await client.query(
    `SELECT snapshot FROM policy_revisions WHERE policy_id = $1 AND revision = $2`,
    [policyId, revision],
  );
  return ((rows as { snapshot: PolicySnapshot }[])[0]?.snapshot) ?? null;
}

async function getChangeTx(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  changeId: string,
): Promise<PolicySnapshot | null> {
  const { rows } = await client.query(
    `SELECT proposed FROM kernel_policy_change_requests WHERE id = $1`,
    [changeId],
  );
  return ((rows as { proposed: PolicySnapshot }[])[0]?.proposed) ?? null;
}
