import { queryDb } from '@/lib/db';
import type {
  ApprovalApi,
  ApprovalRecord,
  ApprovalStatus,
  AuditApi,
  IdentityApi,
  JobApi,
  KernelActor,
} from '../contracts';
import { KernelError } from '../errors';
import { newId } from '../util';
import { notifyEvent } from '../notify';

interface ApprovalRow {
  id: string;
  instance_id: string;
  scenario_key: string;
  step_id: string;
  run_id: string;
  node_id: string;
  status: ApprovalStatus;
  prompt: string | null;
  assignee_user_id: string | null;
  assignee_rule: string | null;
  draft_version: number;
  deadline_at: Date | string | null;
  timeout_action: 'approve' | 'reject' | 'escalate';
  payload: Record<string, unknown>;
  decision_comment: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  escalated_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `id, instance_id, scenario_key, step_id, run_id, node_id, status, prompt,
  assignee_user_id, assignee_rule, draft_version, deadline_at, timeout_action, payload,
  decision_comment, decided_by, decided_at, escalated_at, created_at, updated_at`;

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

function mapApproval(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    instanceId: row.instance_id,
    scenarioKey: row.scenario_key,
    stepId: row.step_id,
    runId: row.run_id,
    nodeId: row.node_id,
    status: row.status,
    prompt: row.prompt,
    assigneeUserId: row.assignee_user_id,
    assigneeRule: row.assignee_rule,
    draftVersion: row.draft_version,
    deadlineAt: iso(row.deadline_at),
    timeoutAction: row.timeout_action,
    payload: row.payload ?? {},
    decisionComment: row.decision_comment,
    decidedBy: row.decided_by,
    decidedAt: iso(row.decided_at),
    escalatedAt: iso(row.escalated_at),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * 审批（形态 E 的事实源，内核侧只管状态与授权，不管工作流恢复）。
 *
 * 授权规则（修复「viewer 能审批任意 run」）：
 *   - 只有 assignee 本人或 admin 能决策；
 *   - viewer 一律拒绝；
 *   - 越权返回 403 + 审计 denied，不泄露审批单是否存在给无关用户（先查存在性再授权）。
 *
 * 并发：decide 用 (status='pending' AND draft_version=$expected) 做 CAS，
 * 冲突返回 409，不做「后到覆盖先到」。
 */
export function createApprovalApi(input: {
  scenarioKey: string;
  audit: AuditApi;
  identity: IdentityApi;
  jobs: JobApi;
  tenantId: string;
}): ApprovalApi {
  const { scenarioKey, audit, identity, jobs, tenantId } = input;

  async function load(id: string): Promise<ApprovalRecord | null> {
    const { rows } = await queryDb<ApprovalRow>(
      `SELECT ${COLUMNS} FROM kernel_approvals WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [id, tenantId],
    );
    return rows[0] ? mapApproval(rows[0]) : null;
  }

  async function cancelTimeoutJob(approvalId: string): Promise<void> {
    await queryDb(
      `UPDATE kernel_jobs
       SET status = 'cancelled', finished_at = NOW(), updated_at = NOW(),
           locked_by = NULL, locked_until = NULL
       WHERE kind = 'approval.timeout'
         AND status IN ('queued','running')
         AND (idempotency_key = $1 OR idempotency_key LIKE $1 || ':%')`,
      [`approval:${approvalId}`],
    );
  }

  async function scheduleTimeout(record: ApprovalRecord): Promise<void> {
    if (!record.deadlineAt) return;
    await jobs.enqueue({
      kind: 'approval.timeout',
      idempotencyKey: `approval:${record.id}`,
      runAt: new Date(record.deadlineAt),
      instanceId: record.instanceId,
      payload: { approval_id: record.id },
    });
  }

  /** 站内 + 外发通知：走通知通道，失败不改变审批结论 */
  async function notify(input: {
    userId: string | null;
    kind: string;
    title: string;
    body?: string | null;
    resourceId: string;
    instanceId: string;
  }): Promise<void> {
    try {
      await notifyEvent({
        tenantId,
        eventKey: input.kind,
        title: input.title,
        body: input.body ?? null,
        payload: {
          approval_id: input.resourceId,
          instance_id: input.instanceId,
          assignee_user_id: input.userId,
        },
        resourceType: 'kernel_approval',
        resourceId: input.resourceId,
        instanceId: input.instanceId,
        userId: input.userId,
      });
    } catch (err) {
      console.warn('[kernel/approval] notify failed:', err instanceof Error ? err.message : String(err));
    }
  }

  return {
    async open(args) {
      const { rows: instanceRows } = await queryDb<{ org_unit_id: string | null; scenario_key: string }>(
        `SELECT org_unit_id, scenario_key FROM kernel_instances WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [args.instanceId, tenantId],
      );
      const instance = instanceRows[0];
      if (!instance) {
        throw new KernelError('INSTANCE_NOT_FOUND', `实例不存在：${args.instanceId}`);
      }
      if (instance.scenario_key !== scenarioKey) {
        throw new KernelError('INSTANCE_NOT_FOUND', '实例不属于当前场景');
      }

      const rule = args.assigneeRule ?? 'org_manager';
      let assignee = args.assigneeUserId ?? null;
      if (!assignee) {
        if (rule.startsWith('user:')) {
          assignee = rule.slice('user:'.length);
        } else if (rule === 'admin') {
          assignee = await identity.managerOf(null);
        } else {
          assignee = await identity.managerOf(instance.org_unit_id);
        }
      }

      const timeoutSeconds = args.timeoutSeconds ?? 0;
      const deadline =
        timeoutSeconds > 0 ? new Date(Date.now() + timeoutSeconds * 1000).toISOString() : null;

      const id = newId('kap');
      // 审批卡三列：只有场景显式声明 card 时才写入，未声明保持 payload 原样（兼容旧场景）
      const payload: Record<string, unknown> = { ...(args.payload ?? {}) };
      if (args.card) payload.card = args.card;
      const { rows } = await queryDb<ApprovalRow>(
        `INSERT INTO kernel_approvals
           (id, instance_id, scenario_key, step_id, run_id, node_id, status, prompt,
            assignee_user_id, assignee_rule, deadline_at, timeout_action, payload, tenant_id)
         VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10,$11,$12::jsonb,$13)
         ON CONFLICT (run_id, node_id) DO NOTHING
         RETURNING ${COLUMNS}`,
        [
          id,
          args.instanceId,
          scenarioKey,
          args.stepId,
          args.runId,
          args.nodeId,
          args.prompt ?? null,
          assignee,
          rule,
          deadline,
          args.timeoutAction ?? 'reject',
          JSON.stringify(payload),
          tenantId,
        ],
      );

      // 同一 human 节点重复 open 是幂等的（例如扫描器重放）
      const record = rows[0]
        ? mapApproval(rows[0])
        : await (async () => {
            const existing = await queryDb<ApprovalRow>(
              `SELECT ${COLUMNS} FROM kernel_approvals WHERE run_id = $1 AND node_id = $2 AND tenant_id = $3 LIMIT 1`,
              [args.runId, args.nodeId, tenantId],
            );
            if (!existing.rows[0]) {
              throw new KernelError('APPROVAL_NOT_FOUND', '审批创建失败');
            }
            return mapApproval(existing.rows[0]);
          })();

      if (rows[0]) {
        await audit.append({
          category: 'decision',
          action: 'approval.opened',
          actor: null,
          resourceType: 'kernel_approval',
          resourceId: record.id,
          instanceId: record.instanceId,
          runId: record.runId,
          payload: {
            step_id: record.stepId,
            node_id: record.nodeId,
            assignee_user_id: record.assigneeUserId,
            assignee_rule: record.assigneeRule,
            deadline_at: record.deadlineAt,
            timeout_action: record.timeoutAction,
            card: record.payload?.card ?? null,
          },
        });
        await scheduleTimeout(record);
        await notify({
          userId: record.assigneeUserId,
          kind: 'approval.pending',
          title: '有新的审批待办',
          body: record.prompt,
          resourceId: record.id,
          instanceId: record.instanceId,
        });
      }

      return record;
    },

    async get(id) {
      return load(id);
    },

    async findPendingByRun(runId, nodeId) {
      const { rows } = await queryDb<ApprovalRow>(
        `SELECT ${COLUMNS} FROM kernel_approvals
         WHERE run_id = $1 AND node_id = $2 AND status = 'pending' AND tenant_id = $3
         LIMIT 1`,
        [runId, nodeId, tenantId],
      );
      return rows[0] ? mapApproval(rows[0]) : null;
    },

    async decide({ approvalId, actor, decision, comment, revised, expectedVersion }) {
      const record = await load(approvalId);
      if (!record) {
        throw new KernelError('APPROVAL_NOT_FOUND', `审批单不存在：${approvalId}`);
      }
      if (record.status !== 'pending') {
        throw new KernelError('APPROVAL_NOT_PENDING', '审批单已被处理', {
          details: { approvalId, status: record.status },
        });
      }

      if (actor.role === 'viewer') {
        await audit.append({
          category: 'denied',
          action: 'approval.denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_approval',
          resourceId: approvalId,
          instanceId: record.instanceId,
          runId: record.runId,
          result: 'denied',
          payload: { reason: 'role_read_only' },
        });
        throw new KernelError('APPROVAL_FORBIDDEN', '只读角色不能审批');
      }
      if (actor.role !== 'admin' && record.assigneeUserId !== actor.id) {
        await audit.append({
          category: 'denied',
          action: 'approval.denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_approval',
          resourceId: approvalId,
          instanceId: record.instanceId,
          runId: record.runId,
          result: 'denied',
          payload: { reason: 'not_assignee', assignee: record.assigneeUserId },
        });
        throw new KernelError('APPROVAL_FORBIDDEN', '无权处理该审批单');
      }

      const version = expectedVersion ?? record.draftVersion;
      const status: ApprovalStatus = decision === 'approve' ? 'approved' : 'rejected';
      // 审批卡回写：审批人修正后，「修正后」「当前值」两列一起落到 payload.card
      const existingCard =
        record.payload && typeof record.payload.card === 'object' && record.payload.card !== null
          ? (record.payload.card as Record<string, unknown>)
          : null;
      const nextPayload =
        revised === undefined
          ? record.payload
          : {
              ...record.payload,
              card: { ...(existingCard ?? {}), revised, current: revised },
            };
      const { rows } = await queryDb<ApprovalRow>(
        `UPDATE kernel_approvals
         SET status = $2, decided_by = $3, decided_at = NOW(),
             decision_comment = $4, payload = $7::jsonb, updated_at = NOW()
         WHERE id = $1 AND status = 'pending' AND draft_version = $5 AND tenant_id = $6
         RETURNING ${COLUMNS}`,
        [approvalId, status, actor.id, comment ?? null, version, tenantId, JSON.stringify(nextPayload)],
      );
      if (!rows[0]) {
        throw new KernelError('APPROVAL_CONFLICT', '审批单已被其他人处理或版本已变化，请刷新后重试', {
          details: { approvalId, expectedVersion: version },
        });
      }

      const updated = mapApproval(rows[0]);
      await audit.append({
        category: 'decision',
        action: decision === 'approve' ? 'approval.approved' : 'approval.rejected',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_approval',
        resourceId: approvalId,
        instanceId: record.instanceId,
        runId: record.runId,
        payload: { comment: comment ?? null, draft_version: version, system: Boolean(actor.system), revised: revised ?? null },
      });
      await cancelTimeoutJob(approvalId);
      const initiator = await queryDb<{ initiator_user_id: string | null }>(
        `SELECT initiator_user_id FROM kernel_instances WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [record.instanceId, tenantId],
      );
      await notify({
        userId: initiator.rows[0]?.initiator_user_id ?? null,
        kind: 'approval.decided',
        title: decision === 'approve' ? '你的审批单已通过' : '你的审批单被拒绝',
        body: comment ?? null,
        resourceId: approvalId,
        instanceId: record.instanceId,
      });
      return updated;
    },

    async escalate(approvalId, actor, reason) {
      const record = await load(approvalId);
      if (!record) {
        throw new KernelError('APPROVAL_NOT_FOUND', `审批单不存在：${approvalId}`);
      }
      if (record.status !== 'pending') {
        throw new KernelError('APPROVAL_NOT_PENDING', '审批单已被处理', {
          details: { approvalId, status: record.status },
        });
      }
      const { rows: instanceRows } = await queryDb<{ org_unit_id: string | null }>(
        `SELECT org_unit_id FROM kernel_instances WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
        [record.instanceId, tenantId],
      );
      // 升级必须真正换人：排除当前处理人，且只在同租户内找负责人/管理员
      const nextAssignee =
        (await identity.managerOf(instanceRows[0]?.org_unit_id ?? null, {
          excludeUserId: record.assigneeUserId,
          tenantId,
        })) ??
        (await identity.managerOf(null, { excludeUserId: record.assigneeUserId, tenantId })) ??
        record.assigneeUserId;
      const reassigned = nextAssignee !== record.assigneeUserId;
      const nextDeadline = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
      const { rows } = await queryDb<ApprovalRow>(
        `UPDATE kernel_approvals
         SET assignee_user_id = $2, deadline_at = $3, escalated_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status = 'pending' AND tenant_id = $4
         RETURNING ${COLUMNS}`,
        [approvalId, nextAssignee, nextDeadline, tenantId],
      );
      if (!rows[0]) {
        throw new KernelError('APPROVAL_CONFLICT', '审批单状态已变化，升级失败');
      }
      const updated = mapApproval(rows[0]);
      await audit.append({
        category: 'manual_intervention',
        action: 'approval.escalated',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_approval',
        resourceId: approvalId,
        instanceId: record.instanceId,
        runId: record.runId,
        payload: { reason, previous_assignee: record.assigneeUserId, next_assignee: nextAssignee, reassigned },
      });
      await notify({
        userId: nextAssignee,
        kind: 'approval.escalated',
        title: '有审批单升级给你',
        body: reason,
        resourceId: approvalId,
        instanceId: record.instanceId,
      });
      await cancelTimeoutJob(approvalId);
      await jobs.enqueue({
        kind: 'approval.timeout',
        idempotencyKey: `approval:${approvalId}:esc:${Date.now()}`,
        runAt: new Date(nextDeadline),
        instanceId: record.instanceId,
        payload: { approval_id: approvalId },
      });
      return updated;
    },
  };
}
