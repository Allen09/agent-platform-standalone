import type {
  AuditApi,
  KernelContext,
  ManifestTool,
  PolicyArbitration,
  PreflightOutcome,
  PreflightRisk,
  ScenarioManifest,
  ScenarioToolHandler,
  ScenarioToolPreflight,
  ScenarioToolReadback,
  ToolApi,
  ToolCallOutcome,
  ToolDescriptor,
  ToolValueSchema,
} from '../contracts';
import { KernelError } from '../errors';
import { arbitratePolicy } from '../policy';
import { acquireToolQps } from '../concurrency';
import { newId, sha256, stableStringify } from '../util';
import { queryDb } from '@/lib/db';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RESULT_BYTES = 64 * 1024;
const MAX_RESULT_BYTES_CAP = 1024 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;
const TRUNCATED_PREVIEW_CHARS = 4_096;

/** 输出统一走一遍 JSON 归一化：既校验可序列化，也截断循环引用 */
function safeSerialize(value: unknown): string {
  const seen = new WeakSet<object>();
  const json = JSON.stringify(value, (_key, item) => {
    if (typeof item === 'bigint') return item.toString();
    if (typeof item === 'function' || typeof item === 'symbol') return undefined;
    if (item && typeof item === 'object') {
      if (seen.has(item as object)) return '[Circular]';
      seen.add(item as object);
    }
    return item;
  });
  return json === undefined ? 'null' : json;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function normalizeOutput(value: unknown): { value: unknown; json: string } {
  const json = safeSerialize(value ?? null);
  try {
    return { value: JSON.parse(json), json };
  } catch {
    throw new KernelError('TOOL_OUTPUT_INVALID', '工具返回值无法归一化为 JSON');
  }
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return true;
  }
}

/**
 * 最小结构校验：类型 / 必填 / 枚举 / 未知字段。
 * 返回错误描述（含字段路径），通过返回 null。
 */
function validateSchema(
  value: unknown,
  schema: ToolValueSchema,
  path: string,
): string | null {
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(value, type))) {
      return `${path} 期望 ${types.join('|')}，实际 ${value === null ? 'null' : typeof value}`;
    }
  }

  if (schema.enum && !schema.enum.some((item) => stableStringify(item) === stableStringify(value))) {
    return `${path} 不在枚举范围内`;
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in record) || record[key] === undefined) {
        return `${path}.${key} 缺失（必填）`;
      }
    }
    const properties = schema.properties ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) return `${path}.${key} 未在 schema 中声明`;
      }
    }
    for (const [key, child] of Object.entries(properties)) {
      if (!(key in record) || record[key] === undefined) continue;
      const message = validateSchema(record[key], child, `${path}.${key}`);
      if (message) return message;
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const message = validateSchema(value[i], schema.items, `${path}[${i}]`);
      if (message) return message;
    }
  }

  return null;
}

function resolveMode(tool: ManifestTool, actionModes: Map<string, 'read' | 'write'>) {
  if (tool.mode) return tool.mode;
  if (tool.action) return actionModes.get(tool.action) ?? 'read';
  return 'read';
}

/** 副作用分级：显式声明优先；缺省由 mode 推导（write → write，read → read） */
function resolveSideEffect(tool: ManifestTool, mode: 'read' | 'write') {
  return tool.side_effect ?? (mode === 'write' ? 'write' : 'read');
}

function describe(
  tool: ManifestTool,
  actionModes: Map<string, 'read' | 'write'>,
): ToolDescriptor {
  const timeoutMs = Math.min(
    Math.max(Number(tool.timeout_ms ?? DEFAULT_TIMEOUT_MS), 100),
    MAX_TIMEOUT_MS,
  );
  const maxResultBytes = Math.min(
    Math.max(Number(tool.max_result_bytes ?? DEFAULT_MAX_RESULT_BYTES), 256),
    MAX_RESULT_BYTES_CAP,
  );
  const mode = resolveMode(tool, actionModes);
  const retry = tool.retry
    ? {
        max_attempts: Math.min(Math.max(Number(tool.retry.max_attempts ?? 1), 1), 5),
        base_delay_ms: Math.min(Math.max(Number(tool.retry.base_delay_ms ?? 200), 10), 10_000),
        max_delay_ms: Math.min(Math.max(Number(tool.retry.max_delay_ms ?? 2_000), 10), 30_000),
        retryable_errors: tool.retry.retryable_errors ?? ['TOOL_TIMEOUT', 'TOOL_EXEC_FAILED'],
      }
    : null;
  const circuitBreaker = tool.circuit_breaker
    ? {
        failure_threshold: Math.min(Math.max(Number(tool.circuit_breaker.failure_threshold ?? 5), 1), 100),
        cooldown_seconds: Math.min(Math.max(Number(tool.circuit_breaker.cooldown_seconds ?? 60), 1), 3600),
      }
    : null;
  const preflight = tool.preflight
    ? {
        required: tool.preflight.required === true,
        ttl_seconds: Math.min(Math.max(Number(tool.preflight.ttl_seconds ?? 300), 1), 86_400),
        timeout_ms: Math.min(Math.max(Number(tool.preflight.timeout_ms ?? DEFAULT_TIMEOUT_MS), 100), MAX_TIMEOUT_MS),
      }
    : null;
  return {
    name: tool.name,
    description: tool.description ?? null,
    action: tool.action ?? null,
    cost: tool.cost ?? 1,
    mode,
    sideEffect: resolveSideEffect(tool, mode),
    riskLevel: tool.risk_level ?? 'medium',
    policy: tool.policy ?? null,
    idempotencyKeyField: tool.idempotency_key_field ?? null,
    maxDelta: tool.max_delta ?? null,
    rateLimit: tool.rate_limit
      ? {
          window_seconds: Math.min(Math.max(Number(tool.rate_limit.window_seconds), 1), 86_400),
          max_calls: Math.min(Math.max(Number(tool.rate_limit.max_calls), 1), 1_000_000),
        }
      : null,
    readback: tool.readback === true,
    retry,
    circuitBreaker,
    preflight,
    timeoutMs,
    maxResultBytes,
    inputSchema: tool.input_schema ?? null,
    outputSchema: tool.output_schema ?? null,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, tool: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new KernelError('TOOL_TIMEOUT', `工具 ${tool} 执行超时（${timeoutMs}ms）`, {
          details: { tool, timeout_ms: timeoutMs },
        }),
      );
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

/**
 * 工具能力（形态 B 的唯一外部动作面，也是内核统一工具出口）。
 *
 * 出口内的固定顺序：
 *   1. 声明判定：工具必须在 manifest.tools 中声明，且 action 仍在 permissions.actions 内；
 *   2. 处理器判定：场景必须注册同名处理器；
 *   3. 入参结构：按 input_schema 校验（类型 / 必填 / 枚举 / 未知字段）；
 *   4. 只读/写：写工具对 viewer 一律拒绝（角色只读）；
 *   5. 执行：按 timeout_ms 超时；
 *   6. 出参结构：归一化为 JSON，按 output_schema 校验；
 *   7. 截断：超过 max_result_bytes 时返回带 preview 的截断结构；
 *   8. 审计：成功 / 失败 / 拒绝都留痕。
 *
 * 这里不判断「这条业务记录归谁」。资源级判断仍由场景处理器通过 ctx.authz.assert 完成，
 * 内核不读取业务表。
 */
/** 指数退避 + 抖动（attempt 从 1 开始，表示第几次重试） */
export function retryDelayMs(
  attempt: number,
  cfg: { base_delay_ms: number; max_delay_ms: number },
  random: () => number = Math.random,
): number {
  const exponential = Math.min(cfg.base_delay_ms * 2 ** (attempt - 1), cfg.max_delay_ms);
  return Math.round(exponential * (0.5 + random() * 0.5));
}

export function createToolsApi(input: {
  scenarioKey: string;
  manifest: ScenarioManifest;
  handlers: Record<string, ScenarioToolHandler>;
  readbacks?: Record<string, ScenarioToolReadback>;
  preflights?: Record<string, ScenarioToolPreflight>;
  getCtx: () => KernelContext;
  audit: Pick<AuditApi, 'append'>;
}): ToolApi {
  const { scenarioKey, manifest, handlers, readbacks, preflights, getCtx, audit } = input;

  const actionModes = new Map<string, 'read' | 'write'>(
    (manifest.permissions?.actions ?? []).map((action) => [action.name, action.mode]),
  );
  const declared = new Map<string, ToolDescriptor>();
  for (const tool of manifest.tools ?? []) {
    declared.set(tool.name, describe(tool, actionModes));
  }

  async function auditSafe(entry: Parameters<AuditApi['append']>[0]): Promise<void> {
    try {
      await audit.append(entry);
    } catch (err) {
      // 审计写失败不能改变调用结论
      console.warn(
        '[kernel/tools] audit failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async function deny(
    action: string,
    tool: string,
    reason: string,
    args?: Record<string, unknown>,
  ): Promise<void> {
    await auditSafe({
      category: 'denied',
      action,
      actor: { id: getCtx().actor.id, role: getCtx().actor.role },
      resourceType: 'kernel_tool',
      resourceId: tool,
      instanceId: getCtx().instanceId,
      result: 'denied',
      payload: {
        scenario_key: scenarioKey,
        tool,
        reason,
        args_digest: sha256(stableStringify(args ?? {})),
      },
    });
  }

  async function authorize(name: string): Promise<ToolDescriptor> {
    const descriptor = declared.get(name);
    if (!descriptor) {
      await deny('tool.not_declared', name, '工具未在 manifest.tools 中声明');
      throw new KernelError('TOOL_NOT_FOUND', `工具未声明：${name}`, {
        details: { scenarioKey, tool: name },
      });
    }
    if (!handlers[name]) {
      await deny('tool.not_authorized', name, '场景未注册该工具处理器');
      throw new KernelError('TOOL_NOT_AUTHORIZED', `工具未授权：${name}`, {
        details: { scenarioKey, tool: name, reason: 'handler_not_registered' },
      });
    }
    if (descriptor.action && !actionModes.has(descriptor.action)) {
      await deny('tool.not_authorized', name, `工具引用的动作未声明：${descriptor.action}`);
      throw new KernelError('TOOL_NOT_AUTHORIZED', `工具未授权：${name}`, {
        details: {
          scenarioKey,
          tool: name,
          action: descriptor.action,
          reason: 'action_not_declared',
        },
      });
    }
    return descriptor;
  }

  /**
   * 写工具出口的策略闸门（内核强制，不可由场景跳过）。
   *
   * 输入 = 工具入参 + 身份/租户/实例上下文；判定统一走 arbitratePolicy：
   *   - allow：继续执行；
   *   - require_approval：不执行，返回需人工确认（软拦截也走这里）；
   *   - reject：不执行，返回拒绝与约束说明。
   * 每次求值都写 policy.gated 审计，供命中率与拒绝原因聚合。
   */
  async function enforceToolPolicy(
    descriptor: ToolDescriptor,
    toolArgs: Record<string, unknown>,
  ): Promise<
    | { ok: true }
    | {
        ok: false;
        code: string;
        message: string;
        arbitration: PolicyArbitration;
        preflight?: PreflightOutcome | null;
      }
  > {
    if (descriptor.sideEffect === 'read') return { ok: true };

    const policyRef = descriptor.policy;
    if (!policyRef) {
      return {
        ok: false,
        code: 'TOOL_POLICY_REJECTED',
        message: `写工具 ${descriptor.name} 未绑定策略，内核拒绝执行`,
        arbitration: {
          decision: 'reject',
          policyKey: '',
          version: 0,
          hits: [],
          inputDigest: sha256(stableStringify(toolArgs)),
          constraintNote: '写工具未绑定策略（准入应已拒绝）',
          approvalRequiredBy: null,
          safetyLevel: descriptor.riskLevel,
          softBlocked: false,
          applicable: true,
        },
      };
    }

    const policy = (manifest.policies ?? []).find((p) => p.key === policyRef.key);
    if (!policy || policy.version !== policyRef.version) {
      return {
        ok: false,
        code: 'TOOL_POLICY_REJECTED',
        message: `写工具 ${descriptor.name} 绑定的策略不可用：${policyRef.key}@${policyRef.version}`,
        arbitration: {
          decision: 'reject',
          policyKey: policyRef.key,
          version: policyRef.version,
          hits: [],
          inputDigest: sha256(stableStringify(toolArgs)),
          constraintNote: '绑定策略缺失或版本不匹配',
          approvalRequiredBy: null,
          safetyLevel: descriptor.riskLevel,
          softBlocked: false,
          applicable: true,
        },
      };
    }

    const ctx = getCtx();
    const arbitration = await arbitratePolicy(policy, {
      ...toolArgs,
      actor_id: ctx.actor.id,
      actor_role: ctx.actor.role,
      tenant_id: ctx.tenantId,
      instance_id: ctx.instanceId,
    }, {
      tenantId: ctx.tenantId,
      scenarioKey: ctx.scenarioKey,
      instanceId: ctx.instanceId,
    });

    // 需要人工确认时，把仍然有效的预演结果一并附上，审批卡可直接引用预期影响 / 差异 / 风险项
    // （只对声明了预演的工具查库，未声明预演的工具保持原有路径）
    const attachedPreflight =
      arbitration.decision === 'require_approval' && descriptor.preflight
        ? await findLatestPreflight(descriptor, toolArgs)
        : null;

    await auditSafe({
      category: arbitration.decision === 'allow' ? 'decision' : 'denied',
      action: 'policy.gated',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'kernel_tool',
      resourceId: descriptor.name,
      instanceId: ctx.instanceId,
      result: arbitration.decision === 'allow' ? 'success' : 'denied',
      payload: {
        gate: 'tool',
        scenario_key: scenarioKey,
        tool: descriptor.name,
        policy_key: policy.key,
        policy_version: policy.version,
        decision: arbitration.decision,
        safety_level: arbitration.safetyLevel,
        approval_required_by: arbitration.approvalRequiredBy,
        soft_blocked: arbitration.softBlocked,
        constraint_note: arbitration.constraintNote,
        hits: arbitration.hits,
        input_digest: arbitration.inputDigest,
        preflight_id: attachedPreflight?.preflightId ?? null,
      },
    });

    if (arbitration.decision === 'allow') return { ok: true };
    if (arbitration.decision === 'require_approval') {
      if (attachedPreflight) {
        await auditSafe({
          category: 'decision',
          action: 'preflight.attached',
          actor: { id: ctx.actor.id, role: ctx.actor.role },
          resourceType: 'kernel_tool',
          resourceId: descriptor.name,
          instanceId: ctx.instanceId,
          payload: {
            scenario_key: scenarioKey,
            tool: descriptor.name,
            preflight_id: attachedPreflight.preflightId,
            expected: attachedPreflight.expected,
            diff: attachedPreflight.diff,
            risks: attachedPreflight.risks,
          },
        });
      }
      return {
        ok: false,
        code: 'TOOL_POLICY_APPROVAL_REQUIRED',
        message: arbitration.constraintNote ?? `工具 ${descriptor.name} 需要人工确认后才能执行`,
        arbitration,
        preflight: attachedPreflight,
      };
    }
    return {
      ok: false,
      code: 'TOOL_POLICY_REJECTED',
      message: arbitration.constraintNote ?? `工具 ${descriptor.name} 被策略拒绝`,
      arbitration,
      preflight: attachedPreflight,
    };
  }

  async function auditGuard(
    action: string,
    descriptor: ToolDescriptor,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const ctx = getCtx();
    await auditSafe({
      category: 'denied',
      action,
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'kernel_tool',
      resourceId: descriptor.name,
      instanceId: ctx.instanceId,
      result: 'denied',
      payload: { scenario_key: scenarioKey, tool: descriptor.name, ...payload },
    });
  }

  async function checkRateLimit(descriptor: ToolDescriptor): Promise<string | null> {
    const limit = descriptor.rateLimit;
    if (!limit) return null;
    const ctx = getCtx();
    const { rows } = await queryDb<{ count: number }>(
      `INSERT INTO kernel_tool_rate_windows (tenant_id, scenario_key, tool, window_start, count)
       VALUES ($1, $2, $3,
               to_timestamp(floor(extract(epoch from now()) / $4) * $4), 1)
       ON CONFLICT (tenant_id, scenario_key, tool, window_start)
       DO UPDATE SET count = kernel_tool_rate_windows.count + 1
       RETURNING count`,
      [ctx.tenantId, scenarioKey, descriptor.name, limit.window_seconds],
    );
    const count = Number(rows[0]?.count ?? 1);
    if (count <= limit.max_calls) return null;
    await auditGuard('tool.rate_limited', descriptor, {
      decision: 'deny',
      window_seconds: limit.window_seconds,
      max_calls: limit.max_calls,
      count,
    });
    return `时间窗内调用次数超限（${count}/${limit.max_calls}）`;
  }

  async function checkBreaker(descriptor: ToolDescriptor): Promise<boolean> {
    if (!descriptor.circuitBreaker) return false;
    const ctx = getCtx();
    const { rows } = await queryDb<{ state: string; next_probe_at: Date | null }>(
      `SELECT state, next_probe_at FROM kernel_tool_breakers
       WHERE tenant_id = $1 AND scenario_key = $2 AND tool = $3`,
      [ctx.tenantId, scenarioKey, descriptor.name],
    );
    const row = rows[0];
    if (!row || row.state !== 'open') return false;
    if (row.next_probe_at && new Date(row.next_probe_at).getTime() > Date.now()) {
      await auditGuard('tool.circuit_open', descriptor, {
        decision: 'deny',
        state: row.state,
        next_probe_at: row.next_probe_at,
      });
      return true;
    }
    // 冷却结束：转半开，放行一次探测
    await queryDb(
      `UPDATE kernel_tool_breakers SET state = 'half_open', updated_at = NOW()
       WHERE tenant_id = $1 AND scenario_key = $2 AND tool = $3`,
      [ctx.tenantId, scenarioKey, descriptor.name],
    );
    await auditGuard('tool.circuit_half_open', descriptor, { decision: 'probe' });
    return false;
  }

  async function breakerFailure(descriptor: ToolDescriptor): Promise<void> {
    const cfg = descriptor.circuitBreaker;
    if (!cfg) return;
    const ctx = getCtx();
    await queryDb(
      `INSERT INTO kernel_tool_breakers
         (tenant_id, scenario_key, tool, state, failure_count, opened_at, next_probe_at, updated_at)
       VALUES ($1, $2, $3, 'closed', 1, NULL, NULL, NOW())
       ON CONFLICT (tenant_id, scenario_key, tool) DO UPDATE SET
         failure_count = kernel_tool_breakers.failure_count + 1,
         state = CASE
           WHEN kernel_tool_breakers.state = 'open' THEN 'open'
           WHEN kernel_tool_breakers.failure_count + 1 >= $4 THEN 'open'
           ELSE kernel_tool_breakers.state END,
         opened_at = CASE
           WHEN kernel_tool_breakers.state <> 'open'
            AND kernel_tool_breakers.failure_count + 1 >= $4 THEN NOW()
           ELSE kernel_tool_breakers.opened_at END,
         next_probe_at = CASE
           WHEN kernel_tool_breakers.state <> 'open'
            AND kernel_tool_breakers.failure_count + 1 >= $4
             THEN NOW() + make_interval(secs => $5)
           ELSE kernel_tool_breakers.next_probe_at END,
         updated_at = NOW()`,
      [ctx.tenantId, scenarioKey, descriptor.name, cfg.failure_threshold, cfg.cooldown_seconds],
    );
  }

  async function breakerSuccess(descriptor: ToolDescriptor): Promise<void> {
    if (!descriptor.circuitBreaker) return;
    const ctx = getCtx();
    await queryDb(
      `INSERT INTO kernel_tool_breakers
         (tenant_id, scenario_key, tool, state, failure_count, opened_at, next_probe_at, updated_at)
       VALUES ($1, $2, $3, 'closed', 0, NULL, NULL, NOW())
       ON CONFLICT (tenant_id, scenario_key, tool) DO UPDATE SET
         state = 'closed', failure_count = 0, opened_at = NULL, next_probe_at = NULL, updated_at = NOW()`,
      [ctx.tenantId, scenarioKey, descriptor.name],
    );
  }

  function checkDelta(
    descriptor: ToolDescriptor,
    args: Record<string, unknown>,
  ): { message: string; meta: Record<string, unknown> } | null {
    const cfg = descriptor.maxDelta;
    if (!cfg) return null;
    const actual = Number(args[cfg.field]);
    const baseline = Number(args[cfg.baseline_field]);
    if (!Number.isFinite(actual) || !Number.isFinite(baseline)) return null;
    const delta = Math.abs(actual - baseline);
    if (delta <= cfg.max) return null;
    return {
      message: `变更幅度超限：|${cfg.field} - ${cfg.baseline_field}| = ${delta} > ${cfg.max}`,
      meta: { field: cfg.field, baseline_field: cfg.baseline_field, delta, max: cfg.max },
    };
  }

  async function beginIdempotency(
    descriptor: ToolDescriptor,
    args: Record<string, unknown>,
  ): Promise<
    | { kind: 'replay'; outcome: ToolCallOutcome }
    | { kind: 'in_flight' }
    | { kind: 'proceed'; key: string }
  > {
    const field = descriptor.idempotencyKeyField as string;
    const raw = args[field];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      throw new KernelError('TOOL_IDEMPOTENCY_KEY_MISSING', `缺少幂等业务键字段：${field}`, {
        details: { tool: descriptor.name, field },
      });
    }
    const key = String(raw);
    const ctx = getCtx();
    const inserted = await queryDb<{ idempotency_key: string }>(
      `INSERT INTO kernel_tool_calls
         (tenant_id, scenario_key, tool, idempotency_key, status, instance_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'pending', $5, NOW(), NOW())
       ON CONFLICT (tenant_id, scenario_key, tool, idempotency_key) DO NOTHING
       RETURNING idempotency_key`,
      [ctx.tenantId, scenarioKey, descriptor.name, key, ctx.instanceId],
    );
    if (inserted.rows[0]) return { kind: 'proceed', key };

    const existing = await queryDb<{ status: string; outcome: Record<string, unknown> | null }>(
      `SELECT status, outcome FROM kernel_tool_calls
       WHERE tenant_id = $1 AND scenario_key = $2 AND tool = $3 AND idempotency_key = $4`,
      [ctx.tenantId, scenarioKey, descriptor.name, key],
    );
    const row = existing.rows[0];
    if (!row || row.status === 'pending') return { kind: 'in_flight' };

    const stored = row.outcome ?? {};
    await auditGuard('tool.idempotent_replay', descriptor, {
      decision: 'replay',
      idempotency_key: key,
      stored_status: row.status,
      instance_id: ctx.instanceId,
    });
    if (row.status === 'succeeded') {
      return {
        kind: 'replay',
        outcome: {
          ok: true,
          tool: descriptor,
          output: stored.output ?? null,
          truncated: stored.truncated === true,
          durationMs: 0,
          replayed: true,
        },
      };
    }
    const error = (stored.error ?? {}) as { code?: string; message?: string };
    return {
      kind: 'replay',
      outcome: {
        ok: false,
        tool: descriptor,
        error: {
          code: error.code ?? 'TOOL_EXEC_FAILED',
          message: error.message ?? '首次调用失败（幂等重放）',
        },
        durationMs: 0,
      },
    };
  }

  async function finishIdempotency(
    descriptor: ToolDescriptor,
    key: string,
    status: 'succeeded' | 'failed',
    outcome: Record<string, unknown>,
  ): Promise<void> {
    const ctx = getCtx();
    await queryDb(
      `UPDATE kernel_tool_calls
       SET status = $5, outcome = $6::jsonb, updated_at = NOW()
       WHERE tenant_id = $1 AND scenario_key = $2 AND tool = $3 AND idempotency_key = $4`,
      [ctx.tenantId, scenarioKey, descriptor.name, key, status, JSON.stringify(outcome)],
    );
  }

  interface PreflightRow {
    id: string;
    tool: string;
    args_digest: string;
    instance_id: string | null;
    expected: Record<string, unknown> | null;
    diff: Array<Record<string, unknown>> | null;
    risks: PreflightRisk[] | null;
    fingerprint: string | null;
    expires_at: Date | string | null;
    duration_ms: number | null;
    created_at: Date | string;
  }

  const PREFLIGHT_COLUMNS = `id, tool, args_digest, instance_id, expected, diff, risks,
    fingerprint, expires_at, duration_ms, created_at`;

  function mapPreflight(row: PreflightRow): PreflightOutcome {
    return {
      ok: true,
      preflightId: row.id,
      tool: row.tool,
      argsDigest: row.args_digest,
      instanceId: row.instance_id,
      expected: row.expected ?? null,
      diff: Array.isArray(row.diff) ? row.diff : [],
      risks: Array.isArray(row.risks) ? row.risks : [],
      fingerprint: row.fingerprint ?? null,
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : '',
      durationMs: Number(row.duration_ms ?? 0),
    };
  }

  /**
   * 查找仍然有效的预演（同租户 + 同场景 + 同工具 + 同入参摘要 + 同实例 + 未过期）。
   * 跨实例复用一律不认，避免把 A 实例的预演结果拿去给 B 实例执行。
   */
  async function findLatestPreflight(
    descriptor: ToolDescriptor,
    toolArgs: Record<string, unknown>,
  ): Promise<PreflightOutcome | null> {
    const ctx = getCtx();
    const argsDigest = sha256(stableStringify(toolArgs));
    const { rows } = await queryDb<PreflightRow>(
      `SELECT ${PREFLIGHT_COLUMNS} FROM kernel_tool_preflights
       WHERE tenant_id = $1 AND scenario_key = $2 AND tool = $3 AND args_digest = $4
         AND instance_id IS NOT DISTINCT FROM $5
         AND status = 'succeeded' AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY created_at DESC LIMIT 1`,
      [ctx.tenantId, scenarioKey, descriptor.name, argsDigest, ctx.instanceId],
    );
    return rows[0] ? mapPreflight(rows[0]) : null;
  }

  /** 是否存在过期 / 失败的预演（用于区分「从未预演」与「预演已过期」） */
  async function findStalePreflight(
    descriptor: ToolDescriptor,
    toolArgs: Record<string, unknown>,
  ): Promise<{ id: string; status: string; expires_at: Date | string | null } | null> {
    const ctx = getCtx();
    const argsDigest = sha256(stableStringify(toolArgs));
    const { rows } = await queryDb<{ id: string; status: string; expires_at: Date | string | null }>(
      `SELECT id, status, expires_at FROM kernel_tool_preflights
       WHERE tenant_id = $1 AND scenario_key = $2 AND tool = $3 AND args_digest = $4
         AND instance_id IS NOT DISTINCT FROM $5
       ORDER BY created_at DESC LIMIT 1`,
      [ctx.tenantId, scenarioKey, descriptor.name, argsDigest, ctx.instanceId],
    );
    return rows[0] ?? null;
  }

  async function insertPreflight(row: {
    id: string;
    descriptor: ToolDescriptor;
    argsDigest: string;
    status: 'succeeded' | 'failed';
    expected?: Record<string, unknown> | null;
    diff?: Array<Record<string, unknown>>;
    risks?: PreflightRisk[];
    fingerprint?: string | null;
    errorCode?: string | null;
    error?: string | null;
    durationMs: number;
    ttlSeconds?: number;
  }): Promise<void> {
    const ctx = getCtx();
    await queryDb(
      `INSERT INTO kernel_tool_preflights
         (id, tenant_id, scenario_key, tool, args_digest, instance_id, status, expected, diff, risks,
          fingerprint, error_code, error, expires_at, duration_ms, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13,
               CASE WHEN $12::text IS NULL AND $14::int IS NOT NULL
                    THEN NOW() + make_interval(secs => $14::int) ELSE NULL END,
               $15, NOW())`,
      [
        row.id,
        ctx.tenantId,
        scenarioKey,
        row.descriptor.name,
        row.argsDigest,
        ctx.instanceId,
        row.status,
        JSON.stringify(row.expected ?? null),
        JSON.stringify(row.diff ?? []),
        JSON.stringify(row.risks ?? []),
        row.fingerprint ?? null,
        row.errorCode ?? null,
        row.error ?? null,
        row.status === 'succeeded' ? (row.ttlSeconds ?? 300) : null,
        row.durationMs,
      ],
    );
  }

  /**
   * 预演（内核契约）：调用场景注册的预演处理器，结果落库 + 审计。
   * 失败 / 超时统一错误码，不回退成跳过。
   */
  async function runPreflight(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<PreflightOutcome> {
    const startedAt = Date.now();
    const toolArgs = args ?? {};
    let descriptor: ToolDescriptor;
    try {
      descriptor = await authorize(name);
    } catch (err) {
      throw err instanceof KernelError
        ? err
        : new KernelError('PREFLIGHT_FAILED', err instanceof Error ? err.message : String(err), {
            details: { scenarioKey, tool: name },
          });
    }
    const handler = preflights?.[name];
    if (!handler) {
      throw new KernelError('PREFLIGHT_NOT_FOUND', `工具 ${name} 未注册预演处理器`, {
        details: { scenarioKey, tool: name },
      });
    }
    if (toolArgs === null || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
      throw new KernelError('TOOL_INPUT_INVALID', '预演入参必须是 JSON 对象', {
        details: { scenarioKey, tool: name },
      });
    }
    const argsJson = safeSerialize(toolArgs);
    if (byteLength(argsJson) > MAX_INPUT_BYTES) {
      throw new KernelError('TOOL_INPUT_INVALID', `预演入参超过上限（${MAX_INPUT_BYTES} 字节）`, {
        details: { scenarioKey, tool: name },
      });
    }
    if (descriptor.inputSchema) {
      const schemaError = validateSchema(toolArgs, descriptor.inputSchema, '$');
      if (schemaError) {
        throw new KernelError('TOOL_INPUT_INVALID', schemaError, {
          details: { scenarioKey, tool: name },
        });
      }
    }

    const ctx = getCtx();
    const argsDigest = sha256(stableStringify(toolArgs));
    const id = newId('pft');
    const timeoutMs = descriptor.preflight?.timeout_ms ?? DEFAULT_TIMEOUT_MS;

    let result: Awaited<ReturnType<ScenarioToolPreflight>>;
    try {
      result = await withTimeout(
        Promise.resolve(handler({ ctx, tool: name, args: toolArgs })),
        timeoutMs,
        name,
      );
    } catch (err) {
      const timedOut = err instanceof KernelError && err.code === 'TOOL_TIMEOUT';
      const code = timedOut ? 'PREFLIGHT_TIMEOUT' : 'PREFLIGHT_FAILED';
      const message = err instanceof Error ? err.message : String(err);
      await insertPreflight({
        id,
        descriptor,
        argsDigest,
        status: 'failed',
        errorCode: code,
        error: message,
        durationMs: Date.now() - startedAt,
      });
      await auditSafe({
        category: 'error',
        action: 'preflight.failed',
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_tool',
        resourceId: name,
        instanceId: ctx.instanceId,
        result: 'failure',
        payload: {
          scenario_key: scenarioKey,
          tool: name,
          preflight_id: id,
          error_code: code,
          error: message,
          args_digest: argsDigest,
        },
      });
      throw new KernelError(code, `工具 ${name} 预演失败：${message}`, {
        details: { scenarioKey, tool: name, preflightId: id, errorCode: code },
      });
    }

    if (result && result.ok === false) {
      const message = result.detail ?? '预演判定为不可执行';
      await insertPreflight({
        id,
        descriptor,
        argsDigest,
        status: 'failed',
        expected: result.expected ?? null,
        diff: result.diff ?? [],
        risks: result.risks ?? [],
        errorCode: 'PREFLIGHT_FAILED',
        error: message,
        durationMs: Date.now() - startedAt,
      });
      await auditSafe({
        category: 'denied',
        action: 'preflight.failed',
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_tool',
        resourceId: name,
        instanceId: ctx.instanceId,
        result: 'denied',
        payload: {
          scenario_key: scenarioKey,
          tool: name,
          preflight_id: id,
          error_code: 'PREFLIGHT_FAILED',
          error: message,
          args_digest: argsDigest,
        },
      });
      throw new KernelError('PREFLIGHT_FAILED', `工具 ${name} 预演失败：${message}`, {
        details: { scenarioKey, tool: name, preflightId: id },
      });
    }

    const expected = result?.expected ?? null;
    const diff = Array.isArray(result?.diff) ? result.diff : [];
    const risks = Array.isArray(result?.risks) ? result.risks : [];
    const fingerprint = result?.fingerprint ?? null;
    await insertPreflight({
      id,
      descriptor,
      argsDigest,
      status: 'succeeded',
      expected,
      diff,
      risks,
      fingerprint,
      durationMs: Date.now() - startedAt,
      ttlSeconds: descriptor.preflight?.ttl_seconds ?? 300,
    });
    await auditSafe({
      category: 'decision',
      action: 'preflight.succeeded',
      actor: { id: ctx.actor.id, role: ctx.actor.role },
      resourceType: 'kernel_tool',
      resourceId: name,
      instanceId: ctx.instanceId,
      result: 'success',
      payload: {
        scenario_key: scenarioKey,
        tool: name,
        preflight_id: id,
        expected,
        diff,
        risks,
        fingerprint,
        args_digest: argsDigest,
        ttl_seconds: descriptor.preflight?.ttl_seconds ?? 300,
      },
    });
    return {
      ok: true,
      preflightId: id,
      tool: name,
      argsDigest,
      instanceId: ctx.instanceId,
      expected,
      diff,
      risks,
      fingerprint,
      expiresAt: new Date(
        Date.now() + (descriptor.preflight?.ttl_seconds ?? 300) * 1000,
      ).toISOString(),
      durationMs: Date.now() - startedAt,
    };
  }

  async function executeWithRetry(
    descriptor: ToolDescriptor,
    name: string,
    toolArgs: Record<string, unknown>,
  ): Promise<{ ok: true; output: unknown; attempts: number } | { ok: false; code: string; message: string; attempts: number }> {
    const maxAttempts = descriptor.retry?.max_attempts ?? 1;
    let attempts = 0;
    let lastCode = 'TOOL_EXEC_FAILED';
    let lastMessage = '工具执行失败';
    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        const output = await withTimeout(
          Promise.resolve(handlers[name]({ ctx: getCtx(), tool: name, args: toolArgs })),
          descriptor.timeoutMs,
          name,
        );
        return { ok: true, output, attempts };
      } catch (err) {
        lastCode = err instanceof KernelError ? err.code : 'TOOL_EXEC_FAILED';
        lastMessage = err instanceof Error ? err.message : String(err);
        const retryable = descriptor.retry?.retryable_errors ?? [];
        if (attempts < maxAttempts && retryable.includes(lastCode)) {
          const delay = retryDelayMs(attempts, descriptor.retry as { base_delay_ms: number; max_delay_ms: number });
          await auditGuard('tool.retried', descriptor, {
            decision: 'retry',
            attempt: attempts,
            error_code: lastCode,
            delay_ms: delay,
          });
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        break;
      }
    }
    return { ok: false, code: lastCode, message: lastMessage, attempts };
  }

  async function runReadback(
    descriptor: ToolDescriptor,
    toolArgs: Record<string, unknown>,
    output: unknown,
  ): Promise<{ error: { code: string; message: string } | null; observed: unknown }> {
    if (!descriptor.readback) return { error: null, observed: null };
    const fn = readbacks?.[descriptor.name];
    if (!fn) {
      return {
        error: { code: 'TOOL_READBACK_MISMATCH', message: '未注册回读处理器，无法确认写入结果' },
        observed: null,
      };
    }
    const result = await fn({ ctx: getCtx(), tool: descriptor.name, args: toolArgs, output });
    if (result.ok) return { error: null, observed: result.observed ?? null };
    await auditGuard('tool.readback_failed', descriptor, {
      decision: 'deny',
      detail: result.detail ?? null,
      observed: result.observed ?? null,
    });
    return {
      error: {
        code: 'TOOL_READBACK_MISMATCH',
        message: result.detail ?? '回读结果与写入不一致，进入回退分支',
      },
      observed: result.observed ?? null,
    };
  }

  async function call(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<ToolCallOutcome> {
    const startedAt = Date.now();
    const toolArgs = args ?? {};
    const elapsed = () => Date.now() - startedAt;

    let descriptor: ToolDescriptor;
    try {
      descriptor = await authorize(name);
    } catch (err) {
      return {
        ok: false,
        tool: null,
        error: {
          code: err instanceof KernelError ? err.code : 'TOOL_NOT_AUTHORIZED',
          message: err instanceof Error ? err.message : String(err),
        },
        durationMs: elapsed(),
      };
    }

    // ---- 入参结构 ----
    if (toolArgs === null || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
      return fail(descriptor, 'TOOL_INPUT_INVALID', '入参必须是 JSON 对象', elapsed());
    }
    const argsJson = safeSerialize(toolArgs);
    if (byteLength(argsJson) > MAX_INPUT_BYTES) {
      return fail(
        descriptor,
        'TOOL_INPUT_INVALID',
        `入参超过上限（${MAX_INPUT_BYTES} 字节）`,
        elapsed(),
      );
    }
    if (descriptor.inputSchema) {
      const schemaError = validateSchema(toolArgs, descriptor.inputSchema, '$');
      if (schemaError) {
        return fail(descriptor, 'TOOL_INPUT_INVALID', schemaError, elapsed());
      }
    }

    // ---- 只读 / 写 ----
    const actor = getCtx().actor;
    if (descriptor.mode === 'write' && actor.role === 'viewer') {
      await deny('tool.mode_forbidden', name, '只读角色不能调用写工具', toolArgs);
      return fail(descriptor, 'TOOL_MODE_FORBIDDEN', '只读角色不能调用写工具', elapsed());
    }

    const isWrite = descriptor.sideEffect !== 'read';

    // ---- 工具 QPS 闸门（租户 + 场景，全类型调用；超限快速拒绝） ----
    // 与业务计量配额分开：这里只做并发保护，不计费、不占配额。
    try {
      await acquireToolQps({
        tenantId: getCtx().tenantId,
        scenarioKey,
        tool: name,
        actor: { id: actor.id, role: actor.role },
      });
    } catch (err) {
      return fail(
        descriptor,
        err instanceof KernelError ? err.code : 'TOOL_QPS_EXCEEDED',
        err instanceof Error ? err.message : String(err),
        elapsed(),
      );
    }

    // ---- 速率限制（前置，不消耗幂等键） ----
    if (isWrite && descriptor.rateLimit) {
      const limited = await checkRateLimit(descriptor);
      if (limited) return fail(descriptor, 'TOOL_RATE_LIMITED', limited, elapsed());
    }

    // ---- 熔断（前置） ----
    if (isWrite && descriptor.circuitBreaker) {
      const open = await checkBreaker(descriptor);
      if (open) return fail(descriptor, 'TOOL_CIRCUIT_OPEN', '工具处于熔断冷却期，暂不执行', elapsed());
    }

    // ---- 单次变更幅度（前置） ----
    if (isWrite && descriptor.maxDelta) {
      const delta = checkDelta(descriptor, toolArgs);
      if (delta) {
        await auditGuard('tool.delta_exceeded', descriptor, { decision: 'deny', ...delta.meta });
        return fail(descriptor, 'TOOL_DELTA_EXCEEDED', delta.message, elapsed());
      }
    }

    // ---- 策略闸门（写/破坏性工具强制，不可跳过） ----
    const gate = await enforceToolPolicy(descriptor, toolArgs);
    if (!gate.ok) {
      return fail(descriptor, gate.code, gate.message, elapsed(), gate.arbitration, false, gate.preflight ?? null);
    }

    // ---- 预演强制点（声明 preflight.required 的写/破坏性工具） ----
    // 未预演 / 预演已过期 / 预演失败过：一律拒绝执行，不回退成跳过。
    let preflightUsed: PreflightOutcome | null = null;
    if (isWrite && descriptor.preflight?.required) {
      preflightUsed = await findLatestPreflight(descriptor, toolArgs);
      if (!preflightUsed) {
        const stale = await findStalePreflight(descriptor, toolArgs);
        const expired = Boolean(stale?.expires_at && new Date(stale.expires_at).getTime() <= Date.now());
        await auditGuard('tool.preflight_required', descriptor, {
          decision: 'deny',
          reason: stale ? (expired ? 'expired' : stale.status) : 'not_preflighted',
          stale_preflight_id: stale?.id ?? null,
        });
        return fail(
          descriptor,
          expired ? 'PREFLIGHT_EXPIRED' : 'TOOL_PREFLIGHT_REQUIRED',
          expired
            ? `工具 ${descriptor.name} 的预演已过期，必须重新预演后再执行`
            : `工具 ${descriptor.name} 声明必须先预演，未预演不允许执行`,
          elapsed(),
        );
      }
    }

    // ---- 工具级幂等（同一场景同工具同业务键只执行一次） ----
    let idemKey: string | null = null;
    if (isWrite && descriptor.idempotencyKeyField) {
      let idem;
      try {
        idem = await beginIdempotency(descriptor, toolArgs);
      } catch (err) {
        return fail(
          descriptor,
          err instanceof KernelError ? err.code : 'TOOL_INPUT_INVALID',
          err instanceof Error ? err.message : String(err),
          elapsed(),
        );
      }
      if (idem.kind === 'replay') return idem.outcome;
      if (idem.kind === 'in_flight') {
        return fail(descriptor, 'TOOL_IN_FLIGHT', '同一业务键的调用正在执行中，请稍后重试', elapsed());
      }
      idemKey = idem.key;
    }

    const finalizeFailure = async (
      code: string,
      message: string,
      revertRequired = false,
    ): Promise<ToolCallOutcome> => {
      if (idemKey) {
        await finishIdempotency(descriptor, idemKey, 'failed', { ok: false, error: { code, message } }).catch(
          (err) => console.warn('[kernel/tools] idempotency finalize failed:', err),
        );
      }
      if (isWrite && descriptor.circuitBreaker) await breakerFailure(descriptor);
      return fail(descriptor, code, message, elapsed(), null, revertRequired);
    };

    // ---- 执行（超时） ----
    // 统一计量：先预扣（tool_calls 记调用事实，cost_units 记成本），
    // 执行成功提交成本、失败释放成本；调用事实无论成败都成立。
    // （测试桩上下文可能没有 meter，此时跳过计量，不影响工具语义）
    const meter = (getCtx() as { meter?: KernelContext['meter'] }).meter ?? null;
    let callReservation: Awaited<ReturnType<KernelContext['meter']['reserve']>> | null = null;
    let costReservation: Awaited<ReturnType<KernelContext['meter']['reserve']>> | null = null;
    if (meter) {
      try {
        callReservation = await meter.reserve('tool_calls', 1);
        costReservation = await meter.reserve('cost_units', descriptor.cost);
      } catch (err) {
        return finalizeFailure(
          err instanceof KernelError ? err.code : 'TOOL_EXEC_FAILED',
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    // ---- 执行（超时 + 按错误类型重试 + 指数退避抖动） ----
    const exec = await executeWithRetry(descriptor, name, toolArgs);
    let rawOutput: unknown;
    if (!exec.ok) {
      if (meter && callReservation) {
        await meter.commit(callReservation).catch((meterErr) => console.warn('[kernel/tools] meter commit failed:', meterErr));
      }
      if (meter && costReservation) {
        await meter.release(costReservation).catch((meterErr) => console.warn('[kernel/tools] meter release failed:', meterErr));
      }
      await auditSafe({
        category: 'error',
        action: 'tool.failed',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_tool',
        resourceId: name,
        instanceId: getCtx().instanceId,
        result: 'failure',
        payload: {
          scenario_key: scenarioKey,
          tool: name,
          mode: descriptor.mode,
          args_digest: sha256(stableStringify(toolArgs)),
          error_code: exec.code,
          error: exec.message,
          attempts: exec.attempts,
          duration_ms: elapsed(),
        },
      });
      return finalizeFailure(exec.code, exec.message);
    }
    rawOutput = exec.output;

    // ---- 出参结构 ----
    let normalized: { value: unknown; json: string };
    try {
      normalized = normalizeOutput(rawOutput);
    } catch (err) {
      await auditSafe({
        category: 'error',
        action: 'tool.failed',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_tool',
        resourceId: name,
        instanceId: getCtx().instanceId,
        result: 'failure',
        payload: {
          scenario_key: scenarioKey,
          tool: name,
          mode: descriptor.mode,
          error_code: 'TOOL_OUTPUT_INVALID',
          error: err instanceof Error ? err.message : String(err),
        },
      });
      return finalizeFailure(
        'TOOL_OUTPUT_INVALID',
        err instanceof Error ? err.message : String(err),
      );
    }
    if (descriptor.outputSchema) {
      const schemaError = validateSchema(normalized.value, descriptor.outputSchema, '$');
      if (schemaError) {
        await auditSafe({
          category: 'error',
          action: 'tool.failed',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_tool',
          resourceId: name,
          instanceId: getCtx().instanceId,
          result: 'failure',
          payload: {
            scenario_key: scenarioKey,
            tool: name,
            mode: descriptor.mode,
            error_code: 'TOOL_OUTPUT_INVALID',
            error: schemaError,
          },
        });
        return finalizeFailure('TOOL_OUTPUT_INVALID', schemaError);
      }
    }

    // ---- 截断 ----
    const bytes = byteLength(normalized.json);
    const truncated = bytes > descriptor.maxResultBytes;
    const output = truncated
      ? {
          truncated: true,
          reason: 'RESULT_TOO_LARGE',
          original_bytes: bytes,
          limit_bytes: descriptor.maxResultBytes,
          preview: normalized.json.slice(0, TRUNCATED_PREVIEW_CHARS),
        }
      : normalized.value;

    // ---- 回读校验（写工具声明 readback 时强制） ----
    const readback = await runReadback(descriptor, toolArgs, output);
    if (readback.error) {
      // 已经写入外部系统：调用事实与成本照常记账，避免「失败但已产生副作用」漏计
      if (meter && callReservation) {
        await meter.commit(callReservation).catch((meterErr) => console.warn('[kernel/tools] meter commit failed:', meterErr));
      }
      if (meter && costReservation) {
        await meter.commit(costReservation).catch((meterErr) => console.warn('[kernel/tools] meter commit failed:', meterErr));
      }
      return finalizeFailure(readback.error.code, readback.error.message, true);
    }

    // ---- 预演一致性：预演指纹 vs 回读指纹 ----
    // 一致 → preflight.matched；不一致 → PREFLIGHT_MISMATCH 并进入回退分支（不假装成功）。
    if (preflightUsed) {
      const observed = (readback.observed ?? null) as { fingerprint?: unknown } | null;
      const observedFingerprint =
        observed && typeof observed === 'object' && typeof observed.fingerprint === 'string'
          ? observed.fingerprint
          : null;
      const comparable = Boolean(preflightUsed.fingerprint && observedFingerprint);
      const matched = !comparable || preflightUsed.fingerprint === observedFingerprint;
      await auditSafe({
        category: matched ? 'decision' : 'denied',
        action: matched ? 'preflight.matched' : 'preflight.mismatch',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_tool',
        resourceId: name,
        instanceId: getCtx().instanceId,
        result: matched ? 'success' : 'denied',
        payload: {
          scenario_key: scenarioKey,
          tool: name,
          preflight_id: preflightUsed.preflightId,
          compared: comparable,
          preflight_fingerprint: preflightUsed.fingerprint,
          observed_fingerprint: observedFingerprint,
          expected: preflightUsed.expected,
          risks: preflightUsed.risks,
        },
      });
      if (!matched) {
        if (meter && callReservation) {
          await meter.commit(callReservation).catch((meterErr) => console.warn('[kernel/tools] meter commit failed:', meterErr));
        }
        if (meter && costReservation) {
          await meter.commit(costReservation).catch((meterErr) => console.warn('[kernel/tools] meter commit failed:', meterErr));
        }
        return finalizeFailure(
          'PREFLIGHT_MISMATCH',
          `预演结果与实际执行不一致（${preflightUsed.fingerprint} != ${observedFingerprint}），进入回退分支`,
          true,
        );
      }
    }

    // ---- 成功收尾：幂等结果落库 + 熔断复位 ----
    if (idemKey) {
      await finishIdempotency(descriptor, idemKey, 'succeeded', { ok: true, output, truncated }).catch(
        (err) => console.warn('[kernel/tools] idempotency finalize failed:', err),
      );
    }
    if (isWrite && descriptor.circuitBreaker) await breakerSuccess(descriptor);

    if (meter && callReservation) {
      await meter.commit(callReservation).catch((meterErr) => console.warn('[kernel/tools] meter commit failed:', meterErr));
    }
    if (meter && costReservation) {
      await meter.commit(costReservation).catch((meterErr) => console.warn('[kernel/tools] meter commit failed:', meterErr));
    }

    await auditSafe({
      category: 'decision',
      action: 'tool.invoked',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_tool',
      resourceId: name,
      instanceId: getCtx().instanceId,
      payload: {
        scenario_key: scenarioKey,
        tool: name,
        mode: descriptor.mode,
        cost: descriptor.cost,
        args_digest: sha256(stableStringify(toolArgs)),
        result_digest: sha256(normalized.json),
        result_bytes: bytes,
        truncated,
        duration_ms: elapsed(),
      },
    });

    return {
      ok: true,
      tool: descriptor,
      output,
      truncated,
      durationMs: elapsed(),
      attempts: exec.attempts,
      replayed: false,
    };
  }

  async function fail(
    descriptor: ToolDescriptor,
    code: string,
    message: string,
    durationMs: number,
    policy?: PolicyArbitration | null,
    revertRequired = false,
    preflight?: PreflightOutcome | null,
  ): Promise<ToolCallOutcome> {
    await auditSafe({
      category: 'error',
      action: 'tool.failed',
      actor: { id: getCtx().actor.id, role: getCtx().actor.role },
      resourceType: 'kernel_tool',
      resourceId: descriptor.name,
      instanceId: getCtx().instanceId,
      result: 'failure',
      payload: {
        scenario_key: scenarioKey,
        tool: descriptor.name,
        mode: descriptor.mode,
        side_effect: descriptor.sideEffect,
        risk_level: descriptor.riskLevel,
        error_code: code,
        error: message,
        policy_decision: policy?.decision ?? null,
        policy_key: policy?.policyKey ?? null,
        preflight_id: preflight?.preflightId ?? null,
        revert_required: revertRequired,
        duration_ms: durationMs,
      },
    });
    return {
      ok: false,
      tool: descriptor,
      error: { code, message },
      policy: policy ?? null,
      preflight: preflight ?? null,
      revertRequired,
      durationMs,
    };
  }

  return {
    authorize,

    call,

    preflight: runPreflight,

    latestPreflight(name, args) {
      const descriptor = declared.get(name);
      if (!descriptor) return Promise.resolve(null);
      return findLatestPreflight(descriptor, args ?? {});
    },

    async invoke(name, args) {
      const outcome = await call(name, args);
      if (!outcome.ok) {
        throw new KernelError(
          outcome.error.code as KernelError['code'],
          outcome.error.message,
          { details: { scenarioKey, tool: name } },
        );
      }
      return outcome.output;
    },

    list() {
      return Array.from(declared.values());
    },
  };
}
