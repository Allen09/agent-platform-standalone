import { queryDb } from '@/lib/db';
import { createApprovalApi } from './approval';
import { createAuditApi } from './audit';
import { createAuthzApi } from './authz';
import { createCacheApi } from './cache';
import {
  type CapabilityName,
  type InstanceRecord,
  type KernelActor,
  type KernelContext,
  type PolicyArbitration,
  type ScenarioManifest,
  type ScenarioPack,
  type ToolApi,
} from './contracts';
import { KernelError } from './errors';
import { createIdentityApi } from './identity';
import { createInstanceApi } from './instances';
import { createJobsApi } from './jobs';
import { createTraceApi } from './observability';
import { createPolicyApi, loadPolicyFromDb } from './policy';
import { arbitratePolicyWithSignals } from './interlock';
import { createQuotaApi } from './quota';
import { createSandboxApi } from './sandbox';
import { createCheckpointApi } from './checkpoints';
import { createToolsApi } from './tools';
import { pickField } from './util';
import { createMeterApi } from './metering';
import { createDatasetApi } from './datasets';
import { DATASET_BUILTIN_TOOLS, createDatasetToolHandlers } from './datasets/tools';
import { isScenarioEnabledForTenant, resolveScenarioVersion } from './scenario/versions';
import { findAdmittedPack } from './registry';
import { sha256, stableStringify } from './util';
import { createCompensationApi } from '@/shapes/c-compensation';
import { executeFlow, resolveFlow } from './flow';
import { invokeHandler } from './invoke';
import { runSafeRevert } from './safe-revert';
import { acquireInstanceSlot } from './concurrency';

export { invokeHandler } from './invoke';

/** 上下文里随流程推进而变化的引用（实例创建前后、运行恢复前后） */
export interface KernelRefs {
  instanceId: string | null;
  runId: string | null;
  orgUnitId: string | null;
  /** 灰度分流用的稳定标识（同一实例/请求永远落在同一版本） */
  routingKey?: string | null;
}

function guardCapability<T extends object>(
  capability: CapabilityName,
  declared: Set<CapabilityName>,
  scenarioKey: string,
  impl: T,
): T {
  return new Proxy(impl, {
    get(target, prop, receiver) {
      if (!declared.has(capability)) {
        throw new KernelError(
          'CAPABILITY_NOT_DECLARED',
          `场景 ${scenarioKey} 未声明能力 ${capability}，不能调用`,
          { details: { capability, scenarioKey } },
        );
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * 签发能力令牌。
 *
 * 场景拿到的 `ctx` 是「声明了什么才能用什么」的受限视图：
 * 未声明的能力在被访问的瞬间就抛 CAPABILITY_NOT_DECLARED，而不是静默返回 undefined。
 */
export async function createKernelContext(args: {
  pack: ScenarioPack;
  actor: KernelActor;
  refs?: Partial<KernelRefs>;
  /** 恢复已有实例时显式指定版本，避免重复分流导致版本漂移 */
  version?: string | null;
}): Promise<{ ctx: KernelContext; refs: KernelRefs }> {
  const { pack, actor } = args;
  const manifest = pack.manifest;

  const status = await queryDb<{ enabled: boolean; status: string }>(
    `SELECT enabled, status FROM kernel_scenario_registry WHERE scenario_key = $1 LIMIT 1`,
    [manifest.key],
  );
  const row = status.rows[0];
  if (!row) {
    throw new KernelError('SCENARIO_NOT_ADMITTED', `场景未准入：${manifest.key}`);
  }
  if (!row.enabled || row.status !== 'active') {
    throw new KernelError('SCENARIO_DISABLED', `场景已停用：${manifest.key}`, {
      details: { scenarioKey: manifest.key, status: row.status },
    });
  }

  const refs: KernelRefs = {
    instanceId: args.refs?.instanceId ?? null,
    runId: args.refs?.runId ?? null,
    orgUnitId: args.refs?.orgUnitId ?? null,
    routingKey: args.refs?.routingKey ?? null,
  };
  const declared = new Set<CapabilityName>(manifest.capabilities);
  const tenantId = actor.tenantId ?? actor.teamId ?? 't-default';

  const identity = createIdentityApi();
  const audit = createAuditApi({ scenarioKey: manifest.key, tenantId });

  // ---------- 租户级场景开关（平台目录共享，开关按租户独立） ----------
  if (!(await isScenarioEnabledForTenant(manifest.key, tenantId))) {
    try {
      await audit.append({
        category: 'denied',
        action: 'scenario.tenant_disabled',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_scenario',
        resourceId: manifest.key,
        instanceId: refs.instanceId,
        result: 'denied',
        payload: { tenant_id: tenantId, scenario_key: manifest.key, reason: 'tenant_switch_off' },
      });
    } catch {
      // 审计失败不覆盖拒绝结论
    }
    throw new KernelError('SCENARIO_TENANT_DISABLED', `当前租户未启用场景：${manifest.key}`, {
      details: { scenarioKey: manifest.key, tenantId },
    });
  }

  // ---------- 版本闸门：实际执行版本必须已批准且已加载 ----------
  // 新实例按「租户 + 稳定 routingKey」分流；恢复已有实例时由调用方显式传 version，
  // 避免审批重放时重新分桶导致实例跨版本执行。
  if (args.version) {
    if (args.version !== manifest.version) {
      throw new KernelError(
        'SCENARIO_VERSION_NOT_LOADED',
        `实例版本 ${args.version} 与已加载版本 ${manifest.version} 不一致`,
        { details: { scenarioKey: manifest.key, expected: args.version, loaded: manifest.version } },
      );
    }
    const approved = await queryDb<{ status: string; enabled: boolean }>(
      `SELECT status, enabled FROM kernel_scenario_versions
       WHERE scenario_key = $1 AND version = $2 LIMIT 1`,
      [manifest.key, manifest.version],
    );
    const row = approved.rows[0];
    if (!row || row.status !== 'approved' || !row.enabled) {
      throw new KernelError('SCENARIO_VERSION_NOT_APPROVED', `实例版本已不可用：${manifest.version}`, {
        details: { scenarioKey: manifest.key, version: manifest.version, status: row?.status ?? null },
      });
    }
  } else {
    const resolved = await resolveScenarioVersion(manifest.key, tenantId, {
      routingKey: refs.routingKey ?? (refs.instanceId ? `instance:${refs.instanceId}` : null),
    });
    if (!resolved) {
      throw new KernelError('SCENARIO_VERSION_NOT_APPROVED', `场景没有已批准的当前版本：${manifest.key}`, {
        details: { scenarioKey: manifest.key, tenantId },
      });
    }
    if (resolved.version !== manifest.version) {
      try {
        await audit.append({
          category: 'denied',
          action: 'scenario.version_not_loaded',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_scenario',
          resourceId: manifest.key,
          instanceId: refs.instanceId,
          result: 'denied',
          payload: {
            tenant_id: tenantId,
            scenario_key: manifest.key,
            resolved_version: resolved.version,
            loaded_version: manifest.version,
            source: resolved.source,
            bucket: resolved.bucket ?? null,
            gray_percent: resolved.grayPercent ?? null,
            routing_key: refs.routingKey ?? null,
          },
        });
      } catch {
        // 审计失败不覆盖拒绝结论
      }
      throw new KernelError(
        'SCENARIO_VERSION_NOT_LOADED',
        `租户解析到版本 ${resolved.version}，但本进程只加载了 ${manifest.version}，拒绝跨版本执行`,
        {
          details: {
            scenarioKey: manifest.key,
            tenantId,
            resolvedVersion: resolved.version,
            loadedVersion: manifest.version,
            source: resolved.source,
          },
        },
      );
    }
  }

  const jobs = createJobsApi(tenantId);
  const checkpoints = createCheckpointApi({
    scenarioKey: manifest.key,
    tenantId,
    instanceId: () => refs.instanceId,
  });
  // 沙箱的 preflight 与工具出口是同一实现：这里用延迟引用打破「tools 依赖 ctx、sandbox 依赖 tools」的循环
  let toolsRef: ToolApi | null = null;
  const sandbox = createSandboxApi(
    (tool, params) => {
      if (!toolsRef) {
        throw new KernelError('PREFLIGHT_FAILED', '预演能力尚未绑定工具出口', {
          details: { scenarioKey: manifest.key, tool },
        });
      }
      return toolsRef.preflight(tool, params);
    },
    {
      // 资源超限 / worker 崩溃 / 硬超时 / 降级统一落内核审计；审计失败不阻断沙箱结论
      audit: async (event) => {
        try {
          await audit.append({
            category: 'error',
            action: event.action,
            resourceType: 'sandbox',
            result: 'failure',
            payload: { tenant_id: tenantId, scenario_key: manifest.key, ...event.detail },
          });
        } catch {
          // ignore
        }
      },
    },
  );
  const instances = createInstanceApi({ manifest, audit, tenantId });
  const approval = createApprovalApi({ scenarioKey: manifest.key, audit, identity, jobs, tenantId });
  const authz = createAuthzApi({ scenarioKey: manifest.key, manifest, actor, tenantId, identity });
  const policy = createPolicyApi({ scenarioKey: manifest.key, manifest, tenantId });
  const quota = createQuotaApi({
    scenarioKey: manifest.key,
    actor,
    tenantId,
    getOrgUnitId: () => refs.orgUnitId,
    getInstanceId: () => refs.instanceId,
  });
  const cache = createCacheApi({
    scenarioKey: manifest.key,
    tenantId,
    authzScope: () => `${actor.role}|org:${refs.orgUnitId ?? actor.teamId ?? '-'}`,
  });
  const trace = createTraceApi({
    scenarioKey: manifest.key,
    tenantId,
    getInstanceId: () => refs.instanceId,
    getRunId: () => refs.runId,
  });

  // 统一计量账本：工具出口与形态 runner 都走这里，场景不各自计数
  const meter = createMeterApi({
    tenantId,
    scenarioKey: manifest.key,
    getInstanceId: () => refs.instanceId,
  });

  const getOrgUnits = async (): Promise<string[]> => {
    const primary = await identity.primaryOrgOf(actor.id);
    const root = refs.orgUnitId ?? actor.teamId ?? null;
    const units = root ? await identity.orgSubtree(root) : [];
    if (primary && !units.includes(primary)) units.unshift(primary);
    return units;
  };

  const datasets = createDatasetApi({
    tenantId,
    scenarioKey: manifest.key,
    actor,
    capabilities: manifest.capabilities,
    bindings: manifest.datasets ?? [],
    audit,
    quota,
    meter,
    getInstanceId: () => refs.instanceId,
    getRunId: () => refs.runId,
    getOrgUnits,
  });

  // 工具处理器需要回指 ctx（场景工具可能调用 authz/quota/cache），
  // 但 ctx 又在下面才组装完成，因此用延迟引用打破循环。
  let ctxRef: KernelContext | null = null;
  const tools = createToolsApi({
    scenarioKey: manifest.key,
    manifest,
    handlers: pack.tools ?? {},
    readbacks: pack.readbacks ?? {},
    preflights: pack.preflights ?? {},
    builtins: (manifest.datasets ?? []).length > 0 ? DATASET_BUILTIN_TOOLS : [],
    builtinHandlers:
      (manifest.datasets ?? []).length > 0 ? createDatasetToolHandlers() : {},
    audit,
    getCtx: () => {
      if (!ctxRef) {
        throw new KernelError('TOOL_NOT_AUTHORIZED', '工具能力尚未绑定上下文', {
          details: { scenarioKey: manifest.key },
        });
      }
      return ctxRef;
    },
  });
  toolsRef = tools;

  const compensation = createCompensationApi({
    scenarioKey: manifest.key,
    tenantId,
    actor,
    instanceId: () => refs.instanceId,
    audit,
    approval,
    steps: manifest.shapes ?? [],
    handlers: pack.compensations ?? {},
    getCtx: () => {
      if (!ctxRef) {
        throw new KernelError('COMPENSATION_FAILED', '补偿能力尚未绑定上下文', {
          details: { scenarioKey: manifest.key },
        });
      }
      return ctxRef;
    },
  });

  const ctx: KernelContext = {
    scenarioKey: manifest.key,
    tenantId,
    actor,
    get instanceId() {
      return refs.instanceId;
    },
    get runId() {
      return refs.runId;
    },
    identity,
    authz: guardCapability('authz', declared, manifest.key, authz),
    policy: guardCapability('policy', declared, manifest.key, policy),
    audit: guardCapability('audit', declared, manifest.key, audit),
    jobs: guardCapability('jobs', declared, manifest.key, jobs),
    approval: guardCapability('approval', declared, manifest.key, approval),
    instances: guardCapability('instances', declared, manifest.key, instances),
    sandbox: guardCapability('sandbox', declared, manifest.key, sandbox),
    quota: guardCapability('quota', declared, manifest.key, quota),
    meter,
    cache: guardCapability('cache', declared, manifest.key, cache),
    trace: guardCapability('trace', declared, manifest.key, trace),
    tools: guardCapability('tools', declared, manifest.key, tools),
    compensation: guardCapability('compensation', declared, manifest.key, compensation),
    datasets: guardCapability('datasets', declared, manifest.key, datasets),
    checkpoints,
  };
  // identity 是所有形态的共同底座，不单独设令牌闸门（manifest 校验已强制声明）
  ctxRef = ctx;

  return { ctx, refs };
}

export interface StartScenarioResult {
  instanceId: string;
  state: string;
  result: unknown;
  refs: KernelRefs;
  /** 启动闸门的仲裁结果（未声明 gate 的历史版本为 null） */
  gate?: PolicyArbitration | null;
}

/**
 * 场景启动闸门：在实例创建之前强制求值，场景没有「是否调用策略」的选择权。
 *
 * 返回 null 表示该版本未声明 gate（仅历史已批准版本会出现）。
 */
async function evaluateStartGate(input: {
  manifest: ScenarioManifest;
  actor: KernelActor;
  tenantId: string;
  payload: Record<string, unknown>;
}): Promise<PolicyArbitration | null> {
  const gate = input.manifest.gate;
  if (!gate) return null;

  const declaredPolicy = (input.manifest.policies ?? []).find((p) => p.key === gate.policy);
  if (!declaredPolicy) {
    throw new KernelError('POLICY_NOT_FOUND', `启动闸门策略未声明：${gate.policy}`, {
      details: { scenarioKey: input.manifest.key, policyKey: gate.policy },
    });
  }
  if (declaredPolicy.version !== gate.version) {
    throw new KernelError(
      'POLICY_VERSION_UNPINNED',
      `启动闸门策略版本不匹配：${gate.policy}@${gate.version}（当前 ${declaredPolicy.version}）`,
      { details: { scenarioKey: input.manifest.key, requested: gate.version, current: declaredPolicy.version } },
    );
  }
  // 规则正文以策略库为准（只改阈值不用发新版场景包）；库里没有时回退 manifest 内联声明。
  const dbPolicy = await loadPolicyFromDb({
    key: gate.policy,
    version: gate.version,
    tenantId: input.tenantId,
    scenarioKey: input.manifest.key,
  });
  const policy = dbPolicy ?? declaredPolicy;

  const baseInput = {
    ...input.payload,
    actor_id: input.actor.id,
    actor_role: input.actor.role,
    tenant_id: input.tenantId,
  };
  const context = {
    tenantId: input.tenantId,
    scenarioKey: input.manifest.key,
    instanceId: null,
  };

  // 批量/事件形态的闸门输入是外层包装（items/events），业务字段在每个条目的 input/payload 里。
  // 当策略字段在外层缺失时，按条目逐个求值并取最严结论，避免把“外层没有字段”误判成整批拒绝。
  const appliesField = policy.applies_when?.field;
  const outerMissing = appliesField ? pickField(baseInput, appliesField) === undefined : false;
  let unitInputs: Record<string, unknown>[] | null = null;
  if (outerMissing) {
    if (Array.isArray(input.payload.items)) {
      unitInputs = input.payload.items.map((item) =>
        item && typeof item === 'object' && 'input' in item
          ? ((item as { input?: Record<string, unknown> }).input ?? {})
          : (item as Record<string, unknown>),
      );
    } else if (Array.isArray(input.payload.events)) {
      unitInputs = input.payload.events.map((event) =>
        event && typeof event === 'object' && 'payload' in event
          ? ((event as { payload?: Record<string, unknown> }).payload ?? {})
          : (event as Record<string, unknown>),
      );
    }
  }

  const rank = { allow: 0, require_approval: 1, reject: 2 } as const;
  let arbitration: PolicyArbitration;
  if (unitInputs && unitInputs.length > 0) {
    const unitArbitrations = await Promise.all(
      unitInputs.map((unit) =>
        arbitratePolicyWithSignals(policy, { ...unit, ...baseInput }, context, {
          actorId: input.actor.id,
        }),
      ),
    );
    arbitration = unitArbitrations.reduce((worst, current) =>
      rank[current.decision] > rank[worst.decision] ? current : worst,
    );
  } else {
    arbitration = await arbitratePolicyWithSignals(policy, baseInput, context, {
      actorId: input.actor.id,
    });
  }

  try {
    const audit = createAuditApi({ scenarioKey: input.manifest.key, tenantId: input.tenantId });
    await audit.append({
      category: arbitration.decision === 'allow' ? 'decision' : 'denied',
      action: 'policy.gated',
      actor: { id: input.actor.id, role: input.actor.role },
      resourceType: 'kernel_scenario',
      resourceId: input.manifest.key,
      result: arbitration.decision === 'allow' ? 'success' : 'denied',
      payload: {
        gate: 'scenario_start',
        scenario_key: input.manifest.key,
        scenario_version: input.manifest.version,
        policy_key: policy.key,
        policy_version: policy.version,
        policy_source: dbPolicy ? 'library' : 'manifest',
        decision: arbitration.decision,
        safety_level: arbitration.safetyLevel,
        approval_required_by: arbitration.approvalRequiredBy,
        soft_blocked: arbitration.softBlocked,
        constraint_note: arbitration.constraintNote,
        hits: arbitration.hits,
        input_digest: arbitration.inputDigest,
      },
    });
  } catch (err) {
    // 审计故障不改变闸门结论，但必须在进程日志留痕
    console.warn(
      '[kernel/runtime] gate audit failed:',
      err instanceof Error ? err.message : String(err),
    );
  }

  return arbitration;
}

/**
 * 通用场景启动：建实例 → 按 manifest 声明选择流程 → 内核调度形态 runner。
 *
 * 流程选择完全由 `manifest.flows[].when` 声明驱动，场景入口不再自己按 mode 分支；
 * 未声明 flows 的旧场景回退到 `manifest.entry`（兼容位）。
 */
export async function startScenario(
  pack: ScenarioPack,
  actor: KernelActor,
  input: Record<string, unknown>,
  opts?: {
    /** 复用提议阶段预创建的实例（审批与实例对齐，避免二次建单） */
    instanceId?: string | null;
    /** 已通过审批的闸门放行凭据：校验通过后跳过启动闸门求值 */
    gateApprovalId?: string | null;
    /**
     * 运行时包覆盖（画布工作流按图动态生成 manifest）：
     * 必须与准入场景同 key、同版本；只替换本次执行的 manifest/处理器，
     * 准入、版本闸门、租户隔离与并发闸门仍走内核既有路径。
     */
    packOverride?: ScenarioPack | null;
    /**
     * 分离执行：创建实例后立即返回，流程在后台推进。
     * 用于画布运行这类「先拿 run_id 订阅进度」的入口。
     */
    detached?: boolean;
    /** 分离执行的收敛回调（画布映射表用它回写终态） */
    onSettled?: (
      status: 'succeeded' | 'failed' | 'running',
      detail: { result?: unknown; error?: string },
    ) => Promise<void> | void;
  },
): Promise<StartScenarioResult> {
  const scenarioKey = pack.manifest.key;
  const tenantId = actor.tenantId ?? actor.teamId ?? 't-default';

  // 稳定分流的标识：优先用请求显式携带的 routing_key，其次用「发起人 + 请求体」的稳定摘要。
  // 同一个请求重试会发生成同样的桶，不会因为随机数而跨版本。
  const explicitRoutingKey =
    typeof input.routing_key === 'string' && input.routing_key.trim()
      ? input.routing_key.trim()
      : null;
  const routingKey =
    explicitRoutingKey ?? `request:${actor.id}:${hashPayload(input)}`;

  const resolved = await resolveScenarioVersion(scenarioKey, tenantId, { routingKey });
  if (!resolved) {
    throw new KernelError('SCENARIO_VERSION_NOT_APPROVED', `场景没有已批准的当前版本：${scenarioKey}`, {
      details: { scenarioKey, tenantId },
    });
  }
  const targetPack = findAdmittedPack(scenarioKey, resolved.version);
  if (!targetPack) {
    throw new KernelError(
      'SCENARIO_VERSION_NOT_LOADED',
      `租户解析到版本 ${resolved.version}，但该版本未加载：${scenarioKey}`,
      { details: { scenarioKey, tenantId, resolvedVersion: resolved.version, source: resolved.source } },
    );
  }

  // 画布运行时包：只允许同 key 同版本的覆盖，避免绕过准入/版本闸门。
  let effectivePack = targetPack;
  if (opts?.packOverride) {
    const override = opts.packOverride;
    if (override.manifest.key !== scenarioKey || override.manifest.version !== targetPack.manifest.version) {
      throw new KernelError(
        'SCENARIO_VERSION_NOT_LOADED',
        '运行时包与准入场景不一致（key/version 必须相同）',
        {
          details: {
            scenarioKey,
            expectedVersion: targetPack.manifest.version,
            overrideKey: override.manifest.key,
            overrideVersion: override.manifest.version,
          },
        },
      );
    }
    effectivePack = override;
  }

  const { ctx, refs } = await createKernelContext({
    pack: effectivePack,
    actor,
    refs: { routingKey },
  });

  // ---------- 启动闸门：实例创建前强制求值 ----------
  // 提议通道已通过审批的场景，凭 approved 审批单放行（审批单必须属于该实例且同租户）。
  let gateDecision: PolicyArbitration | null = null;
  if (opts?.gateApprovalId) {
    const approval = await queryDb<{ status: string; instance_id: string }>(
      `SELECT status, instance_id FROM kernel_approvals
       WHERE id = $1 AND tenant_id = $2 AND scenario_key = $3 LIMIT 1`,
      [opts.gateApprovalId, tenantId, scenarioKey],
    );
    const row = approval.rows[0];
    if (!row || row.status !== 'approved' || (opts.instanceId && row.instance_id !== opts.instanceId)) {
      throw new KernelError('POLICY_APPROVAL_REQUIRED', '启动闸门审批凭据无效或未通过', {
        details: { gate: 'scenario_start', approvalId: opts.gateApprovalId },
      });
    }
  } else {
    gateDecision = await evaluateStartGate({
      manifest: effectivePack.manifest,
      actor,
      tenantId,
      payload: input,
    });
    if (gateDecision?.decision === 'require_approval') {
      throw new KernelError(
        'POLICY_APPROVAL_REQUIRED',
        gateDecision.constraintNote ?? '场景启动需要人工确认后才能执行',
        {
          details: {
            gate: 'scenario_start',
            scenarioKey,
            arbitration: gateDecision,
            approvalRequiredBy: gateDecision.approvalRequiredBy,
          },
        },
      );
    }
  }

  let instance: InstanceRecord;
  let orgUnitId: string | null;
  const createdHere = !opts?.instanceId;
  if (opts?.instanceId) {
    const existing = await ctx.instances.get(opts.instanceId);
    if (!existing) {
      throw new KernelError('INSTANCE_NOT_FOUND', `实例不存在：${opts.instanceId}`);
    }
    if (existing.scenarioKey !== scenarioKey) {
      throw new KernelError('INSTANCE_NOT_FOUND', '实例不属于当前场景');
    }
    if (existing.outcome && existing.outcome !== 'running') {
      throw new KernelError('STATE_INVALID', `实例已结束，不能复用：${existing.outcome}`);
    }
    instance = existing;
    orgUnitId = existing.orgUnitId;
  } else {
    orgUnitId = await ctx.identity.primaryOrgOf(actor.id);
    instance = await ctx.instances.create({ payload: input, actor, orgUnitId });
  }
  refs.instanceId = instance.id;
  refs.orgUnitId = orgUnitId;
  // 形态 A 的图执行与人类审批恢复都以该 runId 为 key（不再落旧 workflow_runs）
  refs.runId = `krun_${instance.id}`;

  // ---------- 并发闸门：按租户 + 场景限制同时运行的实例数 ----------
  // 超限快速拒绝（429），不排队；与业务计量配额完全分离。
  try {
    await acquireInstanceSlot({
      tenantId,
      scenarioKey,
      instanceId: instance.id,
      actor: { id: actor.id, role: actor.role },
    });
  } catch (err) {
    // 本次新建的实例没有产生任何外部副作用，直接关单释放现场；
    // 复用已有实例（提议通道）时保持原状，便于并发下降后重试。
    if (createdHere) {
      await ctx.instances.close(instance.id, 'failed').catch(() => undefined);
    }
    throw err;
  }

  // 拒绝：实例进入声明好的 gate.on_reject 状态并关单，入口处理器不执行。
  if (gateDecision?.decision === 'reject') {
    const onReject = effectivePack.manifest.gate?.on_reject ?? instance.state;
    if (onReject !== instance.state) {
      try {
        await ctx.instances.transition(instance.id, onReject, {
          actor,
          reason: 'policy_gate_rejected',
          event: 'gate_reject',
        });
      } catch (transitionErr) {
        // 场景没声明 gate_reject 转换时不能把实例留在 running：记审计后仍然关单。
        await ctx.audit
          .append({
            category: 'error',
            action: 'instance.gate_reject_transition_failed',
            actor: { id: actor.id, role: actor.role },
            resourceType: 'kernel_instance',
            resourceId: instance.id,
            instanceId: instance.id,
            result: 'failure',
            payload: {
              target_state: onReject,
              error: transitionErr instanceof Error ? transitionErr.message : String(transitionErr),
            },
          })
          .catch(() => undefined);
      }
    }
    await ctx.instances.close(instance.id, 'failed');
    const latest = (await ctx.instances.get(instance.id)) ?? instance;
    return {
      instanceId: instance.id,
      state: latest.state,
      result: { status: 'rejected', policy: gateDecision },
      refs,
      gate: gateDecision,
    };
  }

  const runFlow = async (): Promise<unknown> => {
    const flow = resolveFlow(effectivePack.manifest, input);
    try {
      return flow
        ? (await executeFlow({ ctx, pack: effectivePack, flow, input })).result
        : await invokeHandler(ctx, effectivePack, effectivePack.manifest.entry, input);
    } catch (err) {
      // 兜底：prepare / 流程级 handler 抛出的失败也要按声明回到安全值。
      // 与 executeFlow 内的步骤级触发共用 (instance_id, target) 唯一键，不会重复执行。
      await runSafeRevert({
        ctx,
        pack: effectivePack,
        flowKey: flow?.key ?? 'entry',
        stepId: null,
        trigger: 'failed',
        reason: err instanceof Error ? err.message : String(err),
        input,
      }).catch((revertErr) => {
        console.warn(
          '[kernel/runtime] safe revert failed:',
          revertErr instanceof Error ? revertErr.message : String(revertErr),
        );
      });
      throw err;
    }
  };

  // 分离执行：实例已建、槽位已占、闸门已过；流程交给后台，入口立即拿到 runId。
  if (opts?.detached) {
    setImmediate(() => {
      runFlow()
        .then(async (result) => {
          const status = isPlainRecord(result) ? result.status : undefined;
          // 等待审批 / 等待外部事件：保持实例未关闭，由审批或恢复路径收敛
          if (status === 'waiting_approval' || status === 'waiting_human' || status === 'waiting') {
            await opts.onSettled?.('running', { result });
            return;
          }
          const outcome = terminalOutcomeOf(result) ?? 'succeeded';
          const settled = await settleInstanceOutcome(
            ctx,
            instance.id,
            result,
            effectivePack.manifest.terminal_states ?? [],
          );
          const finalOutcome = settled?.outcome ?? outcome;
          await opts.onSettled?.(finalOutcome === 'failed' ? 'failed' : 'succeeded', {
            result,
            error: isPlainRecord(result) && typeof result.error === 'string' ? result.error : undefined,
          });
        })
        .catch(async (err) => {
          try {
            await ctx.instances.close(instance.id, 'failed');
          } catch {
            // 关闭失败不覆盖原始错误
          }
          console.error('[kernel/runtime] detached scenario failed:', err);
          await opts.onSettled?.('failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    });
    return {
      instanceId: instance.id,
      state: instance.state,
      result: { status: 'running', run_id: refs.runId },
      refs,
      gate: gateDecision,
    };
  }

  try {
    const result = await runFlow();
    // 同步路径同样要收敛终态：流程跑完但实例还停在 running 是历史缺陷。
    await settleInstanceOutcome(ctx, instance.id, result, effectivePack.manifest.terminal_states ?? []);
    const latest = (await ctx.instances.get(instance.id)) ?? instance;
    return { instanceId: instance.id, state: latest.state, result, refs, gate: gateDecision };
  } catch (err) {
    // 入口失败：实例落到 failed，保留现场供排查（不让实例永远停在 running）
    try {
      await ctx.instances.close(instance.id, 'failed');
    } catch {
      // 关闭失败不覆盖原始错误
    }
    throw err;
  }
}

/** 请求体摘要（只用于分流稳定性，不参与业务判定） */
function hashPayload(input: Record<string, unknown>): string {
  const { routing_key: _ignored, ...rest } = input;
  return sha256(stableStringify(rest));
}

export interface ResumeScenarioResult {
  instanceId: string;
  state: string;
  result: unknown;
  action: 'continued' | 'handled' | 'already_completed' | 'already_closed';
  resumedFrom: {
    runId: string;
    flowKey: string;
    stepIndex: number;
    stepId: string | null;
  } | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 仍在进行中的状态：这些结果不能关单，后续由审批 / 恢复 / 事件路径收敛 */
const IN_FLIGHT_STATUSES = new Set(['waiting', 'waiting_approval', 'waiting_human', 'running', 'accepted', 'pending']);

/**
 * 把流程结果映射为实例终态 outcome。
 * 返回 null 表示「还没结束」（等待人工 / 等待事件 / 未见明确终态），应保持实例未关闭。
 */
export function terminalOutcomeOf(result: unknown): 'succeeded' | 'failed' | 'cancelled' | null {
  const status = isPlainRecord(result) && typeof result.status === 'string' ? result.status : null;
  if (!status) return null;
  if (IN_FLIGHT_STATUSES.has(status)) return null;
  if (status === 'failed' || status === 'rejected' || status === 'compensation_failed') return 'failed';
  if (status === 'cancelled' || status === 'canceled') return 'cancelled';
  return 'succeeded';
}

/**
 * 流程结束后统一收敛实例终态。
 *
 * 幂等：`instances.close` 内部用 CAS（outcome 仍为 running 才写），
 * 重复调用或并发调用都不会覆盖已经写入的终态。
 */
export async function settleInstanceOutcome(
  ctx: KernelContext,
  instanceId: string,
  result: unknown,
  terminalStates: string[] = [],
): Promise<InstanceRecord | null> {
  let outcome: 'succeeded' | 'failed' | 'cancelled' | 'compensated' | null = terminalOutcomeOf(result);
  if (!outcome && terminalStates.length > 0) {
    // 结果里没有显式终态（例如形态 C 的补偿结果用 outcome 字段描述）：
    // 只有实例确实落在场景声明的终态时才收敛，避免把等待中的实例误关。
    const latest = await ctx.instances.get(instanceId).catch(() => null);
    if (latest && !latest.closedAt && terminalStates.includes(latest.state)) {
      outcome = outcomeForTerminalState(latest.state);
    }
  }
  if (!outcome) return null;
  try {
    return await ctx.instances.close(instanceId, outcome);
  } catch (err) {
    console.warn(
      '[kernel/runtime] settle instance outcome failed:',
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/** 由场景声明的终态名推导 outcome（只用于「实例已在终态但没关单」的收尾） */
function outcomeForTerminalState(
  state: string,
): 'succeeded' | 'failed' | 'cancelled' | 'compensated' {
  if (state === 'failed' || state === 'rejected') return 'failed';
  if (state === 'cancelled') return 'cancelled';
  if (state === 'compensated') return 'compensated';
  return 'succeeded';
}

/**
 * 断点续跑（人工恢复 / 进程重启后继续）。
 *
 * 顺序：
 *   1. 只允许恢复同一租户、同一场景、同一版本、未关闭的实例；
 *   2. 读取 checkpoint；已完成的断点直接返回，不重跑；
 *   3. 流程声明了 resume 处理器时先交给场景：由场景查询真实状态后决定「继续」还是「补偿」；
 *      返回 `{ action: 'continue' }` 才继续，其他结果视为恢复已处理完（内核不写业务分支）；
 *   4. 继续时从 checkpoint.stepIndex 开始，已完成步骤不重跑，cursor 原样还原。
 */
export async function resumeScenario(
  pack: ScenarioPack,
  instanceId: string,
  actor: KernelActor,
  input?: Record<string, unknown>,
): Promise<ResumeScenarioResult> {
  const scenarioKey = pack.manifest.key;
  const { ctx } = await createKernelContext({
    pack,
    actor,
    refs: { instanceId, runId: `krun_${instanceId}`, routingKey: `instance:${instanceId}` },
    version: pack.manifest.version,
  });

  const instance = await ctx.instances.get(instanceId);
  if (!instance || instance.scenarioKey !== scenarioKey) {
    throw new KernelError('INSTANCE_NOT_FOUND', `实例不存在：${instanceId}`, {
      details: { scenarioKey, instanceId },
    });
  }
  if (instance.scenarioVersion !== pack.manifest.version) {
    throw new KernelError('SCENARIO_VERSION_NOT_LOADED', '实例版本与当前加载版本不一致，拒绝跨版本恢复', {
      details: { scenarioKey, instanceVersion: instance.scenarioVersion, loaded: pack.manifest.version },
    });
  }
  if (instance.closedAt) {
    return {
      instanceId,
      state: instance.state,
      result: { status: 'already_closed', outcome: instance.outcome },
      action: 'already_closed',
      resumedFrom: null,
    };
  }

  const checkpoint = await ctx.checkpoints.get();
  if (!checkpoint) {
    throw new KernelError('CHECKPOINT_NOT_FOUND', '实例没有可恢复的断点', {
      details: { scenarioKey, instanceId },
    });
  }

  const flow = (pack.manifest.flows ?? []).find((item) => item.key === checkpoint.flowKey);
  if (!flow) {
    throw new KernelError('FLOW_COMPOSITION_INVALID', `断点引用的流程不存在：${checkpoint.flowKey}`, {
      details: { scenarioKey, instanceId, flowKey: checkpoint.flowKey },
    });
  }

  await ctx.audit.append({
    category: 'manual_intervention',
    action: 'checkpoint.resumed',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_checkpoint',
    resourceId: checkpoint.id,
    instanceId,
    payload: {
      scenario_key: scenarioKey,
      run_id: checkpoint.runId,
      flow_key: checkpoint.flowKey,
      step_index: checkpoint.stepIndex,
      step_id: checkpoint.stepId,
      side_effects: checkpoint.sideEffects,
      request: input ?? null,
    },
  });

  if (flow.resume) {
    const decided = await invokeHandler(ctx, pack, flow.resume, {
      checkpoint,
      instance,
      request: input ?? {},
    });
    if (!isPlainRecord(decided) || decided.action !== 'continue') {
      await settleInstanceOutcome(ctx, instanceId, decided, pack.manifest.terminal_states ?? []);
      const latest = (await ctx.instances.get(instanceId)) ?? instance;
      return {
        instanceId,
        state: latest.state,
        result: decided,
        action: 'handled',
        resumedFrom: {
          runId: checkpoint.runId,
          flowKey: checkpoint.flowKey,
          stepIndex: checkpoint.stepIndex,
          stepId: checkpoint.stepId,
        },
      };
    }
  }

  // resume 处理器可能已推进游标（确认副作用存在 → 跳过已完成步骤）
  const latestCheckpoint = (await ctx.checkpoints.get(checkpoint.runId)) ?? checkpoint;
  if (latestCheckpoint.status === 'completed') {
    // 断点已完成但实例未关单：只有实例确实落在场景声明的终态时才收敛，
    // 等待人工 / 等待事件的实例不能被这里误判为成功。
    if ((pack.manifest.terminal_states ?? []).includes(instance.state)) {
      await settleInstanceOutcome(ctx, instanceId, {
        status: outcomeForTerminalState(instance.state),
      });
    }
    return {
      instanceId,
      state: instance.state,
      result: { status: 'already_completed' },
      action: 'already_completed',
      resumedFrom: {
        runId: latestCheckpoint.runId,
        flowKey: latestCheckpoint.flowKey,
        stepIndex: latestCheckpoint.stepIndex,
        stepId: latestCheckpoint.stepId,
      },
    };
  }

  const execution = await executeFlow({
    ctx,
    pack,
    flow,
    input: latestCheckpoint.cursor ?? {},
    resume: true,
  });
  await settleInstanceOutcome(ctx, instanceId, execution.result, pack.manifest.terminal_states ?? []);
  const latest = (await ctx.instances.get(instanceId)) ?? instance;
  return {
    instanceId,
    state: latest.state,
    result: execution.result,
    action: 'continued',
    resumedFrom: {
      runId: latestCheckpoint.runId,
      flowKey: latestCheckpoint.flowKey,
      stepIndex: latestCheckpoint.stepIndex,
      stepId: latestCheckpoint.stepId,
    },
  };
}
