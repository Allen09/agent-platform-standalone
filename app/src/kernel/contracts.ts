/**
 * 治理内核对外契约（唯一对外入口）。
 *
 * 铁律：
 * - 本文件只描述「治理语义」，不得出现任何业务词汇（报销/发票/设备/试算…）。
 * - 场景包只能依赖本文件与 `shapes/<type>/contracts.ts`，不得 import 内核内部仓储与 SQL。
 * - 能力令牌（KernelContext）由内核签发：场景声明了哪些能力，才能拿到哪些能力。
 */

/** 内核契约版本（场景 manifest 的 kernel_api 与之比对） */
export const KERNEL_API_VERSION = '1.0.0';

export type Role = 'admin' | 'member' | 'viewer';

export interface KernelActor {
  id: string;
  role: Role;
  teamId: string | null;
  /** 租户标识（与组织正交）；缺失时回退 teamId，再回退 t-default */
  tenantId?: string | null;
  email?: string | null;
  /** 系统身份（超时审批、扫描器）时为 true */
  system?: boolean;
}

export interface KernelUser {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  teamId: string | null;
  status: string;
}

// ========== 能力清单 ==========

export const KERNEL_CAPABILITIES = [
  'identity',
  'authz',
  'policy',
  'audit',
  'jobs',
  'approval',
  'instances',
  'sandbox',
  'quota',
  'cache',
  'trace',
  'tools',
  'compensation',
  'checkpoints',
  'datasets',
] as const;

export type CapabilityName = (typeof KERNEL_CAPABILITIES)[number];

/**
 * 尚未实现的能力。场景若声明，准入直接拒绝（CAPABILITY_UNAVAILABLE），
 * 不做「能调但永远抛错」的空壳。
 */
export const UNAVAILABLE_CAPABILITIES: CapabilityName[] = [];

// ========== 运行时形态 ==========

export type ShapeType = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';

/**
 * 形态可用性。A / B / C / D / E / F 均已开放；
 * 未开放的形态会在准入期被明确拒绝，而不是运行到一半才失败。
 */
export const SHAPE_AVAILABILITY: Record<ShapeType, { available: boolean; since: string; label: string }> = {
  A: { available: true, since: 'K1', label: '确定性编排' },
  B: { available: true, since: 'K2', label: '有界自主循环' },
  C: { available: true, since: 'K4', label: '长事务/Saga' },
  D: { available: true, since: 'K3', label: '事件驱动' },
  E: { available: true, since: 'K1', label: '人在环审批' },
  F: { available: true, since: 'K3', label: '批量作业' },
};

/** 每种形态对内核对能力的最低要求（缺声明 → MANIFEST_MISSING_DECLARATION） */
export const SHAPE_REQUIRED_CAPABILITIES: Record<ShapeType, CapabilityName[]> = {
  A: ['instances', 'identity', 'authz', 'audit', 'trace'],
  B: ['instances', 'identity', 'authz', 'audit', 'policy', 'quota', 'cache', 'trace', 'jobs', 'tools'],
  C: ['instances', 'identity', 'authz', 'audit', 'compensation', 'approval', 'jobs', 'trace'],
  D: ['instances', 'identity', 'authz', 'audit', 'jobs', 'trace'],
  E: ['approval', 'identity', 'authz', 'audit', 'jobs', 'trace'],
  F: ['instances', 'identity', 'authz', 'audit', 'jobs', 'quota', 'trace'],
};

// ========== 身份与组织 ==========

export interface IdentityApi {
  /** 解析用户；不存在返回 null（不抛错，避免把枚举差异暴露给调用方） */
  resolve(userId: string): Promise<KernelUser | null>;
  /** 用户主组织（K1 = users.team_id；层级组织是后续扩展位，不改此签名语义） */
  primaryOrgOf(userId: string): Promise<string | null>;
  /** 组织子树（K1 为单层：返回 [orgUnitId]；接入层级后由本方法内部扩展） */
  orgSubtree(orgUnitId: string): Promise<string[]>;
  /** 组织负责人（K1 = teams.owner_id；无负责人时回退任一 admin） */
  managerOf(orgUnitId: string | null, opts?: { excludeUserId?: string | null; tenantId?: string | null }): Promise<string | null>;
}

// ========== 权限判定 ==========

export type ActionMode = 'read' | 'write';

export interface AuthzDecision {
  decision: 'allow' | 'deny' | 'not_found';
  reason: string;
  resource?: {
    type: string;
    id: string;
    ownerUserId: string | null;
    orgUnitId: string | null;
  };
}

export interface AuthZApi {
  /** 判定顺序固定：声明 → 角色闸门 → 资源解析 → owner → 组织可见范围 → 默认拒绝 */
  check(action: string, resource: { type: string; id: string }): Promise<AuthzDecision>;
  /** 与 check 相同，但 deny / not_found 直接抛 KernelError（路由层统一映射 HTTP） */
  assert(action: string, resource: { type: string; id: string }): Promise<AuthzDecision>;
  /** 场景在写入业务表后登记资源归属，供后续判定使用（内核不读取业务表） */
  registerResource(input: {
    type: string;
    id: string;
    ownerUserId?: string | null;
    orgUnitId?: string | null;
  }): Promise<void>;
}

// ========== 策略 ==========

import type { ConditionEvaluation, PolicyCondition } from './policy/conditions';

export type PolicyOperator =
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

/** 策略的原始判定（保持既有语义，供 dry-run 与历史数据兼容） */
export type PolicyDecision = 'pass' | 'warn' | 'reject' | 'need_approval';

/** 三态仲裁：放行 / 需要人工确认 / 拒绝 */
export type ArbitrationDecision = 'allow' | 'require_approval' | 'reject';

export type SafetyLevel = 'low' | 'medium' | 'high' | 'critical';

export interface PolicyRule {
  field: string;
  op: PolicyOperator;
  value?: unknown;
  message?: string;
  /**
   * 命中强度：
   *   - hard（默认）：按策略默认分支处置（reject / need_approval）；
   *   - soft：软拦截——超限但允许特定角色确认放行，命中后固定转人工确认。
   */
  severity?: 'hard' | 'soft';
  /** 软拦截时允许放行的最低角色（缺省取策略级 approver_role，再缺省 admin） */
  approver_role?: Role;
}

export interface PolicyHit {
  ruleIndex: number;
  /** 条件树命中路径（all.of[0] / any.of[1] / condition.aggregate...），扁平规则为空 */
  path?: string;
  field: string;
  op: PolicyOperator;
  expected: unknown;
  actual: unknown;
  message?: string;
  severity?: 'hard' | 'soft';
  approver_role?: Role;
}

/**
 * 策略仲裁结果（内核强制闸门的统一返回）。
 *
 * 与 PolicyResult.decision 的区别：这是三态、可直接驱动执行的语义；
 * PolicyResult.decision 是历史四值，仅用于兼容既有场景与 dry-run。
 */
export interface PolicyArbitration {
  decision: ArbitrationDecision;
  policyKey: string;
  version: number;
  hits: PolicyHit[];
  inputDigest: string;
  /** 约束说明（命中原因汇总），审批卡片直接展示 */
  constraintNote: string | null;
  /** 需要人工确认时要求的审批角色（admin / member） */
  approvalRequiredBy: Role | null;
  safetyLevel: SafetyLevel;
  /** 是否由软拦截触发 */
  softBlocked: boolean;
  /** applies_when 未命中时为 false（策略不适用于本次输入） */
  applicable: boolean;
  /** 条件树逐节点求值明细（含聚合值算法说明）；扁平规则策略为空 */
  evaluation?: ConditionEvaluation;
  /** 条件树已命中但整体未命中时也保留明细，便于试跑解释 */
  evaluationMatched?: boolean;
  /** 命中的安全联锁摘要（仅在接入了联锁资产时出现） */
  interlocks?: InterlockTriggerSummary[];
  /** 联锁触发的待审批动作（动作不自动执行） */
  interlockActions?: InterlockActionSummary[];
}

/** 联锁命中摘要：审批卡与审计直接引用，不泄露完整信号快照 */
export interface InterlockTriggerSummary {
  key: string;
  name: string;
  severity: 'warning' | 'critical';
  action: 'reject' | 'shutdown';
  requiresApproval: boolean;
  approverRole: Role;
  matchedPaths: string[];
  message: string;
}

export interface InterlockActionSummary {
  id: string;
  interlockKey: string;
  action: 'reject' | 'shutdown';
  status: string;
  approverRole: Role;
}

export interface PolicyResult {
  decision: PolicyDecision;
  hits: PolicyHit[];
  /** 输入摘要（sha256），用于审计与复现 */
  inputDigest: string;
  policyKey: string;
  version: number;
  /** 三态仲裁（新增；旧调用方忽略即可） */
  arbitration?: PolicyArbitration;
  safetyLevel?: SafetyLevel;
  approvalRequiredBy?: Role | null;
  constraintNote?: string | null;
  softBlocked?: boolean;
}

export interface PolicyApi {
  /** 版本必须显式固定；找不到对应版本 → POLICY_VERSION_UNPINNED */
  evaluate(
    key: string,
    version: number,
    input: Record<string, unknown>,
  ): Promise<PolicyResult>;
}

// ========== 审计 ==========

export type AuditCategory =
  | 'created'
  | 'state_changed'
  | 'denied'
  | 'decision'
  | 'compensated'
  | 'manual_intervention'
  | 'error';

export interface AuditAppendInput {
  category: AuditCategory;
  action: string;
  actor?: { id: string; role: string } | null;
  resourceType?: string | null;
  resourceId?: string | null;
  instanceId?: string | null;
  runId?: string | null;
  result?: 'success' | 'failure' | 'denied';
  payload?: Record<string, unknown> | null;
}

export interface AuditAppendResult {
  id: string;
  seq: number;
  hash: string;
  /** 旧 audit_logs 是否写入成功（双写失败不回滚内核账本，但会在结果里如实暴露） */
  legacyWritten: boolean;
}

export interface AuditVerifyResult {
  ok: boolean;
  checked: number;
  brokenAt?: number;
}

export interface AuditApi {
  /** append-only：只插入；旧 audit_logs 双写 */
  append(input: AuditAppendInput): Promise<AuditAppendResult>;
  /** 重算哈希链；用于巡检与测试 */
  verify(fromSeq?: number): Promise<AuditVerifyResult>;
}

// ========== 任务队列 ==========

export interface JobRecord {
  id: string;
  kind: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'dead' | 'cancelled';
  payload: Record<string, unknown>;
  runAt: string;
  attempts: number;
  maxAttempts: number;
  instanceId: string | null;
}

export interface JobApi {
  enqueue(input: {
    kind: string;
    payload?: Record<string, unknown>;
    runAt?: Date;
    idempotencyKey?: string;
    instanceId?: string | null;
    maxAttempts?: number;
  }): Promise<JobRecord>;
  /** SKIP LOCKED 抢占；返回的任务已置为 running 并带租约 */
  claimDue(kind: string, limit: number, workerId: string, leaseSeconds?: number): Promise<JobRecord[]>;
  complete(id: string): Promise<void>;
  fail(id: string, error: string): Promise<void>;
  cancel(id: string): Promise<void>;
}

// ========== 实例 ==========

export interface InstanceRecord {
  id: string;
  scenarioKey: string;
  scenarioVersion: string;
  state: string;
  outcome: string | null;
  initiatorUserId: string | null;
  orgUnitId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface InstanceApi {
  create(input: {
    payload: Record<string, unknown>;
    actor: KernelActor;
    orgUnitId?: string | null;
  }): Promise<InstanceRecord>;
  get(id: string): Promise<InstanceRecord | null>;
  /**
   * 目标状态必须在 manifest.states 内，否则 STATE_INVALID。
   * manifest 声明了 transitions 时（声明式状态机）：
   *   - 必须携带 event；
   *   - 只允许 (from, event, to) 匹配且 guard 通过的转换，否则 STATE_TRANSITION_INVALID；
   *   - 非法转换写审计，不改变实例状态。
   */
  transition(
    id: string,
    toState: string,
    opts?: {
      actor?: KernelActor | null;
      reason?: string;
      event?: string;
      /** guard 求值上下文（与实例 payload 合并，优先级高于 payload） */
      context?: Record<string, unknown>;
    },
  ): Promise<InstanceRecord>;
  close(id: string, outcome: 'succeeded' | 'failed' | 'cancelled' | 'compensated'): Promise<InstanceRecord>;
}

// ========== 审批 ==========

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'timeout' | 'escalated' | 'cancelled';

export interface ApprovalRecord {
  id: string;
  instanceId: string;
  scenarioKey: string;
  stepId: string;
  runId: string;
  nodeId: string;
  status: ApprovalStatus;
  prompt: string | null;
  assigneeUserId: string | null;
  assigneeRule: string | null;
  draftVersion: number;
  deadlineAt: string | null;
  timeoutAction: 'approve' | 'reject' | 'escalate';
  payload: Record<string, unknown>;
  decisionComment: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  escalatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalApi {
  open(input: {
    instanceId: string;
    stepId: string;
    runId: string;
    nodeId: string;
    prompt?: string;
    payload?: Record<string, unknown>;
    /**
     * 审批卡三列契约（可选）：原提议 / 修正后 / 当前值。
     * 声明后写入 payload.card，前端可直接渲染三列对比；
     * 未声明时不写该字段，历史场景与前端保持兼容。
     */
    card?: ApprovalCard;
    assigneeRule?: string;
    assigneeUserId?: string | null;
    timeoutSeconds?: number;
    timeoutAction?: 'approve' | 'reject' | 'escalate';
  }): Promise<ApprovalRecord>;
  get(id: string): Promise<ApprovalRecord | null>;
  findPendingByRun(runId: string, nodeId: string): Promise<ApprovalRecord | null>;
  /** 授权 + CAS（expectedVersion）+ 审计；不做工作流恢复（由形态 E 负责） */
  decide(input: {
    approvalId: string;
    actor: KernelActor;
    decision: 'approve' | 'reject';
    comment?: string;
    /** 修正后的值（审批人改动）：写回 payload.card.revised / payload.card.current */
    revised?: unknown;
    expectedVersion?: number;
  }): Promise<ApprovalRecord>;
  /** 超时升级为 escalated，并把审批人改为新负责人 */
  escalate(approvalId: string, actor: KernelActor, reason: string): Promise<ApprovalRecord>;
}

/** 审批卡三列：原提议 / 修正后 / 当前值（任一列可为空，前端按列渲染） */
export interface ApprovalCard {
  original?: unknown;
  revised?: unknown;
  current?: unknown;
}

// ========== 沙箱 ==========

export interface SandboxResult {
  ok: boolean;
  output?: Record<string, unknown>;
  stdout: string;
  stderr: string;
  durationMs: number;
  errorCode?: string;
  message?: string;
  /** 资源超限分类（内存 / 进程数 / CPU）；未超限为空 */
  resourceLimit?: { resource: 'memory' | 'pids' | 'cpu'; detail: string };
  /** 本次执行的 worker 元信息（隔离/回退/回收），调用方可忽略 */
  worker?: {
    pid: number | null;
    isolated: boolean;
    crashed?: boolean;
    reaped?: boolean;
    fallbackReason?: string;
    resourceLimitMode?: 'cgroup' | 'logical';
  };
}

export interface SandboxApi {
  run(input: {
    language: 'python' | 'javascript';
    code: string;
    stdin?: unknown;
    timeoutMs?: number;
  }): Promise<SandboxResult>;
  /**
   * 预演入口（与 tools.preflight 同一实现）：高危 / 写工具执行前先看预期影响。
   * 仿真逻辑由场景注册的预演处理器实现；内核只做契约、强制与留痕。
   */
  preflight(tool: string, params?: Record<string, unknown>): Promise<PreflightOutcome>;
}

// ========== 配额 ==========

export interface QuotaReservation {
  id: string;
  policyId: string;
  metric: string;
  scopeType: string;
  scopeKey: string;
  windowStart: string;
  amount: number;
}

export interface QuotaApi {
  /** 预扣：超额直接抛 QUOTA_EXCEEDED，不做「先跑再扣」 */
  reserve(input: { metric: string; amount: number }): Promise<QuotaReservation>;
  commit(reservation: QuotaReservation): Promise<void>;
  release(reservation: QuotaReservation): Promise<void>;
  /** 执行后结算：把预扣量调整成实际量，释放差额（实际量可大于预扣量） */
  settle(reservation: QuotaReservation, actual: number): Promise<void>;
  check(metric: string): Promise<{ allowed: boolean; limit: number | null; used: number }>;
}

// ========== 统一计量（工具出口 / 形态 runner 唯一记账入口） ==========

/** 统一计量指标（场景不得各自计数） */
export type MeterMetric = 'tool_calls' | 'event_consumptions' | 'cost_units' | 'scan_bytes' | 'eval_cases';

export interface MeterReservation {
  id: string;
  metric: MeterMetric;
  amount: number;
  instanceId: string;
}

export interface MeterApi {
  /** 预扣；声明了该指标配额策略且超额 → QUOTA_EXCEEDED */
  reserve(metric: MeterMetric, amount: number): Promise<MeterReservation>;
  /** 预留转已用（幂等：只有 reserved 状态能转） */
  commit(reservation: MeterReservation): Promise<void>;
  /** 动作未真正发生：退回预留 */
  release(reservation: MeterReservation): Promise<void>;
  /** 执行后结算：把预扣量调整成实际量，释放差额 */
  settle(reservation: MeterReservation, actual: number): Promise<void>;
  /** 直接记一笔已发生用量（用于批量聚合场景） */
  record(metric: MeterMetric, amount: number): Promise<void>;
  /** 当前实例在该指标上的累计用量（预留 + 已用） */
  used(metric: MeterMetric): Promise<number>;
}

// ========== 数据访问治理（DatasetBroker） ==========

export type DatasetSensitivity = 'public' | 'internal' | 'confidential' | 'pii';
export type DatasetColumnUsage = 'select' | 'select_filter' | 'free';
export type DatasetRowScope = 'tenant' | 'org' | 'user' | 'global';

/** 场景包对数据集的绑定；只能收紧数据集上限，不能放大 */
export interface ManifestDatasetBinding {
  key: string;
  version: number;
  max_rows?: number;
  max_scan_bytes?: number;
}

export interface DatasetColumnDescriptor {
  name: string;
  type: string;
  sensitivity: DatasetSensitivity;
  masked: boolean;
  usage: DatasetColumnUsage;
}

export interface DatasetDescriptor {
  key: string;
  version: number;
  relation: { schema: string; name: string; kind: 'table' | 'view' };
  columns: DatasetColumnDescriptor[];
  limits: { maxRows: number; maxScanBytes: number; timeoutMs: number };
}

export interface DatasetQueryInput {
  datasetKey: string;
  /** 单条 PostgreSQL SELECT；不接受调用方参数，注入参数由内核生成 */
  sql: string;
  /** 只能收紧数据集上限 */
  maxRows?: number;
  timeoutMs?: number;
}

export interface DatasetQueryResult {
  queryId: string;
  dataset: { key: string; version: number };
  columns: Array<{ name: string; type: string; masked: boolean }>;
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
  scan: {
    estimatedBytes: number;
    chargedBytes: number;
    source: 'estimate' | 'pg_stat_statements';
  };
  budget: { overBudget: boolean; remainingBytes: number | null };
}

export interface DatasetApi {
  /** 只返回当前 actor 可见的列，供模型在写 SQL 前了解目录 */
  describe(input: { datasetKey: string }): Promise<DatasetDescriptor>;
  query(input: DatasetQueryInput): Promise<DatasetQueryResult>;
}

// ========== 缓存 ==========

export interface CacheApi {
  /** 缓存键必须绑定权限范围，按范围隔离；跨范围复用 → CACHE_SCOPE_REQUIRED */
  get(parts: unknown[]): Promise<unknown | null>;
  put(parts: unknown[], value: unknown, opts: { ttlSeconds: number; authzScope: string }): Promise<void>;
  invalidate(prefixParts: unknown[]): Promise<void>;
}

// ========== 补偿（形态 C：长事务 / Saga） ==========

/** 已执行的正向步骤（按执行顺序传入，内核负责反转成补偿计划） */
export interface CompensationForwardStep {
  stepId: string;
  input?: Record<string, unknown>;
}

export type CompensationStepStatus = 'pending' | 'running' | 'succeeded' | 'skipped' | 'failed';

export interface CompensationStepRecord {
  id: string;
  seq: number;
  forwardStepId: string;
  handler: string;
  idempotencyKey: string;
  status: CompensationStepStatus;
  attempts: number;
  maxAttempts: number;
  durationMs: number | null;
  error: string | null;
  output: unknown;
}

export type CompensationStopReason =
  | 'completed'
  | 'step_failed'
  | 'nothing_to_compensate'
  | 'step_not_declared'
  | 'compensate_not_declared'
  | 'handler_not_registered'
  | 'irreversible_forbidden';

export interface CompensationResult {
  id: string;
  status: 'completed' | 'failed';
  stopReason: CompensationStopReason;
  steps: CompensationStepRecord[];
  /** 补偿失败转人工时，形态 E 生成的待办 id */
  approvalId: string | null;
  error: string | null;
}

/**
 * 场景声明的补偿处理器。
 *
 * - probe 阶段先查真实状态：返回 `{ done: true }` 表示无需/已经补偿，内核记 skipped；
 * - compensate 阶段执行反向动作，必须自身幂等（同一 idempotencyKey 重复调用结果一致）；
 * - 抛错表示本步补偿失败，内核按 maxAttempts 重试，仍失败则停止并转人工。
 */
export type CompensationHandler = (
  ctx: KernelContext,
  input: {
    instanceId: string;
    compensationId: string;
    forwardStepId: string;
    compensate: string;
    idempotencyKey: string;
    phase: 'probe' | 'compensate';
    forwardInput: Record<string, unknown>;
  },
) => Promise<{ done?: boolean; output?: unknown } | void>;

export interface CompensationApi {
  /**
   * 按正向步骤顺序推出有序反向计划，逐步执行场景声明的 compensate 处理器。
   * 每步：幂等键 → query-before-compensate（probe）→ 带重试的 compensate。
   * 任一步失败即停止，并把剩余步骤置 pending，同时开人工待办（不假装成功）。
   */
  run(input: {
    forwardSteps: CompensationForwardStep[];
    reason?: string;
    trigger?: string;
    maxAttempts?: number;
  }): Promise<CompensationResult>;
}

// ========== 断点与续跑 ==========

export type CheckpointStatus = 'running' | 'completed' | 'failed';

/** 已产生副作用清单中的一条（恢复时用于「先查真实状态」） */
export interface CheckpointSideEffect {
  stepId: string;
  /** 副作用类型（如 ledger / tool / external），由场景标注 */
  effect: string;
  /** 业务键（同一副作用重复执行时用于幂等判定） */
  key: string | null;
  detail?: Record<string, unknown> | null;
  at: string;
}

export interface CheckpointRecord {
  id: string;
  instanceId: string;
  runId: string;
  flowKey: string;
  /** 下一个要执行的步骤下标（0 基） */
  stepIndex: number;
  /** 崩溃时正在执行的步骤 id（null 表示停在步骤之间） */
  stepId: string | null;
  status: CheckpointStatus;
  /** 游标：流程到当前为止的输入 */
  cursor: Record<string, unknown>;
  outputs: unknown[];
  sideEffects: CheckpointSideEffect[];
  createdAt: string;
  updatedAt: string;
}

export interface CheckpointApi {
  /** 当前实例最近一次 checkpoint（或指定 runId） */
  get(runId?: string): Promise<CheckpointRecord | null>;
  /** 落 checkpoint（内核在流程推进前后调用；恢复钩子也可推进游标） */
  save(input: {
    runId?: string;
    flowKey: string;
    stepIndex: number;
    stepId?: string | null;
    input?: Record<string, unknown>;
    outputs?: unknown[];
    status?: CheckpointStatus;
  }): Promise<CheckpointRecord>;
  /** 记录一次已产生的外部副作用（场景在真实写入后调用） */
  recordSideEffect(input: {
    stepId: string;
    effect: string;
    key?: string | null;
    detail?: Record<string, unknown> | null;
  }): Promise<CheckpointRecord | null>;
  /**
   * 恢复时：已确认真实副作用存在，标记该步完成并推进游标。
   * 不重跑已完成步骤，避免重复产生外部副作用。
   */
  markStepCompleted(input: {
    runId?: string;
    stepId: string;
    stepIndex?: number;
    effect?: string;
    key?: string | null;
  }): Promise<CheckpointRecord>;
}

// ========== 工具（形态 B 唯一的外部动作面） ==========

/**
 * 工具入参 / 出参结构（JSON Schema 的最小子集）。
 *
 * 只做结构校验：类型、必填、枚举、未知字段。不做内容审核，也不引入审核厂商。
 */
export type ToolValueType =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'object'
  | 'array'
  | 'null';

export interface ToolValueSchema {
  type?: ToolValueType | ToolValueType[];
  /** type=object 时的必填字段 */
  required?: string[];
  /** type=object 时的字段结构 */
  properties?: Record<string, ToolValueSchema>;
  /** type=object 时是否允许未声明字段（默认 true） */
  additionalProperties?: boolean;
  /** type=array 时的条目结构 */
  items?: ToolValueSchema;
  enum?: unknown[];
  /** 数值下界（收窄用；工具出/入参校验不强制） */
  minimum?: number;
  /** 数值上界（收窄用） */
  maximum?: number;
  /** 字符串最短长度（收窄用） */
  minLength?: number;
  /** 字符串最长长度（收窄用） */
  maxLength?: number;
  description?: string;
}

/**
 * 工具声明。只有 manifest.tools 里声明过、且场景注册了处理器的工具才能被调用，
 * 这是「超出能力声明或未授权工具的调用在内核层被拒」的判定依据。
 */
/**
 * 通用工具适配器声明。
 *
 * 只描述「调用方式 + 映射」，不含可执行代码：
 *   - http：method/url/headers/query/body，字符串值 `:arg` 从工具入参取值；
 *   - sql：单条参数化语句，命名参数 `:arg`；只允许访问本场景 `scn_<key>_*` 表；
 *   - external：引用 `kernel_external_connections` 的外部连接登记（协议 + 端点 + 凭据引用），
 *     由外部适配器契约执行读 / 写 / 探活；具体系统与厂商不进内核；
 *   - script / message：仅声明契约，当前未启用，准入期直接给出可读拒绝原因。
 * `output_map` 把适配器结果映射成工具出参（键 = 出参字段，值 = `body.x` / `rows.0.y` 等路径）。
 */
export type ToolAdapterKind = 'http' | 'sql' | 'script' | 'message' | 'external';

/** 外部适配器的返回结构期望（HTTP 使用；状态码 + JSON + 关键字段类型） */
export interface ExternalExpectSpec {
  status?: number[];
  json?: boolean;
  fields?: Record<string, 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null'>;
}

/**
 * 外部适配器的一次请求声明。HTTP 与工业协议共用结构：
 * 字符串值支持 `:arg` 从工具入参取值，避免把业务值写死在 manifest。
 */
export interface ExternalRequestSpec {
  /** HTTP：方法 / 路径 / 查询 / 请求体 */
  method?: string;
  path?: string;
  query?: Record<string, string>;
  body?: unknown;
  /** 工业协议：功能码 3 读 / 6 单写 / 16 多写，寄存器地址与值 */
  function?: number;
  address?: number;
  count?: number;
  values?: unknown[];
  /** 写后回读校验（工业协议默认 true） */
  verify?: boolean;
  /** 回读比对：键 = 回读结果里的字段路径，值 = 入参字段名；两者不一致即判回读失败 */
  match?: Record<string, string>;
  /** HTTP 返回结构期望 */
  expect?: ExternalExpectSpec;
}

export interface ToolAdapterSpec {
  kind: ToolAdapterKind;
  /** HTTP */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url?: string;
  /** 静态头；值支持 `env:NAME` 从环境变量读取，避免把密钥写进 manifest */
  headers?: Record<string, string>;
  query?: Record<string, string>;
  /** 请求体模板；`:` 前缀字符串从入参取值 */
  body?: unknown;
  /** 默认拒绝私网/回环地址；显式开启需在准入审批时说明用途 */
  allow_private_host?: boolean;
  /** SQL：单条语句，命名参数绑定，不允许拼接字符串 */
  sql?: string;
  /** 外部确定性系统：连接登记 key（凭据只存在登记里，且仅允许 env: 引用） */
  connection_ref?: string;
  operation?: 'read' | 'write' | 'health';
  request?: ExternalRequestSpec;
  /** 写操作的回读请求；tool.readback=true 时由声明式场景包自动注册回读处理器 */
  readback_request?: ExternalRequestSpec;
  /** 适配器级超时（毫秒，默认 10000，上限 60000） */
  timeout_ms?: number;
  /** 出参映射：键 = 工具出参字段，值 = 适配器结果路径 */
  output_map?: Record<string, string>;
}

export interface ManifestTool {
  name: string;
  /**
   * 工具契约版本（语义化版本，可选）。
   * 声明后提议会记录创建时的版本，执行前与当前准入清单比对，
   * 入参结构/枚举变更后旧提议不能直接执行。
   */
  version?: string;
  description?: string;
  /**
   * 通用适配器声明（可选）。
   *
   * 声明后由内核适配器生成工具处理器，仍然只能经统一工具出口调用：
   * 鉴权、入参结构、策略闸门、预演、幂等、限幅、限速、重试、熔断、回读、截断、审计
   * 一律不绕过。manifest 只描述「怎么调用 + 入参/出参映射」，不携带代码。
   */
  adapter?: ToolAdapterSpec;
  /** 调用该工具需要的前置动作名；必须已在 permissions.actions 中声明 */
  action?: string;
  /** 单次调用计入形态 B 预算的成本（默认 1） */
  cost?: number;
  /** 只读/写区分：缺省时取 action 在 permissions.actions 中的 mode，再缺省为 read */
  mode?: ActionMode;
  /** 副作用分级：只读 / 写入 / 破坏性（缺省按 mode 推导） */
  side_effect?: 'read' | 'write' | 'destructive';
  /** 风险等级：策略、审批、预演统一使用 */
  risk_level?: SafetyLevel;
  /**
   * 写工具必须绑定策略：内核在工具出口强制求值，场景不能自行决定是否调用。
   * 版本必须与 manifest.policies 中声明的版本一致。
   */
  policy?: { key: string; version: number };
  /** 入参结构（必填）；未声明的字段按 additionalProperties 决定是否拒绝 */
  input_schema?: ToolValueSchema;
  /** 出参结构（可选）；声明后结果必须匹配，否则按结构错误拒绝 */
  output_schema?: ToolValueSchema;
  /** 单次执行超时（毫秒，默认 10000，上限 60000） */
  timeout_ms?: number;
  /** 结果截断阈值（字节，默认 65536，上限 1048576） */
  max_result_bytes?: number;
  /** 工具级幂等：入参中作为业务键的字段名；同一场景同工具同键只执行一次 */
  idempotency_key_field?: string;
  /** 单次变更幅度：|args[field] - args[baseline_field]| 不得超过 max */
  max_delta?: { field: string; baseline_field: string; max: number };
  /** 速率限制：window_seconds 窗口内最多 max_calls 次 */
  rate_limit?: { window_seconds: number; max_calls: number };
  /** 执行后回读校验：需要 pack.readbacks 注册同名处理器 */
  readback?: boolean;
  /** 重试策略：只对 retryable_errors 中的错误码重试，指数退避 + 抖动 */
  retry?: {
    max_attempts?: number;
    base_delay_ms?: number;
    max_delay_ms?: number;
    retryable_errors?: string[];
  };
  /** 熔断：连续失败达到阈值后开路，冷却后半开探测 */
  circuit_breaker?: { failure_threshold?: number; cooldown_seconds?: number };
  /**
   * 预演声明：required=true 时，写 / 破坏性工具在执行前必须先通过预演；
   * 未预演、预演失败、预演过期一律拒绝执行（不回退成跳过）。
   * 预演逻辑由场景注册的处理器实现，内核只做契约、强制与留痕。
   */
  preflight?: { required?: boolean; ttl_seconds?: number; timeout_ms?: number };
}

export interface ToolDescriptor {
  name: string;
  description: string | null;
  action: string | null;
  cost: number;
  mode: ActionMode;
  sideEffect: 'read' | 'write' | 'destructive';
  riskLevel: SafetyLevel;
  policy: { key: string; version: number } | null;
  idempotencyKeyField: string | null;
  maxDelta: { field: string; baseline_field: string; max: number } | null;
  rateLimit: { window_seconds: number; max_calls: number } | null;
  readback: boolean;
  retry: {
    max_attempts: number;
    base_delay_ms: number;
    max_delay_ms: number;
    retryable_errors: string[];
  } | null;
  circuitBreaker: { failure_threshold: number; cooldown_seconds: number } | null;
  preflight: { required: boolean; ttl_seconds: number; timeout_ms: number } | null;
  timeoutMs: number;
  maxResultBytes: number;
  inputSchema: ToolValueSchema | null;
  outputSchema: ToolValueSchema | null;
}

/** 预演风险项（结构化，审批卡直接展示） */
export interface PreflightRisk {
  code: string;
  level: SafetyLevel;
  message?: string;
}

/**
 * 预演结果（内核统一契约）。
 *
 * - expected：预期影响；
 * - diff：与当前真实状态的差异项；
 * - risks：风险项；
 * - fingerprint：影响指纹，写工具执行后与回读的 observed.fingerprint 比对，
 *   一致记 preflight.matched，不一致按 PREFLIGHT_MISMATCH 失败并进入回退分支。
 */
export interface PreflightOutcome {
  ok: boolean;
  preflightId: string;
  tool: string;
  argsDigest: string;
  instanceId: string | null;
  expected: Record<string, unknown> | null;
  diff: Array<Record<string, unknown>>;
  risks: PreflightRisk[];
  fingerprint: string | null;
  expiresAt: string;
  durationMs: number;
}

/** 场景侧预演处理器：仿真逻辑由场景 / 机理模型实现，内核不出现任何业务判断 */
export type ScenarioToolPreflight = (input: {
  ctx: KernelContext;
  tool: string;
  args: Record<string, unknown>;
}) => Promise<{
  ok?: boolean;
  expected?: Record<string, unknown> | null;
  diff?: Array<Record<string, unknown>>;
  risks?: PreflightRisk[];
  fingerprint?: string | null;
  detail?: string;
}>;

/** 统一工具出口的调用结果：失败也不抛错，便于形态 B 记账后收敛 */
export type ToolCallOutcome =
  | {
      ok: true;
      tool: ToolDescriptor;
      output: unknown;
      truncated: boolean;
      durationMs: number;
      /** 命中了工具级幂等：直接返回首次结果，未重复下发 */
      replayed?: boolean;
      /** 实际尝试次数（含重试） */
      attempts?: number;
    }
  | {
      ok: false;
      tool: ToolDescriptor | null;
      error: { code: string; message: string };
      /** 写工具被策略闸门拦下时的仲裁结果（拒绝 / 需要人工确认） */
      policy?: PolicyArbitration | null;
      /** 预演结果（强制预演的工具被拦下时，审批卡可直接引用） */
      preflight?: PreflightOutcome | null;
      /** 回读不一致：调用方应进入回退分支 */
      revertRequired?: boolean;
      attempts?: number;
      durationMs: number;
    };

export interface ToolApi {
  /** 只鉴权不执行：未声明 → TOOL_NOT_FOUND；未注册处理器 → TOOL_NOT_AUTHORIZED */
  authorize(name: string): Promise<ToolDescriptor>;
  /**
   * 统一出口：鉴权 → 入参结构校验 → 只读/写判定 → 超时执行 → 输出结构校验 → 截断 → 审计。
   * 失败返回结构化错误（不抛），让调用方能先记账再收敛。
   */
  call(name: string, args?: Record<string, unknown>): Promise<ToolCallOutcome>;
  /**
   * 预演：调用场景注册的预演处理器，结果落库并写审计。
   * 失败 / 超时抛 PREFLIGHT_FAILED / PREFLIGHT_TIMEOUT，不回退成跳过。
   */
  preflight(name: string, args?: Record<string, unknown>): Promise<PreflightOutcome>;
  /** 最近一次仍然有效的预演结果（供审批卡引用）；没有返回 null */
  latestPreflight(name: string, args?: Record<string, unknown>): Promise<PreflightOutcome | null>;
  /** 单值便捷入口：调用成功返回结果，失败抛 KernelError */
  invoke(name: string, args?: Record<string, unknown>): Promise<unknown>;
  /** 本场景声明的工具清单（不含处理器是否存在的信息） */
  list(): ToolDescriptor[];
}

export type ScenarioToolHandler = (input: {
  ctx: KernelContext;
  tool: string;
  args: Record<string, unknown>;
}) => Promise<unknown>;

/** 写工具的回读校验：执行后由场景读回真实状态，内核据此判定是否成功 */
export type ScenarioToolReadback = (input: {
  ctx: KernelContext;
  tool: string;
  args: Record<string, unknown>;
  output: unknown;
}) => Promise<{ ok: boolean; observed?: unknown; detail?: string }>;

// ========== 可观测 ==========

export interface TraceSpan {
  traceId: string;
  set(attrs: Record<string, unknown>): void;
}

export interface TraceApi {
  readonly traceId: string;
  span<T>(name: string, attrs: Record<string, unknown>, fn: (span: TraceSpan) => Promise<T>): Promise<T>;
  event(type: string, name: string, payload?: Record<string, unknown>): Promise<void>;
}

// ========== 能力令牌 ==========

export interface KernelContext {
  scenarioKey: string;
  /** 租户标识（当前由 actor.teamId 映射；缺失时归入 t-default） */
  tenantId: string;
  actor: KernelActor;
  instanceId: string | null;
  /**
   * 本次实例运行标识（内核签发；形态 A 的图执行事件与断点以此为 key）。
   * 没有实例上下文时为 null。
   */
  runId: string | null;
  identity: IdentityApi;
  authz: AuthZApi;
  policy: PolicyApi;
  audit: AuditApi;
  jobs: JobApi;
  approval: ApprovalApi;
  instances: InstanceApi;
  sandbox: SandboxApi;
  quota: QuotaApi;
  /** 统一计量账本（内核签发，不参与能力令牌闸门） */
  meter: MeterApi;
  cache: CacheApi;
  trace: TraceApi;
  tools: ToolApi;
  compensation: CompensationApi;
  /** 数据访问治理（声明 datasets 能力后可用） */
  datasets: DatasetApi;
  /** 断点续跑（内核签发，不参与能力令牌闸门） */
  checkpoints: CheckpointApi;
}

// ========== 场景包 manifest ==========

export interface ManifestStep {
  id: string;
  type: ShapeType;
  /** 形态 A：工作流 id */
  workflow_id?: string;
  /** 形态 A 内的审批步 id（形态 E） */
  approval_step?: string;
  /** 形态 E：审批人规则（org_manager / user:<id> / admin） */
  assignee?: string;
  timeout_seconds?: number;
  on_timeout?: 'approve' | 'reject' | 'escalate';
  /** 状态流转目标（值必须在 states 内） */
  on_success?: string;
  on_approve?: string;
  on_reject?: string;
  /** 形态 B/C/D/F：场景侧处理器名 */
  handler?: string;
  /** 形态 C：该步骤的反向补偿处理器名；声明了就必须在场景包 compensations 中注册 */
  compensate?: string;
  /**
   * 不可逆动作标记。声明为 true 的步骤不允许再声明 compensate——
   * 不可逆动作无法回滚，准入期直接拒绝，避免 Saga 出现「假补偿」。
   */
  irreversible?: boolean;
  description?: string;
}

/**
 * 声明式流程步骤：引用 manifest.shapes 中已声明的形态步骤（或嵌套另一个流程）。
 *
 * 流程由 manifest 声明、内核调度：场景入口不再按 mode 自己 if/else 分支，
 * 内核按 `flows[].when` 选中流程后，逐步分发给对应形态 runner。
 */
export interface ManifestFlowStep {
  /** 引用 manifest.shapes[].id（与 flow 二选一） */
  step?: string;
  /** 引用本 manifest 中另一个 flow.key（与 step 二选一，构成嵌套组合） */
  flow?: string;
  /**
   * 形态动作执行前的准备处理器：返回值合并进流程输入；
   * 返回 `{ stop_flow: true, result }` 时内核立即收敛并返回 result。
   */
  prepare?: string;
}

export interface ManifestFlow {
  key: string;
  /** 输入选择器：input[field] === equals 时选中该流程 */
  when?: { field: string; equals: string };
  /** 未命中任何 when 时使用的默认流程（必须且只能有一个） */
  default?: boolean;
  /**
   * 组合流程处理器：声明后由该处理器驱动全部步骤（用于单个处理器承载多步长事务）。
   * 未声明时内核按 steps 顺序逐个分发给形态 runner。
   */
  handler?: string;
  /** 声明式步骤序（同时用于准入期的组合合法性校验） */
  steps: ManifestFlowStep[];
  /** 流程收尾处理器：入参 { input, outputs }，返回值作为流程结果 */
  finalize?: string;
  /**
   * 断点恢复钩子：进程重启 / 人工恢复时先调用该处理器，
   * 由场景查询真实状态后决定「继续」还是「补偿」；返回
   * `{ action: 'continue' }` 时内核从 checkpoint 断点继续执行，
   * 其他 action（如 compensated / stop）视为恢复流程已处理完。
   */
  resume?: string;
}

export interface ManifestPermission {
  name: string;
  mode: ActionMode;
}

/**
 * 声明式状态机的一行：(from_state, event, to_state, guard)。
 *
 * 场景只声明转换表，内核在运行期强制：未命中或 guard 不通过一律拒绝并写审计；
 * 不存在「直接写入某个状态」的旁路。
 */
export interface ManifestStateTransition {
  /** 起始状态（必须在 states 内） */
  from: string;
  /** 事件名（场景自定义，运行期 transition 必须携带） */
  event: string;
  /** 目标状态（必须在 states 内） */
  to: string;
  /** 守卫：与策略规则同构，求值上下文 = 实例 payload ∪ transition.context */
  guard?: { field: string; op: PolicyOperator; value?: unknown; message?: string };
}

export interface ManifestPolicy {
  key: string;
  version: number;
  rules: PolicyRule[];
  /**
   * 受限条件树（可选）：声明后以条件树为唯一判定源，支持 and/or 嵌套与
   * 时间窗 / 频率聚合；rules 仅作为扁平规则的兼容形态保留。
   */
  condition?: PolicyCondition;
  default?: PolicyDecision;
  /** 策略不适用于本次输入时的短路条件（未命中 → 直接放行） */
  applies_when?: PolicyRule;
  /** 安全等级（写操作闸门用于审批卡片与统计） */
  safety_level?: SafetyLevel;
  /** 需要人工确认时的默认审批角色（规则级 approver_role 优先） */
  approver_role?: Role;
}

export interface ManifestQuota {
  metric: string;
  scope: 'org' | 'user' | 'scenario' | 'instance';
  window: 'day' | 'month' | 'total';
  limit: number;
  action: 'reject' | 'queue' | 'alert';
}

export interface ManifestAuditEvent {
  category: AuditCategory;
  action: string;
}

export interface ScenarioManifest {
  key: string;
  version: string;
  kernel_api: string;
  primary_shape: ShapeType;
  /**
   * 声明式场景标记：true 表示该版本由内核适配器解释执行（无代码包），
   * bootstrap 会从 kernel_scenario_versions 读取已批准版本并按清单生成场景包。
   */
  declarative?: boolean;
  /**
   * 场景启动闸门：内核在创建实例之前强制求值，场景不能自行决定是否调用。
   * on_reject 必须是 manifest.states 中的状态（拒绝时实例进入该状态）。
   */
  gate?: { policy: string; version: number; on_reject?: string };
  /** 实例创建后调用的入口处理器名 */
  entry: string;
  /** 审批完成后调用的处理器名（形态 E；可选，但声明了就必须注册） */
  approval_handler?: string;
  shapes: ManifestStep[];
  /** 声明式流程（内核按声明选择并调度；缺失时回退到 entry，仅为兼容旧包） */
  flows?: ManifestFlow[];
  capabilities: CapabilityName[];
  permissions: {
    resource_types: string[];
    actions: ManifestPermission[];
    org_scope: boolean;
    /** org_scope=true 时场景表里表示组织的字段名，必须等于 org_unit_id */
    org_field?: string;
  };
  policies: ManifestPolicy[];
  quotas: ManifestQuota[];
  audit_events: ManifestAuditEvent[];
  states: string[];
  initial_state: string;
  terminal_states: string[];
  /** 声明式状态转换表（缺失时退化为旧行为：只校验状态白名单） */
  transitions?: ManifestStateTransition[];
  /** 只允许 scn_<key>_* 表 */
  tables: string[];
  /** 声明使用的指标（必须已在 kernel_metric_registry 注册） */
  metrics?: string[];
  /** 形态 B：可调用的工具白名单（声明 capability=tools 时生效） */
  tools?: ManifestTool[];
  /** 数据访问治理：绑定的数据集 key@version（声明 capability=datasets 时生效） */
  datasets?: ManifestDatasetBinding[];
  /**
   * 场景级模型输出契约（可选）。
   *
   * 只约束「提议抽取」这类结构化模型输出：在平台全局契约基础上追加字段或收窄约束。
   * 不参与工具入参校验（params 内部仍以各工具 input_schema 为准）。
   * 合并/校验规则见 `kernel/proposal/contract.ts`：只能收窄，不能放宽。
   */
  model_output?: ScenarioOutputContract;
  /**
   * 安全回退：流程失败（抛错或终态 failed/rejected）时把状态回到场景声明的安全值。
   *
   * 内核只负责「按声明调用处理器 + 落库 + 审计」，安全值本身由场景定义
   * （例如把余额恢复到基线、把单据退回安全状态）。与形态 C 的补偿互补：
   * 补偿回前值，安全回退回一个已知安全值。
   */
  safe_revert?: SafeRevertDeclaration;
  /** `safe_revert` 的别名（两处任选其一，同时声明时以 safe_revert 为准） */
  revert_to_safe?: SafeRevertDeclaration;
}

export interface SafeRevertDeclaration {  /** 场景注册的安全回退处理器名（必须存在，准入期校验） */
  handler: string;
  /** 需要回到安全值的目标清单（仅用于留痕与处理器入参） */
  targets?: string[];
  /** 触发条件：缺省 failed + rejected */
  on?: Array<'failed' | 'rejected'>;
  /**
   * 异常回退的通知对象（角色或指定人）。
   * 声明后由内核在补偿失败 / 安全回退 / 死信 / 审批超时时统一投递，
   * 场景处理器不需要自己通知。
   * 缺失时内核默认通知本租户管理员（并在审计里标注 default），不会静默丢弃。
   */
  notify?: {
    /** 角色（admin / member / viewer），按租户内该角色成员展开 */
    roles?: Role[];
    /** 指定用户 id（必须在同一租户内） */
    users?: string[];
  };
}

/**
 * 场景级模型输出契约（可选）。
 *
 * 只允许「新增字段」或「收窄已有字段」（类型子集、枚举子集、更紧的边界）；
 * 五个全局字段与 params 内部结构锁定，strict / additionalProperties 不可放宽。
 */
export interface ScenarioOutputContract {
  proposal?: {
    /** 新增字段，或对全局字段做收窄（不可删除/放宽） */
    properties?: Record<string, ToolValueSchema>;
    /** 追加必填（与全局必填取并集，不可删减） */
    required?: string[];
    /** 只允许 false */
    additionalProperties?: false;
    /** 只允许 true */
    strict?: true;
  };
}

export type ScenarioHandler = (
  ctx: KernelContext,
  input: Record<string, unknown>,
) => Promise<unknown>;

export interface ScenarioPack {
  manifest: ScenarioManifest;
  handlers: Record<string, ScenarioHandler>;
  /**
   * 调用方显式传入的工作流图（如画布运行时包已按发布版本锁定）。
   * 形态 A 优先使用该图，未传入时才按 manifest 的 workflow_id 回落查库。
   */
  graph?: unknown;
  /**
   * 形态 D 的默认外部事件订阅（发版决定）。
   * 租户可在管理接口里增订/退订，运行期按「默认 ∪ 租户增订 − 租户退订」判定。
   */
  subscriptions?: string[];
  /** 形态 B 的工具处理器：键必须与 manifest.tools[].name 对应 */
  tools?: Record<string, ScenarioToolHandler>;
  /** 写工具回读校验处理器：键必须与声明了 readback=true 的工具名对应 */
  readbacks?: Record<string, ScenarioToolReadback>;
  /** 工具预演处理器：键必须与声明了 preflight.required=true 的工具名对应 */
  preflights?: Record<string, ScenarioToolPreflight>;
  /** 形态 C 的补偿处理器：键必须与 manifest.shapes[].compensate 对应 */
  compensations?: Record<string, CompensationHandler>;
  /** 场景自带的定义装载（如工作流图 upsert）；内核不关心实现 */
  ensureDefinitions?: () => Promise<void>;
}

export interface AdmissionResult {
  admitted: boolean;
  scenarioKey: string;
  version: string;
  shapes: ShapeType[];
  capabilities: CapabilityName[];
  checkedAt: string;
}
