/**
 * 治理内核公开入口。
 *
 * 允许被以下层引用：
 * - shapes/*（形态实现）
 * - scenarios/*（场景包）
 * - app/api/*（路由）
 *
 * 内核内部模块之间可以互相引用；内核不得反向 import shapes / scenarios，也不得 import
 * 任何 `app/api/v1/workflows/*`（形态 A 适配器除外，它在 shapes 层）。
 */
export * from './contracts';
export { KernelError, isKernelError, toErrorResponse, type KernelErrorCode } from './errors';
export { verifyTenantAuditChain, type TenantAuditVerifyResult } from './audit';
export { admitScenario } from './scenario/admission';
export {
  MAX_FLOW_DEPTH,
  executeFlow,
  resolveFlow,
  validateFlowComposition,
  type FlowExecutionResult,
} from './flow';
export {
  createKernelContext,
  invokeHandler,
  resumeScenario,
  startScenario,
  type KernelRefs,
  type ResumeScenarioResult,
  type StartScenarioResult,
} from './runtime';
export {
  findAdmittedPack,
  getAdmittedPack,
  listAdmittedPacks,
  listAdmittedVersions,
  registerAdmittedPack,
  resetAdmittedPacksForTest,
} from './registry';
export { ensureQuotaPolicies } from './quota';
export {
  loadPolicyFromDb,
  previewPolicy,
  arbitratePolicy,
  validatePolicyCondition,
  evaluatePolicyCondition,
  type PolicyDecision,
  type PolicyDraft,
  type PolicyEvalContext,
  type PolicyPreview,
  type PolicyRuleEvaluation,
  type PolicyCondition,
  type ConditionEvaluation,
  type AggregateDetail,
} from './policy';
export {
  EVENT_KEY_PATTERN,
  declaredSubscriptions,
  deleteTenantEventSubscription,
  listTenantEventSubscriptions,
  resolveEffectiveSubscriptions,
  setTenantEventSubscription,
  type EffectiveSubscriptions,
  type TenantEventSubscriptionRow,
} from './scenario/subscriptions';
export {
  decideSubscriptionChange,
  getSubscriptionApprovalSetting,
  getSubscriptionChange,
  listSubscriptionChanges,
  resolveSubscriptionApprover,
  setSubscriptionApprovalSetting,
  submitSubscriptionChange,
  type DecideResult,
  type SubmitResult,
  type SubscriptionApprovalSetting,
  type SubscriptionChangeRow,
} from './scenario/subscription-approval';
export {
  DEFAULT_MASKING_RULES,
  MASK_TYPES,
  listMaskingRules,
  maskDeep,
  maskResponse,
  maskValue,
  setMaskingRule,
  type MaskType,
  type MaskedResult,
  type MaskingRule,
} from './masking';
export {
  RETENTION_RESOURCES,
  listRetentionPolicies,
  runRetention,
  setRetentionPolicy,
  type RetentionAction,
  type RetentionPolicy,
  type RetentionResource,
  type RetentionRunResult,
} from './retention';
export {
  DEFAULT_GRAY_POLICY,
  approveVersion,
  ensureScenarioVersion,
  getActiveGrayVersion,
  getCurrentVersion,
  getGrayPolicy,
  getTenantScenarioSetting,
  grayBucket,
  isScenarioEnabledForTenant,
  listVersions,
  manifestChecksum,
  pauseGrayVersion,
  recordGrayEvent,
  recordScenarioAdmissionError,
  resolveScenarioVersion,
  resumeGrayVersion,
  rollbackGrayVersion,
  rollbackVersion,
  setGrayPercent,
  setScenarioPlatformEnabled,
  setTenantScenarioEnabled,
  setTenantVersion,
  setVersionEnabled,
  updateGrayPolicy,
  type GrayPolicy,
  type ResolvedScenarioVersion,
  type ScenarioVersionRow,
} from './scenario/versions';
export {
  collectVersionMetrics,
  evaluateGrayHealth,
  observeGray,
  type GrayEvaluation,
  type GrayObservation,
  type VersionMetrics,
} from './scenario/gray';
export { KERNEL_API_VERSION as KERNEL_VERSION } from './contracts';
