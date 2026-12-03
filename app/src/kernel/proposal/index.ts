import { queryDb } from '@/lib/db';
import { chatCompletion } from '@/lib/litellm';
import type {
  KernelActor,
  ManifestPolicy,
  PolicyArbitration,
  Role,
  ScenarioManifest,
  ScenarioPack,
  ToolValueSchema,
} from '../contracts';
import { KernelError } from '../errors';
import type { KernelErrorCode } from '../errors';
import { createAuditApi, buildDeniedAudit } from '../audit';
import { decideTenantResourceAccess } from '../authz/access';
import { UNTRUSTED_SYSTEM_NOTICE, detectInjection, wrapUntrusted } from '../security';
import { arbitratePolicy, loadPolicyFromDb } from '../policy';
import { findAdmittedPack } from '../registry';
import { resolveScenarioVersion } from '../scenario/versions';
import { createKernelContext, startScenario } from '../runtime';
import { newId, sha256, stableStringify } from '../util';
import { validateProposalInput, collectSchemaErrors } from '../scenario/input-contract';
import { requireQualityGate } from '../quality';
import { mergeProposalContract } from './contract';
import { applyParamsConstraint, planParamsConstraint, stripOptionalNulls } from './output-schema';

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
  approved: ['executing', 'reverted', 'rejected'],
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
  /** 创建提议时该工具声明的契约版本（未声明为 null） */
  toolVersion: string | null;
  params: Record<string, unknown>;
  content: Record<string, unknown>;
  reasoning: string | null;
  digest: string;
  status: ProposalStatus;
  revision: number;
  parentId: string | null;
  policyKey: string | null;
  policyVersion: number | null;
  /** 仲裁时策略正文的内容摘要（执行前比对，防止拿旧结论直接跑） */
  policyDigest: string | null;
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
  tool_version: string | null;
  params: Record<string, unknown>;
  content: Record<string, unknown>;
  reasoning: string | null;
  digest: string;
  status: ProposalStatus;
  revision: number;
  parent_id: string | null;
  policy_key: string | null;
  policy_version: number | null;
  policy_digest: string | null;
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
  tool_version, params, content, reasoning, digest, status, revision, parent_id, policy_key,
  policy_version, policy_digest, policy_decision, arbitration, instance_id, approval_id, last_error,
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
    toolVersion: row.tool_version,
    params: row.params ?? {},
    content: row.content ?? {},
    reasoning: row.reasoning,
    digest: row.digest,
    status: row.status,
    revision: row.revision,
    parentId: row.parent_id,
    policyKey: row.policy_key,
    policyVersion: row.policy_version,
    policyDigest: row.policy_digest,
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

/** 低于该置信度的提议不允许直接放行，强制转人工确认 */
function confidenceThreshold(): number {
  const raw = Number(process.env.PROPOSAL_CONFIDENCE_THRESHOLD ?? 0.6);
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.6;
}

/** 策略正文摘要：执行前比对，内容被改过或灰度切了版本就不能沿用旧仲裁结论 */
export function policyDigestOf(policy: ManifestPolicy): string {
  return sha256(
    stableStringify({
      key: policy.key,
      version: policy.version,
      default: policy.default ?? null,
      applies_when: policy.applies_when ?? null,
      condition: policy.condition ?? null,
      rules: policy.rules ?? [],
      safety_level: policy.safety_level ?? null,
      approver_role: policy.approver_role ?? null,
    }),
  );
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

function requirePack(scenarioKey: string, version?: string | null): ScenarioPack {
  const pack = findAdmittedPack(scenarioKey, version);
  if (!pack) {
    throw new KernelError('PROPOSAL_SCENARIO_UNKNOWN', `场景未准入：${scenarioKey}`, {
      details: { scenarioKey, version: version ?? null },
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
  // 工具契约版本：由准入清单决定，不由模型提供，避免伪造或与注册表脱节
  const toolVersion = tool ? toolOf(manifest, tool).version ?? null : null;

  // 入参契约：指定工具按该工具 schema；未指定按所有写工具并集校验，创建期就拒绝
  const inputErrors = validateProposalInput(manifest, tool, params);
  if (inputErrors.length > 0) {
    throw new KernelError('PROPOSAL_INVALID', `提议入参不符合场景契约：${inputErrors[0]}`, {
      details: { scenarioKey: input.scenarioKey, tool, errors: inputErrors },
    });
  }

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
        tool_version, params, content, reasoning, digest, status, revision, parent_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,'draft',$14,$15)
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
      toolVersion,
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
 * 置信度闸门（纯函数）：低于阈值时不允许直接放行，强制转人工确认。
 * 只降级 allow；require_approval / reject 保持不变。判据与提示文案集中在这里，便于单测。
 */
export function applyConfidenceGate(
  arbitration: PolicyArbitration,
  confidence: number | null,
  threshold: number,
  fallbackApprover: Role = 'admin',
): PolicyArbitration {
  if (arbitration.decision !== 'allow' || confidence === null || confidence >= threshold) {
    return arbitration;
  }
  return {
    ...arbitration,
    decision: 'require_approval',
    approvalRequiredBy: arbitration.approvalRequiredBy ?? fallbackApprover,
    softBlocked: true,
    constraintNote: `模型置信度 ${confidence.toFixed(2)} 低于阈值 ${threshold.toFixed(2)}，转人工确认`,
  };
}

/**
 * 纯求值：选策略 → 三态仲裁 → 置信度降级。
 * 不写库、不建实例、不开审批单，供真仲裁与抽取期的策略预判共用，保证两处口径一致。
 */
async function evaluateArbitration(
  manifest: ScenarioManifest,
  proposal: {
    id: string;
    scenarioKey: string;
    tool: string | null;
    params: Record<string, unknown>;
    intent: string;
    content?: Record<string, unknown>;
  },
  actor: KernelActor,
  tenantId: string,
): Promise<{ policy: ManifestPolicy; arbitration: PolicyArbitration }> {
  const policy = await selectPolicy(manifest, proposal.tool, tenantId);
  const arbitration = await arbitratePolicy(
    policy,
    {
      ...proposal.params,
      actor_id: actor.id,
      actor_role: actor.role,
      tenant_id: tenantId,
      proposal_id: proposal.id,
      intent: proposal.intent,
    },
    {
      tenantId,
      scenarioKey: proposal.scenarioKey,
      instanceId: null,
    },
  );

  // 置信度参与判定：低于阈值不允许直接放行（只对模型抽取的提议生效）
  const confidenceRaw = proposal.content?.confidence;
  const confidence =
    typeof confidenceRaw === 'number' && Number.isFinite(confidenceRaw) ? confidenceRaw : null;
  const gated = applyConfidenceGate(
    arbitration,
    confidence,
    confidenceThreshold(),
    policy.approver_role ?? 'admin',
  );
  return { policy, arbitration: gated };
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
  const { policy, arbitration } = await evaluateArbitration(
    pack.manifest,
    proposal,
    actor,
    tenantId,
  );

  const policyDigest = policyDigestOf(policy);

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
     SET status = $3, policy_key = $4, policy_version = $5, policy_digest = $6,
         policy_decision = $7, arbitration = $8::jsonb, instance_id = COALESCE($9, instance_id),
         approval_id = COALESCE($10, approval_id), arbitrated_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND tenant_id = $2 AND status = 'submitted'
     RETURNING ${COLUMNS}`,
    [
      proposalId,
      tenantId,
      nextStatus,
      policy.key,
      policy.version,
      policyDigest,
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
      policy_digest: policyDigest,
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
      policy_digest: policyDigest,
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
 * 执行前发现契约漂移时的一致性处置：置 rejected + 落事件 + 审计 + 抛错。
 * 策略正文与工具版本共用同一套处置，避免两条路径行为分叉。
 */
async function rejectStaleProposal(input: {
  tenantId: string;
  proposalId: string;
  revision: number;
  actor: KernelActor;
  scenarioKey: string;
  instanceId: string | null;
  reason: string;
  eventType: string;
  code: KernelErrorCode;
  message: string;
  details: Record<string, unknown>;
}): Promise<never> {
  await queryDb(
    `UPDATE kernel_proposals
        SET status = 'rejected', last_error = $3, updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND status = 'approved'`,
    [input.proposalId, input.tenantId, input.reason],
  );
  await appendEvent({
    tenantId: input.tenantId,
    proposalId: input.proposalId,
    revision: input.revision,
    type: input.eventType,
    actor: { id: input.actor.id, role: input.actor.role },
    payload: input.details,
  });
  await createAuditApi({ scenarioKey: input.scenarioKey, tenantId: input.tenantId }).append({
    category: 'denied',
    action: input.eventType,
    actor: { id: input.actor.id, role: input.actor.role },
    resourceType: 'kernel_proposal',
    resourceId: input.proposalId,
    instanceId: input.instanceId,
    result: 'denied',
    payload: { proposal_id: input.proposalId, ...input.details },
  });
  throw new KernelError(input.code, input.message, { details: input.details });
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
  const manifest = pack.manifest;

  // 仲裁结论锁定：策略正文/灰度修订在仲裁后被改过，就不能沿用旧结论执行
  if (proposal.policyDigest) {
    const currentPolicy = await selectPolicy(manifest, proposal.tool, tenantId);
    const currentDigest = policyDigestOf(currentPolicy);
    if (currentDigest !== proposal.policyDigest) {
      await rejectStaleProposal({
        tenantId,
        proposalId,
        revision: proposal.revision,
        actor,
        scenarioKey: proposal.scenarioKey,
        instanceId: proposal.instanceId,
        reason: 'policy_changed',
        eventType: 'proposal.policy_changed',
        code: 'PROPOSAL_POLICY_CHANGED',
        message: '策略正文在仲裁后已变化，旧结论失效；请重新仲裁/报批后再执行',
        details: {
          expected_policy_digest: proposal.policyDigest,
          current_policy_digest: currentDigest,
          policy_key: currentPolicy.key,
          policy_version: currentPolicy.version,
        },
      });
    }
  }

  // 工具契约锁定：提议记录的工具版本必须与当前准入清单一致（含工具已下线）
  if (proposal.tool && proposal.toolVersion) {
    const currentTool = (manifest.tools ?? []).find((item) => item.name === proposal.tool);
    const currentVersion = currentTool?.version ?? null;
    if (currentVersion !== proposal.toolVersion) {
      await rejectStaleProposal({
        tenantId,
        proposalId,
        revision: proposal.revision,
        actor,
        scenarioKey: proposal.scenarioKey,
        instanceId: proposal.instanceId,
        reason: 'tool_changed',
        eventType: 'proposal.tool_changed',
        code: 'PROPOSAL_TOOL_CHANGED',
        message: '工具契约在提议后已变更（或工具已下线），旧提议不能直接执行；请重新提议',
        details: {
          tool: proposal.tool,
          expected_tool_version: proposal.toolVersion,
          current_tool_version: currentVersion,
        },
      });
    }
  }

  // 提案执行前置质量闸门：配置了 gate 的提示词/工具类提案必须先通过回归
  await requireQualityGate({
    tenantId,
    targetType: 'proposal',
    targetKey: proposalId,
    candidateVersion: String(proposal.revision),
    actor,
    scenarioKey: proposal.scenarioKey,
    fallback: { targetType: 'scenario', targetKey: proposal.scenarioKey },
  });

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
  if (!proposal) {
    await createAuditApi({ scenarioKey: 'kernel.proposal', tenantId })
      .append(
        buildDeniedAudit({
          action: 'proposal.view_denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_proposal',
          resourceId: proposalId,
          reason: 'not_found_or_cross_tenant',
        }),
      )
      .catch(() => undefined);
    throw new KernelError('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`);
  }

  const access = decideTenantResourceAccess({
    actor: { id: actor.id, role: actor.role, tenantId },
    resource: { tenantId: proposal.tenantId, ownerUserIds: [proposal.actorId] },
    allowRoles: ['admin'],
  });
  if (access === 'not_found') {
    await createAuditApi({ scenarioKey: 'kernel.proposal', tenantId })
      .append(
        buildDeniedAudit({
          action: 'proposal.view_denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_proposal',
          resourceId: proposalId,
          reason: 'not_found_or_cross_tenant',
        }),
      )
      .catch(() => undefined);
    throw new KernelError('PROPOSAL_NOT_FOUND', `提议不存在：${proposalId}`);
  }
  if (access === 'forbidden') {
    await createAuditApi({ scenarioKey: proposal.scenarioKey, tenantId })
      .append(
        buildDeniedAudit({
          action: 'proposal.view_denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_proposal',
          resourceId: proposalId,
          reason: 'not_owner',
          payload: { owner: proposal.actorId },
        }),
      )
      .catch(() => undefined);
    throw new KernelError('AUTHZ_DENIED', '无权查看该提议', {
      details: { reason: 'not_owner' },
    });
  }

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

const PROPOSAL_ALLOWED_FIELDS = new Set([
  'intent',
  'tool',
  'params',
  'reasoning',
  'confidence',
]);

/**
 * 模型输出的结构校验（JSON Schema 之外再在调用层兜底，错误信息用于重试提示）。
 * extra：场景契约新增的字段（允许出现 + 按其 schema 校验 + 追加必填）。
 */
export interface ProposalExtraFields {
  fields: string[];
  required: string[];
  properties: Record<string, ToolValueSchema>;
}

export function validateProposalShape(
  value: Record<string, unknown>,
  extra?: ProposalExtraFields,
): string[] {
  const allowedExtra = new Set(extra?.fields ?? []);
  const errors: string[] = [];
  for (const key of Object.keys(value)) {
    if (!PROPOSAL_ALLOWED_FIELDS.has(key) && !allowedExtra.has(key)) errors.push(`不允许的字段：${key}`);
  }
  if (typeof value.intent !== 'string' || value.intent.trim() === '') {
    errors.push('intent 必须是字符串且非空');
  }
  if (!(value.tool === null || typeof value.tool === 'string')) {
    errors.push('tool 必须是字符串或 null');
  }
  if (!value.params || typeof value.params !== 'object' || Array.isArray(value.params)) {
    errors.push('params 必须是 JSON 对象');
  }
  if (!(value.reasoning === null || typeof value.reasoning === 'string')) {
    errors.push('reasoning 必须是字符串或 null');
  }
  if (
    typeof value.confidence !== 'number' ||
    !Number.isFinite(value.confidence) ||
    value.confidence < 0 ||
    value.confidence > 1
  ) {
    errors.push('confidence 必须是 0~1 之间的数字');
  }

  if (extra) {
    for (const field of extra.fields) {
      const declared = extra.properties[field];
      const present = Object.prototype.hasOwnProperty.call(value, field) && value[field] !== undefined;
      if (!present) {
        if (extra.required.includes(field)) errors.push(`${field} 缺失（场景契约必填）`);
        continue;
      }
      if (declared) collectSchemaErrors(value[field], declared, `$.${field}`, errors);
    }
  }
  return errors;
}

export type ProposalCompleter = typeof chatCompletion;

/**
 * 自然语言 → 结构化提议。
 *
 * 约束在调用层：请求携带 JSON Schema（json_schema, strict），返回后再做同构校验。
 * 不符合约束时带上具体错误重试 1 次（固定 2 次调用，逐次审计）；仍失败明确报错，
 * 不创建提议。completer 仅用于测试注入。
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
  // 与运行时同一套版本解析：租户级钉选 > 灰度 > 当前稳定版本。
  // 这样灰度中的新版本（可能带新的模型输出契约）能真正作用到提议抽取。
  const routeTenantId = tenantOfActor(input.actor);
  const resolved = await resolveScenarioVersion(input.scenarioKey, routeTenantId).catch(() => null);
  const pack = requirePack(input.scenarioKey, resolved?.version ?? null);
  // 场景版本契约（未配置时回退平台全局契约）：合并后的 schema 与来源摘要
  const contract = mergeProposalContract(pack.manifest);
  if (contract.errors.length > 0) {
    throw new KernelError('MANIFEST_INVALID', `模型输出契约不合法：${contract.errors[0]}`, {
      details: { scenarioKey: input.scenarioKey, errors: contract.errors },
    });
  }
  const mergedProperties = (contract.schema.properties ?? {}) as Record<string, ToolValueSchema>;
  const extra: ProposalExtraFields = {
    fields: contract.extraFields,
    required: ((contract.schema.required ?? []) as string[]).filter(
      (field) => !PROPOSAL_ALLOWED_FIELDS.has(field),
    ),
    properties: Object.fromEntries(contract.extraFields.map((field) => [field, mergedProperties[field]])),
  };
  const tools = (pack.manifest.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description ?? null,
    mode: tool.mode ?? 'read',
    side_effect: tool.side_effect ?? null,
    input_schema: tool.input_schema ?? null,
  }));

  const system = [
    '你是行动提议抽取器。把用户的一句话转换为一个结构化提议。',
    '必须严格符合调用方提供的 JSON Schema：intent / tool / params / reasoning / confidence 全部必填。',
    'tool 只能从给定工具清单中选择，无法确定则为 null；params 必须符合该工具的 input_schema，',
    '缺少的业务事实用 null 占位并降低 confidence，不得编造。',
    `工具清单：${JSON.stringify(tools)}`,
    ...(contract.extraFields.length > 0
      ? [
          `本场景额外要求输出字段：${contract.extraFields.join(', ')}（按调用方 JSON Schema 的类型/枚举输出，缺少必填字段会被拒绝）。`,
        ]
      : []),
  ].join('\n');

  const complete = input.completer ?? chatCompletion;
  const tenantId = input.actor.tenantId ?? input.actor.teamId ?? 't-default';
  const audit = createAuditApi({ scenarioKey: input.scenarioKey, tenantId });

  // 注入防护：高危输入直接拒绝抽取，避免把恶意指令喂给模型
  const injection = detectInjection(input.message);
  if (injection.blocked) {
    await audit.append({
      category: 'denied',
      action: 'proposal.injection_blocked',
      result: 'denied',
      actor: { id: input.actor.id, role: input.actor.role },
      payload: { rules: injection.findings.map((item) => item.rule) },
    }).catch(() => undefined);
    throw new KernelError('PROPOSAL_INVALID', '输入包含疑似提示词注入指令，已拒绝抽取');
  }

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: `${system}\n${UNTRUSTED_SYSTEM_NOTICE}` },
    {
      role: 'user',
      content: wrapUntrusted({
        source: 'user',
        sourceId: input.actor.id,
        content: input.message,
      }),
    },
  ];

  const MAX_ATTEMPTS = 2;
  // params 的生成期约束：已知工具时收敛到该工具 schema；未知工具时用 anyOf 覆盖全部候选
  const paramsConstraint = planParamsConstraint(pack.manifest, input.tool ?? null);
  const responseFormat = applyParamsConstraint(contract.responseFormat, paramsConstraint.schema);

  interface ExtractionOutcome {
    parsed: Record<string, unknown>;
    raw: string;
    model: string | null;
    structured: 'backend_enforced' | 'local_validation' | 'not_requested';
    degradedReason: string | null;
    tool: string | null;
  }

  /** 一轮抽取（含结构不合规重试）；forcedTool 时 params 收敛到该工具的 schema */
  const runExtraction = async (
    baseMessages: typeof messages,
    forcedTool: string | null,
  ): Promise<ExtractionOutcome> => {
    const thread = [...baseMessages];
    const format = forcedTool
      ? applyParamsConstraint(
          contract.responseFormat,
          planParamsConstraint(pack.manifest, forcedTool).schema,
        )
      : responseFormat;

    let lastErrors: string[] = [];
    let lastModel: string | null = null;
    let lastStructured: ExtractionOutcome['structured'] = 'not_requested';
    let lastDegradedReason: string | null = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const result = await complete(input.model ?? 'default-model', thread, {
        source: 'other',
        userId: input.actor.id,
        teamId: input.actor.teamId ?? undefined,
        response_format: format,
      });
      if (!result.success || !result.data) {
        throw new KernelError(
          'PROPOSAL_EXTRACTION_FAILED',
          `提议抽取失败：${result.error?.message ?? '模型不可用'}`,
          { details: { error_type: result.error?.type ?? null, attempts: attempt } },
        );
      }
      lastModel = result.data.model;
      lastStructured = result.structured_output ?? 'not_requested';
      lastDegradedReason = result.degraded_reason ?? null;
      const content = result.data.content;
      const candidate = parseJsonObject(content);
      const toolName =
        forcedTool ??
        input.tool ??
        (candidate && typeof candidate.tool === 'string' ? candidate.tool : null);

      // 生成期用 null 表达“缺省”，这里按工具原始 schema 归约掉非必填字段的 null
      if (
        candidate &&
        candidate.params &&
        typeof candidate.params === 'object' &&
        !Array.isArray(candidate.params)
      ) {
        const tool = (pack.manifest.tools ?? []).find((item) => item.name === toolName);
        if (tool?.input_schema) {
          candidate.params = stripOptionalNulls(tool.input_schema, candidate.params);
        }
      }

      const errors = candidate
        ? validateProposalShape(candidate, extra)
        : ['输出不是单个 JSON 对象'];
      // 工具契约校验提前到抽取期：不合规直接进入重试，而不是抽完才抛错
      if (candidate && errors.length === 0 && toolName) {
        if (!(pack.manifest.tools ?? []).some((item) => item.name === toolName)) {
          errors.push(`工具未在场景中声明：${toolName}`);
        } else if (
          candidate.params &&
          typeof candidate.params === 'object' &&
          !Array.isArray(candidate.params)
        ) {
          errors.push(
            ...validateProposalInput(
              pack.manifest,
              toolName,
              candidate.params as Record<string, unknown>,
            ),
          );
        }
      }

      await audit.append({
        category: 'decision',
        action: 'proposal.extraction_attempt',
        actor: { id: input.actor.id, role: input.actor.role },
        resourceType: 'kernel_proposal',
        payload: {
          attempt,
          max_attempts: MAX_ATTEMPTS,
          ok: errors.length === 0,
          errors,
          model: lastModel,
          output_digest: sha256(content),
          structured_output: lastStructured,
          backend_enforced: lastStructured === 'backend_enforced',
          degraded_reason: lastDegradedReason,
          contract_source: contract.source,
          contract_digest: contract.digest,
          contract_fields: contract.extraFields,
          params_schema: paramsConstraint.mode,
          constrained_tools: paramsConstraint.tools,
          forced_tool: forcedTool,
          scenario_version: pack.manifest.version,
        },
      });

      if (errors.length === 0 && candidate) {
        return {
          parsed: candidate,
          raw: content,
          model: lastModel,
          structured: lastStructured,
          degradedReason: lastDegradedReason,
          tool: toolName,
        };
      }

      lastErrors = errors;
      thread.push({ role: 'assistant', content: content.slice(0, 4000) });
      thread.push({
        role: 'user',
        content: `上次输出不符合结构约束：${errors.join('；')}。请修正后只输出符合 JSON Schema 的单个对象，不要输出解释。`,
      });
    }

    throw new KernelError(
      'PROPOSAL_EXTRACTION_INVALID',
      `模型输出连续 ${MAX_ATTEMPTS} 次不符合结构约束：${lastErrors.join('；')}`,
      { details: { attempts: MAX_ATTEMPTS, errors: lastErrors } },
    );
  };

  /** 只落 draft；提交与仲裁由调用方按策略反馈情况决定 */
  const persistDraft = async (outcome: ExtractionOutcome, parentId: string | null) => {
    // 场景契约新增字段：只留痕，不并入 params（params 仍以工具 input_schema 为准）
    const contractFields = Object.fromEntries(
      contract.extraFields
        .filter((field) => Object.prototype.hasOwnProperty.call(outcome.parsed, field))
        .map((field) => [field, outcome.parsed[field]]),
    );
    return createProposal({
      actor: input.actor,
      scenarioKey: input.scenarioKey,
      intent: String(outcome.parsed.intent ?? '').trim(),
      tool: input.tool ?? outcome.tool,
      params: outcome.parsed.params as Record<string, unknown>,
      content: {
        message: input.message,
        model: outcome.model,
        confidence: outcome.parsed.confidence,
        raw_digest: sha256(JSON.stringify(outcome.parsed)),
        structured_output: outcome.structured,
        backend_enforced: outcome.structured === 'backend_enforced',
        degraded_reason: outcome.degradedReason,
        contract_source: contract.source,
        contract_digest: contract.digest,
        contract_fields: contractFields,
        // 落库前已通过 validateProposalShape + 工具入参契约校验（记录结论用于详情页展示）
        schema_valid: true,
        scenario_version: pack.manifest.version,
      },
      reasoning: typeof outcome.parsed.reasoning === 'string' ? outcome.parsed.reasoning : null,
      parentId,
      source: 'chat',
    });
  };

  const first = await runExtraction(messages, input.tool ?? null);
  const draft = await persistDraft(first, input.parentId ?? null);
  if (input.submit === false) return draft;

  // 策略预判：只求值不落库，避免软拦截时先开审批单、修正后再开一张
  const preview = await evaluateArbitration(
    pack.manifest,
    {
      id: draft.id,
      scenarioKey: draft.scenarioKey,
      tool: draft.tool,
      params: draft.params,
      intent: draft.intent,
      content: draft.content,
    },
    input.actor,
    tenantId,
  );
  const note = preview.arbitration.constraintNote;
  const policyHits = preview.arbitration.hits?.length ?? 0;
  // 只对策略软拦截回喂：硬拒绝不放宽，纯置信度降级（无规则命中）不回喂
  const canFeedback = preview.arbitration.softBlocked && policyHits > 0 && Boolean(note);

  if (!canFeedback) {
    const submitted = await submitProposal(input.actor, draft.id);
    return arbitrateProposal(input.actor, submitted.id);
  }

  await audit.append({
    category: 'decision',
    action: 'proposal.policy_feedback',
    actor: { id: input.actor.id, role: input.actor.role },
    resourceType: 'kernel_proposal',
    resourceId: draft.id,
    payload: {
      proposal_id: draft.id,
      tool: draft.tool,
      constraint_note: note,
      policy_hits: policyHits,
      policy_key: preview.policy.key,
      policy_version: preview.policy.version,
    },
  });

  try {
    const feedbackMessages = [
      ...messages,
      { role: 'assistant' as const, content: first.raw.slice(0, 4000) },
      {
        role: 'user' as const,
        content: `策略闸门软拦截：${note}。${
          draft.tool ? `请保持工具「${draft.tool}」不变，` : '请'
        }仅修正 params 使提议满足约束，重新输出符合 JSON Schema 的单个对象，不要解释。`,
      },
    ];
    const corrected = await runExtraction(feedbackMessages, draft.tool ?? input.tool ?? null);
    const revised = await persistDraft(corrected, draft.id);
    const submitted = await submitProposal(input.actor, revised.id);
    return await arbitrateProposal(input.actor, submitted.id);
  } catch (error) {
    // 修正轮失败不阻塞原始提议：照常提交并仲裁，失败只留痕
    await audit.append({
      category: 'decision',
      action: 'proposal.policy_feedback_failed',
      actor: { id: input.actor.id, role: input.actor.role },
      resourceType: 'kernel_proposal',
      resourceId: draft.id,
      payload: {
        proposal_id: draft.id,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    const submitted = await submitProposal(input.actor, draft.id);
    return arbitrateProposal(input.actor, submitted.id);
  }
}

/** 提供角色白名单，供路由层校验 */
export function isProposalRole(role: string): role is Role {
  return role === 'admin' || role === 'member' || role === 'viewer';
}
