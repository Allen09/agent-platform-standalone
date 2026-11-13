import { queryDb } from '@/lib/db';
import { chatCompletion } from '@/lib/litellm';
import type {
  KernelActor,
  ManifestPolicy,
  PolicyArbitration,
  Role,
  ScenarioManifest,
  ScenarioPack,
} from '../contracts';
import { KernelError } from '../errors';
import { createAuditApi } from '../audit';
import { arbitratePolicy, loadPolicyFromDb } from '../policy';
import { findAdmittedPack } from '../registry';
import { createKernelContext, startScenario } from '../runtime';
import { newId, sha256, stableStringify } from '../util';

/** 提议状态机（文档要求的 8 个状态） */
export type ProposalStatus =
  | 'draft'
  | 'submitted'
  | 'arbitrated'
  | 'approved'
  | 'executing'
  | 'executed'
  | 'rejected'
  | 'reverted';

const TRANSITIONS: Record<ProposalStatus, ProposalStatus[]> = {
  draft: ['submitted'],
  submitted: ['arbitrated', 'approved', 'rejected'],
  arbitrated: ['approved', 'rejected'],
  approved: ['executing', 'reverted'],
  executing: ['executed', 'reverted'],
  executed: ['reverted'],
  rejected: [],
  reverted: [],
};

export interface ProposalRecord {
  id: string;
  tenantId: string;
  scenarioKey: string;
  scenarioVersion: string | null;
  actorId: string;
  actorRole: string;
  intent: string;
  tool: string | null;
  params: Record<string, unknown>;
  content: Record<string, unknown>;
  reasoning: string | null;
  digest: string;
  status: ProposalStatus;
  revision: number;
  parentId: string | null;
  policyKey: string | null;
  policyVersion: number | null;
  policyDecision: string | null;
  arbitration: PolicyArbitration | null;
  instanceId: string | null;
  approvalId: string | null;
  lastError: string | null;
  submittedAt: string | null;
  arbitratedAt: string | null;
  executedAt: string | null;
  revertedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ProposalRow {
  id: string;
  tenant_id: string;
  scenario_key: string;
  scenario_version: string | null;
  actor_id: string;
  actor_role: string;
  intent: string;
  tool: string | null;
  params: Record<string, unknown>;
  content: Record<string, unknown>;
  reasoning: string | null;
  digest: string;
  status: ProposalStatus;
  revision: number;
  parent_id: string | null;
  policy_key: string | null;
  policy_version: number | null;
  policy_decision: string | null;
  arbitration: PolicyArbitration | null;
  instance_id: string | null;
  approval_id: string | null;
  last_error: string | null;
  submitted_at: Date | string | null;
  arbitrated_at: Date | string | null;
  executed_at: Date | string | null;
  reverted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `id, tenant_id, scenario_key, scenario_version, actor_id, actor_role, intent, tool,
  params, content, reasoning, digest, status, revision, parent_id, policy_key, policy_version,
  policy_decision, arbitration, instance_id, approval_id, last_error,
  submitted_at, arbitrated_at, executed_at, reverted_at, created_at, updated_at`;

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

function mapProposal(row: ProposalRow): ProposalRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    scenarioKey: row.scenario_key,
    scenarioVersion: row.scenario_version,
    actorId: row.actor_id,
    actorRole: row.actor_role,
    intent: row.intent,
    tool: row.tool,
    params: row.params ?? {},
    content: row.content ?? {},
    reasoning: row.reasoning,
    digest: row.digest,
    status: row.status,
    revision: row.revision,
    parentId: row.parent_id,
    policyKey: row.policy_key,
    policyVersion: row.policy_version,
    policyDecision: row.policy_decision,
    arbitration: row.arbitration ?? null,
    instanceId: row.instance_id,
    approvalId: row.approval_id,
    lastError: row.last_error,
    submittedAt: iso(row.submitted_at),
    arbitratedAt: iso(row.arbitrated_at),
    executedAt: iso(row.executed_at),
    revertedAt: iso(row.reverted_at),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function tenantOfActor(actor: KernelActor): string {
  return actor.tenantId ?? actor.teamId ?? 't-default';
}

function assertTransition(from: ProposalStatus, to: ProposalStatus): void {
  if (!TRANSITIONS[from]?.includes(to)) {
    throw new KernelError('PROPOSAL_STATE_INVALID', `提议状态不允许从 ${from} 变为 ${to}`, {
      details: { from, to },
    });
  }
}

async function appendEvent(input: {
  tenantId: string;
  proposalId: string;
  revision: number;
  type: string;
  actor?: { id: string; role: string } | null;
  payload?: Record<string, unknown>;
}): Promise<void> {
  await queryDb(
    `INSERT INTO kernel_proposal_events
       (tenant_id, proposal_id, revision, type, actor_id, actor_role, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [
      input.tenantId,
      input.proposalId,
      input.revision,
      input.type,
      input.actor?.id ?? null,
      input.actor?.role ?? null,
      JSON.stringify(input.payload ?? {}),
    ],
  );
}

async function loadProposal(tenantId: string, id: string): Promise<ProposalRecord | null> {
  const { rows } = await queryDb<ProposalRow>(
    `SELECT ${COLUMNS} FROM kernel_proposals WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [id, tenantId],
  );
  return rows[0] ? mapProposal(rows[0]) : null;
}

function requirePack(scenarioKey: string): ScenarioPack {
  const pack = findAdmittedPack(scenarioKey);
  if (!pack) {
    throw new KernelError('PROPOSAL_SCENARIO_UNKNOWN', `场景未准入：${scenarioKey}`, {
      details: { scenarioKey },
    });
  }
  return pack;
}

function toolOf(manifest: ScenarioManifest, name: string) {
  const tool = (manifest.tools ?? []).find((item) => item.name === name);
  if (!tool) {
    throw new KernelError('PROPOSAL_TOOL_UNKNOWN', `工具未在场景中声明：${name}`, {
      details: { scenarioKey: manifest.key, tool: name },
    });
  }
  return tool;
}

export interface CreateProposalInput {
  actor: KernelActor;
  scenarioKey: string;
  intent: string;
  tool?: string | null;
  params?: Record<string, unknown>;
  content?: Record<string, unknown>;
  reasoning?: string | null;
  parentId?: string | null;
  /** 由聊天通道产生时记录来源 */
  source?: string;
}

/** 创建提议（draft）：只落库，不执行任何业务动作。 */
export async function createProposal(input: CreateProposalInput): Promise<ProposalRecord> {
  const tenantId = tenantOfActor(input.actor);
  const pack = requirePack(input.scenarioKey);
  const manifest = pack.manifest;
  const intent = String(input.intent ?? '').trim();
  if (!intent) {
    throw new KernelError('PROPOSAL_INVALID', '提议缺少 intent');
  }
  const params = input.params ?? {};
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new KernelError('PROPOSAL_INVALID', '提议 params 必须是 JSON 对象');
  }
  const tool = input.tool ? String(input.tool) : null;
  if (tool) toolOf(manifest, tool);

  let revision = 0;
  const parentId = input.parentId ? String(input.parentId) : null;
  if (parentId) {
    const parent = await loadProposal(tenantId, parentId);
    if (!parent) throw new KernelError('PROPOSAL_NOT_FOUND', `父提议不存在：${parentId}`);
    revision = parent.revision + 1;
  }

  const id = newId('prp');
  const digest = sha256(
    stableStringify({ scenario_key: input.scenarioKey, intent, tool, params }),
  );
  const { rows } = await queryDb<ProposalRow>(
    `INSERT INTO kernel_proposals
       (id, tenant_id, scenario_key, scenario_version, actor_id, actor_role, intent, tool,
        params, content, reasoning, digest, status, revision, parent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,'draft',$13,$14)
     RETURNING ${COLUMNS}`,
    [
      id,
      tenantId,
      input.scenarioKey,
      manifest.version,
      input.actor.id,
      input.actor.role,
      intent,
      tool,
      JSON.stringify(params),
      JSON.stringify({ ...(input.content ?? {}), source: input.source ?? null }),
      input.reasoning ?? null,
      digest,
      revision,
      parentId,
    ],
  );
  const record = mapProposal(rows[0]);

  await appendEvent({
    tenantId,
    proposalId: id,
    revision,
    type: 'proposal.created',
    actor: { id: input.actor.id, role: input.actor.role },
    payload: { intent, tool, digest, parent_id: parentId, revision },
  });
  await createAuditApi({ scenarioKey: input.scenarioKey, tenantId }).append({
    category: 'decision',
    action: 'proposal.created',
    actor: { id: input.actor.id, role: input.actor.role },
    resourceType: 'kernel_proposal',
    resourceId: id,
    payload: { proposal_id: id, intent, tool, digest, revision, parent_id: parentId },
  });
  return record;
}

export async function submitProposal(
  actor: KernelActor,
  proposalId: string,
): Promise<ProposalRecord> {
  const tenantId = tenantOfActor(actor);
  const proposal = await loadProposal(tenantId, proposalId);
  if (!proposal) throw new KernelError('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`);
  assertTransition(proposal.status, 'submitted');
  const { rows } = await queryDb<ProposalRow>(
    `UPDATE kernel_proposals
     SET status = 'submitted', submitted_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = $3
     RETURNING ${COLUMNS}`,
    [proposalId, tenantId, proposal.status],
  );
  if (!rows[0]) {
    throw new KernelError('PROPOSAL_CONFLICT', '提议状态已变化，请刷新后重试');
  }
  const updated = mapProposal(rows[0]);
  await appendEvent({
    tenantId,
    proposalId,
    revision: updated.revision,
    type: 'proposal.submitted',
    actor: { id: actor.id, role: actor.role },
    payload: { digest: updated.digest },
  });
  return updated;
}

/**
 * 仲裁使用的策略：先按工具绑定，再回退启动闸门策略。
 * 规则正文以策略库为准（改一条阈值不需要发新版场景包），库里没有时用 manifest 内联声明。
 */
async function selectPolicy(
  manifest: ScenarioManifest,
  toolName: string | null,
  tenantId: string,
) {
  let declared: ManifestPolicy | null = null;
  if (toolName) {
    const tool = toolOf(manifest, toolName);
    if (tool.policy) {
      const found = (manifest.policies ?? []).find((p) => p.key === tool.policy?.key);
      if (found && found.version === tool.policy.version) declared = found;
    }
  }
  if (!declared) {
    if (!manifest.gate) {
      throw new KernelError('POLICY_GATE_MISSING', `场景未声明启动闸门策略：${manifest.key}`);
    }
    declared = (manifest.policies ?? []).find((p) => p.key === manifest.gate?.policy) ?? null;
    if (!declared) {
      throw new KernelError('POLICY_NOT_FOUND', `闸门策略未声明：${manifest.gate.policy}`);
    }
  }
  return (
    (await loadPolicyFromDb({
      key: declared.key,
      version: declared.version,
      tenantId,
      scenarioKey: manifest.key,
      tool: toolName,
    })) ?? declared
  );
}

/**
 * 仲裁：对 submitted 提议强制求值（与执行期同一套规则），并给出三态结论。
 *
 *   allow            → approved（可直接 execute）
 *   require_approval → arbitrated + 预创建实例 + 打开审批单
 *   reject           → rejected（保留 arbitration 供修正再提交）
 */
export async function arbitrateProposal(
  actor: KernelActor,
  proposalId: string,
): Promise<ProposalRecord> {
  const tenantId = tenantOfActor(actor);
  const proposal = await loadProposal(tenantId, proposalId);
  if (!proposal) throw new KernelError('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`);
  if (proposal.status !== 'submitted') {
    throw new KernelError('PROPOSAL_STATE_INVALID', `只有已提交的提议可以仲裁（当前 ${proposal.status}）`);
  }
  const pack = requirePack(proposal.scenarioKey);
  const manifest = pack.manifest;
  const policy = await selectPolicy(manifest, proposal.tool, tenantId);

  const arbitration = await arbitratePolicy(policy, {
    ...proposal.params,
    actor_id: actor.id,
    actor_role: actor.role,
    tenant_id: tenantId,
    proposal_id: proposal.id,
    intent: proposal.intent,
  }, {
    tenantId,
    scenarioKey: proposal.scenarioKey,
    instanceId: null,
  });

  const nextStatus: ProposalStatus =
    arbitration.decision === 'reject'
      ? 'rejected'
      : arbitration.decision === 'require_approval'
        ? 'arbitrated'
        : 'approved';

  let instanceId: string | null = null;
  let approvalId: string | null = null;
  let approvalPrompt: string | null = null;

  if (arbitration.decision === 'require_approval') {
    const { ctx } = await createKernelContext({
      pack,
      actor,
      refs: { instanceId: null, runId: null, orgUnitId: null },
    });
    const orgUnitId = await ctx.identity.primaryOrgOf(actor.id);
    const instance = await ctx.instances.create({
      payload: { ...proposal.params, proposal_id: proposal.id },
      actor,
      orgUnitId,
    });
    instanceId = instance.id;
    const approval = await ctx.approval.open({
      instanceId,
      stepId: 'proposal_gate',
      runId: instanceId,
      nodeId: `proposal:${proposal.id}`,
      prompt:
        arbitration.constraintNote ??
        `提议「${proposal.intent}」需要人工确认（${arbitration.safetyLevel}）`,
      assigneeRule: arbitration.approvalRequiredBy === 'admin' ? 'admin' : 'org_manager',
      payload: {
        proposal_id: proposal.id,
        intent: proposal.intent,
        tool: proposal.tool,
        params: proposal.params,
        arbitration,
        requested_by: actor.id,
      },
      // 三列契约：原提议 = 本次提议参数；修正后待审批人填写；当前值初始等于原提议
      card: {
        original: proposal.params,
        revised: null,
        current: proposal.params,
      },
    });
    approvalId = approval.id;
    approvalPrompt = approval.prompt;
  }

  const { rows } = await queryDb<ProposalRow>(
    `UPDATE kernel_proposals
     SET status = $3, policy_key = $4, policy_version = $5, policy_decision = $6,
         arbitration = $7::jsonb, instance_id = COALESCE($8, instance_id),
         approval_id = COALESCE($9, approval_id), arbitrated_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = 'submitted'
     RETURNING ${COLUMNS}`,
    [
      proposalId,
      tenantId,
      nextStatus,
      policy.key,
      policy.version,
      arbitration.decision,
      JSON.stringify(arbitration),
      instanceId,
      approvalId,
    ],
  );
  if (!rows[0]) {
    throw new KernelError('PROPOSAL_CONFLICT', '提议已被仲裁，请刷新后重试');
  }
  const updated = mapProposal(rows[0]);

  await appendEvent({
    tenantId,
    proposalId,
    revision: updated.revision,
    type: 'proposal.arbitrated',
    actor: { id: actor.id, role: actor.role },
    payload: {
      decision: arbitration.decision,
      policy_key: policy.key,
      policy_version: policy.version,
      constraint_note: arbitration.constraintNote,
      approval_required_by: arbitration.approvalRequiredBy,
      safety_level: arbitration.safetyLevel,
      instance_id: instanceId,
      approval_id: approvalId,
    },
  });
  if (instanceId && approvalId) {
    await appendEvent({
      tenantId,
      proposalId,
      revision: updated.revision,
      type: 'proposal.approval_opened',
      payload: { instance_id: instanceId, approval_id: approvalId, prompt: approvalPrompt },
    });
  }

  await createAuditApi({ scenarioKey: proposal.scenarioKey, tenantId }).append({
    category: arbitration.decision === 'allow' ? 'decision' : 'denied',
    action: 'proposal.arbitrated',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_proposal',
    resourceId: proposalId,
    instanceId: instanceId,
    result: arbitration.decision === 'allow' ? 'success' : 'denied',
    payload: {
      proposal_id: proposalId,
      decision: arbitration.decision,
      policy_key: policy.key,
      policy_version: policy.version,
      safety_level: arbitration.safetyLevel,
      constraint_note: arbitration.constraintNote,
      approval_id: approvalId,
      input_digest: arbitration.inputDigest,
    },
  });
  return updated;
}

/** 审批结论落到提议：批准 → approved；驳回 → rejected。 */
export async function decideProposal(
  actor: KernelActor,
  proposalId: string,
  decision: 'approve' | 'reject',
  comment?: string,
  revised?: unknown,
): Promise<ProposalRecord> {
  const tenantId = tenantOfActor(actor);
  const proposal = await loadProposal(tenantId, proposalId);
  if (!proposal) throw new KernelError('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`);
  if (proposal.status !== 'arbitrated' || !proposal.approvalId) {
    throw new KernelError('PROPOSAL_STATE_INVALID', `提议不在待审批状态（当前 ${proposal.status}）`);
  }
  const pack = requirePack(proposal.scenarioKey);
  const { ctx } = await createKernelContext({
    pack,
    actor,
    refs: {
      instanceId: proposal.instanceId,
      runId: proposal.instanceId,
      orgUnitId: null,
    },
  });
  const approval = await ctx.approval.decide({
    approvalId: proposal.approvalId,
    actor,
    decision,
    comment,
    revised,
  });
  const nextStatus: ProposalStatus = approval.status === 'approved' ? 'approved' : 'rejected';
  const { rows } = await queryDb<ProposalRow>(
    `UPDATE kernel_proposals
     SET status = $3, last_error = $4, updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = 'arbitrated'
     RETURNING ${COLUMNS}`,
    [proposalId, tenantId, nextStatus, decision === 'reject' ? comment ?? null : null],
  );
  if (!rows[0]) {
    throw new KernelError('PROPOSAL_CONFLICT', '提议状态已变化，请刷新后重试');
  }
  const updated = mapProposal(rows[0]);
  await appendEvent({
    tenantId,
    proposalId,
    revision: updated.revision,
    type: decision === 'approve' ? 'proposal.approved' : 'proposal.rejected',
    actor: { id: actor.id, role: actor.role },
    payload: { approval_id: proposal.approvalId, comment: comment ?? null },
  });
  return updated;
}

/**
 * 执行已批准的提议：复用仲裁阶段预创建的实例，并携带审批凭据跳过重复闸门。
 * 执行失败时提议进入 reverted（内核已关单，外部补偿由场景 C 步骤负责）。
 */
export async function executeProposal(
  actor: KernelActor,
  proposalId: string,
): Promise<{ proposal: ProposalRecord; run: unknown }> {
  const tenantId = tenantOfActor(actor);
  const proposal = await loadProposal(tenantId, proposalId);
  if (!proposal) throw new KernelError('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`);
  if (proposal.status !== 'approved') {
    throw new KernelError('PROPOSAL_STATE_INVALID', `只有已批准的提议可以执行（当前 ${proposal.status}）`);
  }
  const pack = requirePack(proposal.scenarioKey);

  const claimed = await queryDb<ProposalRow>(
    `UPDATE kernel_proposals
     SET status = 'executing', updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = 'approved'
     RETURNING ${COLUMNS}`,
    [proposalId, tenantId],
  );
  if (!claimed.rows[0]) {
    throw new KernelError('PROPOSAL_CONFLICT', '提议已被执行，请刷新后重试');
  }
  await appendEvent({
    tenantId,
    proposalId,
    revision: proposal.revision,
    type: 'proposal.executing',
    actor: { id: actor.id, role: actor.role },
    payload: { instance_id: proposal.instanceId, approval_id: proposal.approvalId },
  });

  try {
    const run = await startScenario(
      pack,
      actor,
      { ...proposal.params, proposal_id: proposal.id },
      {
        instanceId: proposal.instanceId,
        gateApprovalId: proposal.approvalId,
      },
    );
    const { rows } = await queryDb<ProposalRow>(
      `UPDATE kernel_proposals
       SET status = 'executed', executed_at = NOW(), instance_id = $3, updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2 AND status = 'executing'
       RETURNING ${COLUMNS}`,
      [proposalId, tenantId, run.instanceId],
    );
    const updated = rows[0] ? mapProposal(rows[0]) : (await loadProposal(tenantId, proposalId))!;
    await appendEvent({
      tenantId,
      proposalId,
      revision: updated.revision,
      type: 'proposal.executed',
      actor: { id: actor.id, role: actor.role },
      payload: { instance_id: run.instanceId, state: run.state },
    });
    await createAuditApi({ scenarioKey: proposal.scenarioKey, tenantId }).append({
      category: 'decision',
      action: 'proposal.executed',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_proposal',
      resourceId: proposalId,
      instanceId: run.instanceId,
      result: 'success',
      payload: { proposal_id: proposalId, state: run.state },
    });
    return { proposal: updated, run };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const { rows } = await queryDb<ProposalRow>(
      `UPDATE kernel_proposals
       SET status = 'reverted', reverted_at = NOW(), last_error = $3, updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2 AND status = 'executing'
       RETURNING ${COLUMNS}`,
      [proposalId, tenantId, message],
    );
    if (rows[0]) {
      await appendEvent({
        tenantId,
        proposalId,
        revision: rows[0].revision,
        type: 'proposal.reverted',
        actor: { id: actor.id, role: actor.role },
        payload: { reason: 'execution_failed', error: message },
      });
      await createAuditApi({ scenarioKey: proposal.scenarioKey, tenantId }).append({
        category: 'error',
        action: 'proposal.reverted',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_proposal',
        resourceId: proposalId,
        instanceId: proposal.instanceId,
        result: 'failure',
        payload: { proposal_id: proposalId, reason: 'execution_failed', error: message },
      });
    }
    throw new KernelError('PROPOSAL_EXECUTION_FAILED', `提议执行失败：${message}`, {
      details: { proposal_id: proposalId, status: 'reverted' },
    });
  }
}

/**
 * 撤销已执行的提议：必须有真实补偿步骤（forward_steps），否则拒绝，不假装成功。
 */
export async function revertProposal(
  actor: KernelActor,
  proposalId: string,
  input: { reason?: string; forwardSteps?: Array<{ stepId: string; input?: Record<string, unknown> }> },
): Promise<{ proposal: ProposalRecord; compensation: unknown }> {
  const tenantId = tenantOfActor(actor);
  const proposal = await loadProposal(tenantId, proposalId);
  if (!proposal) throw new KernelError('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`);
  if (proposal.status !== 'executed') {
    throw new KernelError('PROPOSAL_STATE_INVALID', `只有已执行的提议可以撤销（当前 ${proposal.status}）`);
  }
  if (!input.forwardSteps?.length) {
    throw new KernelError('PROPOSAL_REVERT_UNSUPPORTED', '撤销需要提供已执行的正向步骤（forward_steps）');
  }
  const pack = requirePack(proposal.scenarioKey);
  const { ctx } = await createKernelContext({
    pack,
    actor,
    refs: {
      instanceId: proposal.instanceId,
      runId: proposal.instanceId,
      orgUnitId: null,
    },
  });
  const compensation = await ctx.compensation.run({
    forwardSteps: input.forwardSteps,
    reason: input.reason ?? 'proposal.revert',
    trigger: 'proposal.revert',
  });
  if (compensation.status !== 'completed') {
    throw new KernelError('PROPOSAL_REVERT_FAILED', '补偿未全部完成，提议保持已执行状态', {
      details: { compensation },
    });
  }
  const { rows } = await queryDb<ProposalRow>(
    `UPDATE kernel_proposals
     SET status = 'reverted', reverted_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = 'executed'
     RETURNING ${COLUMNS}`,
    [proposalId, tenantId],
  );
  if (!rows[0]) {
    throw new KernelError('PROPOSAL_CONFLICT', '提议状态已变化，请刷新后重试');
  }
  const updated = mapProposal(rows[0]);
  await appendEvent({
    tenantId,
    proposalId,
    revision: updated.revision,
    type: 'proposal.reverted',
    actor: { id: actor.id, role: actor.role },
    payload: { reason: input.reason ?? null, compensation_id: compensation.id },
  });
  return { proposal: updated, compensation };
}

export async function listProposals(input: {
  actor: KernelActor;
  scenarioKey?: string | null;
  status?: string | null;
  limit?: number;
  offset?: number;
}): Promise<ProposalRecord[]> {
  const tenantId = tenantOfActor(input.actor);
  const limit = Math.min(Math.max(Number(input.limit ?? 20), 1), 100);
  const offset = Math.max(Number(input.offset ?? 0), 0);
  const { rows } = await queryDb<ProposalRow>(
    `SELECT ${COLUMNS} FROM kernel_proposals
     WHERE tenant_id = $1
       AND ($2::text IS NULL OR scenario_key = $2)
       AND ($3::text IS NULL OR status = $3)
     ORDER BY created_at DESC
     LIMIT $4 OFFSET $5`,
    [tenantId, input.scenarioKey ?? null, input.status ?? null, limit, offset],
  );
  return rows.map(mapProposal);
}

export async function getProposalDetail(
  actor: KernelActor,
  proposalId: string,
): Promise<{
  proposal: ProposalRecord;
  events: Array<Record<string, unknown>>;
  approval: Record<string, unknown> | null;
  instance: Record<string, unknown> | null;
  audits: Array<Record<string, unknown>>;
}> {
  const tenantId = tenantOfActor(actor);
  const proposal = await loadProposal(tenantId, proposalId);
  if (!proposal) throw new KernelError('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`);

  const [events, approval, instance, audits] = await Promise.all([
    queryDb<Record<string, unknown>>(
      `SELECT id, revision, type, actor_id, actor_role, payload, created_at
       FROM kernel_proposal_events
       WHERE tenant_id = $1 AND proposal_id = $2
       ORDER BY id ASC`,
      [tenantId, proposalId],
    ),
    proposal.approvalId
      ? queryDb<Record<string, unknown>>(
          `SELECT id, status, prompt, assignee_user_id, assignee_rule, payload,
                  decided_by, decided_at, decision_comment, created_at
           FROM kernel_approvals WHERE id = $1 AND tenant_id = $2`,
          [proposal.approvalId, tenantId],
        )
      : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
    proposal.instanceId
      ? queryDb<Record<string, unknown>>(
          `SELECT id, scenario_key, scenario_version, state, outcome, initiator_user_id,
                  org_unit_id, created_at, closed_at
           FROM kernel_instances WHERE id = $1 AND tenant_id = $2`,
          [proposal.instanceId, tenantId],
        )
      : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
    queryDb<Record<string, unknown>>(
      `SELECT seq, action, result, instance_id, payload, created_at
       FROM kernel_audit_events
       WHERE tenant_id = $1 AND payload->>'proposal_id' = $2
       ORDER BY seq ASC LIMIT 100`,
      [tenantId, proposalId],
    ),
  ]);

  return {
    proposal,
    events: events.rows,
    approval: approval.rows[0] ?? null,
    instance: instance.rows[0] ?? null,
    audits: audits.rows,
  };
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  const text = content.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export type ProposalCompleter = typeof chatCompletion;

/**
 * 自然语言 → 结构化提议。
 *
 * 内核只依赖 manifest 的工具清单与 schema，不出现任何行业词。
 * 解析失败明确报错，不猜测、不编造参数。
 * completer 仅用于测试注入（默认走模型网关），生产不传。
 */
export async function extractProposal(input: {
  actor: KernelActor;
  scenarioKey: string;
  message: string;
  model?: string;
  submit?: boolean;
  tool?: string | null;
  parentId?: string | null;
  completer?: ProposalCompleter;
}): Promise<ProposalRecord> {
  const pack = requirePack(input.scenarioKey);
  const tools = (pack.manifest.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description ?? null,
    mode: tool.mode ?? 'read',
    side_effect: tool.side_effect ?? null,
    input_schema: tool.input_schema ?? null,
  }));

  const system = [
    '你是行动提议抽取器。把用户的一句话转换为一个结构化提议。',
    '只输出一个 JSON 对象，不要输出解释或 Markdown。',
    'JSON 字段：intent(一句话说明要做什么)、tool(从给定工具清单中选择，无法确定则为 null)、',
    'params(工具入参对象，必须符合该工具的 input_schema；缺参数就用 null 占位并降低 confidence)、',
    'reasoning(你为什么这样选择)、confidence(0~1 的小数)。',
    '不得编造工具清单之外的工具，不得编造用户没有提供的业务事实。',
    `工具清单：${JSON.stringify(tools)}`,
  ].join('\n');

  const complete = input.completer ?? chatCompletion;
  const result = await complete(
    input.model ?? 'deepseek-chat',
    [
      { role: 'system', content: system },
      { role: 'user', content: input.message },
    ],
    { source: 'other', userId: input.actor.id, teamId: input.actor.teamId ?? undefined },
  );
  if (!result.success || !result.data) {
    throw new KernelError(
      'PROPOSAL_EXTRACTION_FAILED',
      `提议抽取失败：${result.error?.message ?? '模型不可用'}`,
      { details: { error_type: result.error?.type ?? null } },
    );
  }
  const parsed = parseJsonObject(result.data.content);
  if (!parsed) {
    throw new KernelError('PROPOSAL_EXTRACTION_INVALID', '模型输出不是合法 JSON 提议', {
      details: { content: result.data.content.slice(0, 500) },
    });
  }
  const intent = String(parsed.intent ?? '').trim();
  if (!intent) {
    throw new KernelError('PROPOSAL_INVALID', '模型输出缺少 intent');
  }
  const params =
    parsed.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
      ? (parsed.params as Record<string, unknown>)
      : {};
  const tool = input.tool ?? (typeof parsed.tool === 'string' ? parsed.tool : null);

  const created = await createProposal({
    actor: input.actor,
    scenarioKey: input.scenarioKey,
    intent,
    tool,
    params,
    content: {
      message: input.message,
      model: result.data.model,
      confidence: parsed.confidence ?? null,
      raw: result.data.content.slice(0, 4000),
    },
    reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : null,
    parentId: input.parentId ?? null,
    source: 'chat',
  });

  if (input.submit === false) return created;
  const submitted = await submitProposal(input.actor, created.id);
  return arbitrateProposal(input.actor, submitted.id);
}

/** 提供角色白名单，供路由层校验 */
export function isProposalRole(role: string): role is Role {
  return role === 'admin' || role === 'member' || role === 'viewer';
}
