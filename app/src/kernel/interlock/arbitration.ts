import type { ManifestPolicy, PolicyArbitration } from '../contracts';
import { arbitratePolicy, type PolicyEvalContext } from '../policy';
import {
  buildInterlockNamespace,
  evaluateSignalCondition,
  toInterlockTrigger,
} from './conditions';
import { applyInterlockTriggers } from './pure';
import {
  loadApplicableInterlocks,
  persistInterlockOutcome,
  resolvePolicySignals,
} from './store';
import type { InterlockDefinition, InterlockEvaluationResult } from './types';

export interface ArbitrateWithSignalsOptions {
  /** 只做判定：不落求值记录、不建动作（试跑使用） */
  dryRun?: boolean;
  /** 显式关闭落库（默认非 dryRun 时落库） */
  persist?: boolean;
  actorId?: string | null;
}

/**
 * 带工艺机理与安全联锁的策略仲裁。
 *
 * 与纯 `arbitratePolicy` 的唯一区别：先把
 *   - 已发布机理模型输出 → `mechanism.<prefix>.<output>`
 *   - 平台内信号值       → `signal.<key>`
 *   - 联锁求值结果       → `interlock.<key>`
 * 投影进输入，再走同一套规则求值；最后把联锁命中升级为审批/拒绝并落动作。
 *
 * 没有租户上下文时（纯函数单测 / 旧调用方）直接走原路径，保持完全兼容。
 */
export async function arbitratePolicyWithSignals(
  policy: ManifestPolicy,
  input: Record<string, unknown>,
  ctx?: PolicyEvalContext,
  opts?: ArbitrateWithSignalsOptions,
): Promise<PolicyArbitration> {
  if (!ctx?.tenantId) return arbitratePolicy(policy, input, ctx);

  const tenantId = ctx.tenantId;
  const snapshot = await resolvePolicySignals(policy.key, policy.version, input, {
    tenantId,
    scenarioKey: ctx.scenarioKey ?? null,
    instanceId: ctx.instanceId ?? null,
    actor: opts?.actorId ? { id: opts.actorId } : null,
  });

  let definitions: InterlockDefinition[] = [];
  try {
    definitions = await loadApplicableInterlocks({
      tenantId,
      scenarioKey: ctx.scenarioKey ?? null,
      policyKey: policy.key,
      policyVersion: policy.version,
    });
  } catch (err) {
    snapshot.errors.push({
      source: 'safety_interlocks',
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const baseForInterlock = {
    ...input,
    mechanism: snapshot.mechanism,
    signal: snapshot.signal,
  };
  const results: InterlockEvaluationResult[] = definitions.map((definition) => {
    const started = Date.now();
    const evaluation = evaluateSignalCondition(definition.condition, baseForInterlock);
    return {
      definition,
      triggered: evaluation.matched,
      matchedPaths: evaluation.matchedPaths,
      message: evaluation.detail,
      latencyMs: Date.now() - started,
    };
  });

  const enriched: Record<string, unknown> = {
    ...baseForInterlock,
    interlock: buildInterlockNamespace(results),
  };
  const arbitration = await arbitratePolicy(policy, enriched, ctx);

  const triggers = results.filter((result) => result.triggered).map(toInterlockTrigger);
  let actions = [] as Awaited<ReturnType<typeof persistInterlockOutcome>>;
  if (!opts?.dryRun && (opts?.persist ?? true)) {
    actions = await persistInterlockOutcome({
      tenantId,
      scenarioKey: ctx.scenarioKey ?? null,
      instanceId: ctx.instanceId ?? null,
      policyKey: policy.key,
      policyVersion: policy.version,
      decision: arbitration.decision,
      inputDigest: arbitration.inputDigest,
      results,
      signals: snapshot,
      requestedBy: opts?.actorId ?? null,
    });
  }

  return applyInterlockTriggers(arbitration, triggers, actions);
}
