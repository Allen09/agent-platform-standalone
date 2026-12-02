import { assertTablesExist, queryDb } from '@/lib/db';
import {
  KERNEL_API_VERSION,
  KERNEL_CAPABILITIES,
  SHAPE_AVAILABILITY,
  SHAPE_REQUIRED_CAPABILITIES,
  UNAVAILABLE_CAPABILITIES,
  type AdmissionResult,
  type CapabilityName,
  type ManifestStep,
  type ManifestTool,
  type ScenarioManifest,
  type ScenarioPack,
} from '../contracts';
import { KernelError } from '../errors';
import { loadManifestKnownPolicies, loadManifestPolicyBodies, validateManifestPolicyBindings } from '../policy';
import { validateFlowComposition } from '../flow';
import { validateToolAdapter } from '../adapters/tool-adapter';
import { validateScenarioOutputContract } from '../proposal/contract';
import { ensureQuotaPolicies } from '../quota';
import { satisfiesKernelApi } from '../util';

const KEY_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/;
const SEMVER = /^\d+\.\d+\.\d+$/;

function fail(
  code: ConstructorParameters<typeof KernelError>[0],
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new KernelError(code, message, { details });
}

function checkStep(manifest: ScenarioManifest, step: ManifestStep): void {
  const where = { scenarioKey: manifest.key, stepId: step.id };
  if (!step.id) fail('MANIFEST_INVALID', '步骤缺少 id', where);

  const availability = SHAPE_AVAILABILITY[step.type];
  if (!availability) fail('MANIFEST_INVALID', `未知形态：${step.type}`, where);
  if (!availability.available) {
    fail('SHAPE_NOT_AVAILABLE', `形态 ${step.type}（${availability.label}）计划于 ${availability.since} 开放，K1 不可用`, {
      ...where,
      shape: step.type,
    });
  }

  if (step.type === 'A' && !step.workflow_id) {
    fail('SHAPE_CONTRACT_VIOLATION', '形态 A 步骤必须声明 workflow_id', where);
  }
  if (step.type === 'B' && !step.handler) {
    fail('SHAPE_CONTRACT_VIOLATION', '形态 B 步骤必须声明 handler', where);
  }
  // D/F 与 B 一致：运行时由场景提供的 handler 驱动，没有 handler 就没有可执行的语义
  if ((step.type === 'D' || step.type === 'F') && !step.handler) {
    fail('SHAPE_CONTRACT_VIOLATION', `形态 ${step.type} 步骤必须声明 handler`, where);
  }
  if (step.type === 'E' && !step.assignee) {
    fail('SHAPE_CONTRACT_VIOLATION', '形态 E 步骤必须声明 assignee', where);
  }
  if (step.type === 'C' && !step.compensate) {
    fail('SHAPE_CONTRACT_VIOLATION', '形态 C 步骤必须声明 compensate', where);
  }
  // 形态 C 既要有正向处理器，也要有反向补偿处理器；缺任何一半都不是完整长事务
  if (step.type === 'C' && !step.handler) {
    fail('SHAPE_CONTRACT_VIOLATION', '形态 C 步骤必须声明 handler（正向动作）', where);
  }
  // 不可逆动作不允许注册成补偿步骤：准入期直接拦住，避免运行期出现「假补偿」
  if (step.irreversible && step.compensate) {
    fail('COMPENSATION_IRREVERSIBLE', `步骤声明为不可逆，不能再注册补偿：${step.id}`, {
      ...where,
      compensate: step.compensate,
    });
  }
  if (step.timeout_seconds !== undefined && step.timeout_seconds < 0) {
    fail('MANIFEST_INVALID', 'timeout_seconds 不能为负', where);
  }
  for (const target of [step.on_success, step.on_approve, step.on_reject]) {
    if (target && !manifest.states.includes(target)) {
      fail('MANIFEST_INVALID', `状态目标不在 states 白名单内：${target}`, where);
    }
  }
}

/**
 * 执行护栏声明校验（P0-3）：形态侧只做声明，内核保证声明完整可用。
 *
 *   - 写 / 破坏性工具必须声明幂等业务键字段，否则同一动作会被重复下发；
 *   - 声明 readback 的工具必须注册同名回读处理器，否则「校验」是假的；
 *   - 破坏性副作用必须显式标注 high/critical 风险，供策略与审批统一使用；
 *   - 幅度 / 速率 / 重试 / 熔断的数值必须合法，避免声明了却永不触发。
 */
function validateToolGuardrails(manifest: ScenarioManifest, pack: ScenarioPack): void {
  const schemaFields = (tool: ManifestTool): Set<string> =>
    new Set(Object.keys(tool.input_schema?.properties ?? {}));

  for (const tool of manifest.tools ?? []) {
    const where = { tool: tool.name };
    const mode = tool.mode ?? 'read';
    const sideEffect = tool.side_effect ?? (mode === 'write' ? 'write' : 'read');
    const isWrite = sideEffect !== 'read';

    if (tool.side_effect && !['read', 'write', 'destructive'].includes(tool.side_effect)) {
      fail('MANIFEST_INVALID', `工具 ${tool.name} 的 side_effect 非法：${tool.side_effect}`, where);
    }
    if (tool.version !== undefined && !SEMVER.test(tool.version)) {
      fail(
        'MANIFEST_INVALID',
        `工具 ${tool.name} 的契约版本必须是语义化版本（x.y.z）：${tool.version}`,
        where,
      );
    }
    if (tool.risk_level && !['low', 'medium', 'high', 'critical'].includes(tool.risk_level)) {
      fail('MANIFEST_INVALID', `工具 ${tool.name} 的 risk_level 非法：${tool.risk_level}`, where);
    }
    if (sideEffect === 'destructive' && !['high', 'critical'].includes(tool.risk_level ?? '')) {
      fail(
        'MANIFEST_MISSING_DECLARATION',
        `破坏性工具 ${tool.name} 必须声明 risk_level 为 high/critical`,
        where,
      );
    }

    // 外部适配器的写操作必须按写工具声明，并且必须声明回读：
    // 否则「写入外部系统后确认结果」可以被声明成只读工具绕过去。
    if (tool.adapter?.kind === 'external' && tool.adapter.operation === 'write') {
      if (!isWrite) {
        fail(
          'MANIFEST_INVALID',
          `工具 ${tool.name} 的外部适配器声明了写操作，但工具未按写工具声明（mode=write 或 side_effect=write/destructive）`,
          where,
        );
      }
      if (tool.readback !== true) {
        fail(
          'MANIFEST_MISSING_DECLARATION',
          `外部写工具 ${tool.name} 必须声明 readback: true（写后回读不可绕过）`,
          where,
        );
      }
    }

    if (isWrite) {
      const field = tool.idempotency_key_field;
      if (!field || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(field)) {
        fail(
          'MANIFEST_MISSING_DECLARATION',
          `写工具 ${tool.name} 必须声明 idempotency_key_field（业务键字段名）`,
          where,
        );
      }
      if (tool.input_schema && !schemaFields(tool).has(field as string)) {
        fail(
          'MANIFEST_INVALID',
          `工具 ${tool.name} 的幂等键字段未在 input_schema.properties 中声明：${field}`,
          { ...where, field },
        );
      }
    }

    if (tool.readback === true && !pack.readbacks?.[tool.name]) {
      fail('HANDLER_NOT_FOUND', `工具 ${tool.name} 声明了回读，但未注册回读处理器`, where);
    }

    if (tool.preflight) {
      if (tool.preflight.required === true && !pack.preflights?.[tool.name]) {
        fail('HANDLER_NOT_FOUND', `工具 ${tool.name} 声明了必须预演，但未注册预演处理器`, where);
      }
      if (!isWrite && tool.preflight.required === true) {
        fail('MANIFEST_INVALID', `只读工具 ${tool.name} 不需要强制预演`, where);
      }
      const ttl = tool.preflight.ttl_seconds;
      if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > 86_400)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 preflight.ttl_seconds 必须在 1..86400 之间`, where);
      }
      const timeout = tool.preflight.timeout_ms;
      if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 100 || timeout > 60_000)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 preflight.timeout_ms 必须在 100..60000 之间`, where);
      }
    }

    if (tool.max_delta) {
      const { field, baseline_field: baselineField, max } = tool.max_delta;
      if (!field || !baselineField) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 max_delta 缺少字段名`, where);
      }
      if (!(Number(max) > 0)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 max_delta.max 必须为正数`, where);
      }
      const fields = schemaFields(tool);
      if (tool.input_schema && (!fields.has(field) || !fields.has(baselineField))) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 max_delta 字段未在 input_schema 中声明`, {
          ...where,
          field,
          baseline_field: baselineField,
        });
      }
    }

    if (tool.rate_limit) {
      const { window_seconds: windowSeconds, max_calls: maxCalls } = tool.rate_limit;
      if (!Number.isInteger(Number(windowSeconds)) || Number(windowSeconds) < 1) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 rate_limit.window_seconds 必须为正整数`, where);
      }
      if (!Number.isInteger(Number(maxCalls)) || Number(maxCalls) < 1) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 rate_limit.max_calls 必须为正整数`, where);
      }
    }

    if (tool.retry) {
      const attempts = tool.retry.max_attempts;
      if (attempts !== undefined && (!Number.isInteger(attempts) || attempts < 1 || attempts > 5)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 retry.max_attempts 必须在 1..5 之间`, where);
      }
      const base = tool.retry.base_delay_ms;
      const cap = tool.retry.max_delay_ms;
      if (base !== undefined && !(Number(base) > 0)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 retry.base_delay_ms 必须为正数`, where);
      }
      if (cap !== undefined && !(Number(cap) > 0)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 retry.max_delay_ms 必须为正数`, where);
      }
      if (base !== undefined && cap !== undefined && Number(cap) < Number(base)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 retry.max_delay_ms 不能小于 base_delay_ms`, where);
      }
    }

    if (tool.circuit_breaker) {
      const threshold = tool.circuit_breaker.failure_threshold;
      const cooldown = tool.circuit_breaker.cooldown_seconds;
      if (threshold !== undefined && (!Number.isInteger(threshold) || threshold < 1)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 circuit_breaker.failure_threshold 必须为正整数`, where);
      }
      if (cooldown !== undefined && (!Number.isInteger(cooldown) || cooldown < 1)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 的 circuit_breaker.cooldown_seconds 必须为正整数`, where);
      }
    }
  }
}

/**
 * 声明式状态机校验（P1-6）：场景只声明转换表，内核运行期强制。
 *
 *   - from / to 必须在 states 内；
 *   - event 不能为空，同一 (from, event) 不能映射到多个目标（否则运行期有歧义）；
 *   - guard 必须是可求值的规则（字段 + 算子）。
 * 未声明 transitions 的历史 manifest 跳过（退化为只校验状态白名单）。
 */
function validateStateMachine(manifest: ScenarioManifest): void {
  const transitions = manifest.transitions ?? [];
  if (transitions.length === 0) return;
  if (!manifest.states?.length) {
    fail('MANIFEST_INVALID', '声明了 transitions 但 states 为空');
  }
  const seen = new Set<string>();
  for (const item of transitions) {
    const where = { transition: item };
    if (!item.from || !manifest.states.includes(item.from)) {
      fail('MANIFEST_INVALID', `转换起点不在 states 内：${item.from}`, where);
    }
    if (!item.to || !manifest.states.includes(item.to)) {
      fail('MANIFEST_INVALID', `转换目标不在 states 内：${item.to}`, where);
    }
    if (!item.event || typeof item.event !== 'string') {
      fail('MANIFEST_INVALID', '状态转换必须声明 event', where);
    }
    const signature = `${item.from}|${item.event}`;
    if (seen.has(signature)) {
      fail('MANIFEST_INVALID', `同一状态与事件存在多条转换（运行期有歧义）：${signature}`, where);
    }
    seen.add(signature);
    if (item.guard) {
      if (!item.guard.field || !item.guard.op) {
        fail('MANIFEST_INVALID', `转换守卫缺少 field / op：${signature}`, where);
      }
      const ops = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains', 'exists', 'absent'];
      if (!ops.includes(item.guard.op)) {
        fail('MANIFEST_INVALID', `转换守卫算子非法：${item.guard.op}`, where);
      }
    }
  }
}

/**
 * 场景准入（「新增场景不改内核代码」的守门人）。
 *
 * 三类拒绝：
 *   1. 缺声明 → MANIFEST_MISSING_DECLARATION（能力/处理器/审批/补偿没写清）
 *   2. 能力冲突 → ACTION_CONFLICT / RESOURCE_TYPE_CONFLICT（和已准入场景抢同一动作）
 *   3. 越权声明 → SCOPE_VIOLATION（建了非 scn_<key>_* 表、动他人资源类型）
 *
 * 准入失败会写入 kernel_scenario_registry(status='rejected', last_error) 后抛错，
 * 保证「为什么没准进」在库里可查，而不是只在日志里。
 */
export async function admitScenario(
  pack: ScenarioPack,
  opts?: {
    enforcePolicy?: boolean;
    /**
     * 只校验不落库（画布保存时的导出校验）：
     *   - 不写 kernel_scenario_registry（成功/失败都不落）；
     *   - 其余校验（形态/流程/能力/策略/工具/状态机/冲突/表存在性）全部保留，
     *     保证「导出结果能被现有准入校验通过」不是一句空话。
     */
    dryRun?: boolean;
  },
): Promise<AdmissionResult> {
  const manifest = pack.manifest;

  const reject = async (err: KernelError): Promise<never> => {
    if (opts?.dryRun) throw err;
    try {
      await queryDb(
        `INSERT INTO kernel_scenario_registry
           (scenario_key, version, kernel_api, primary_shape, manifest, status, enabled, last_error, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,'rejected',FALSE,$6,NOW())
         ON CONFLICT (scenario_key) DO UPDATE
           SET version = EXCLUDED.version,
               kernel_api = EXCLUDED.kernel_api,
               primary_shape = EXCLUDED.primary_shape,
               manifest = EXCLUDED.manifest,
               status = 'rejected',
               last_error = EXCLUDED.last_error,
               updated_at = NOW()`,
        [
          manifest?.key ?? 'unknown',
          manifest?.version ?? '0.0.0',
          manifest?.kernel_api ?? '*',
          manifest?.primary_shape ?? 'A',
          JSON.stringify(manifest ?? {}),
          `${err.code}: ${err.message}`,
        ],
      );
    } catch {
      // 记录拒绝失败不覆盖原始错误
    }
    throw err;
  };

  try {
    // ---------- 1. 基本声明 ----------
    if (!manifest || typeof manifest !== 'object') {
      fail('MANIFEST_INVALID', 'manifest 缺失');
    }
    if (!KEY_PATTERN.test(manifest.key)) {
      fail('MANIFEST_INVALID', `场景 key 不合法：${manifest.key}（要求 domain.action 形式）`);
    }
    if (!SEMVER.test(manifest.version)) {
      fail('MANIFEST_INVALID', `version 必须是语义化版本：${manifest.version}`);
    }
    if (!satisfiesKernelApi(manifest.kernel_api, KERNEL_API_VERSION)) {
      fail('MANIFEST_INVALID', `kernel_api 区间不满足当前内核：${manifest.kernel_api} vs ${KERNEL_API_VERSION}`);
    }
    // 场景级模型输出契约：只能收窄全局契约；与工具 input_schema 不得同名冲突
    const contractErrors = validateScenarioOutputContract(manifest);
    if (contractErrors.length > 0) {
      fail('MANIFEST_INVALID', `模型输出契约不合法：${contractErrors[0]}`, {
        scenarioKey: manifest.key,
        errors: contractErrors,
      });
    }
    if (!manifest.states?.length || !manifest.states.includes(manifest.initial_state)) {
      fail('MANIFEST_INVALID', 'states 为空或 initial_state 不在 states 内');
    }
    if (manifest.terminal_states?.some((s) => !manifest.states.includes(s))) {
      fail('MANIFEST_INVALID', 'terminal_states 必须是 states 的子集');
    }
    validateStateMachine(manifest);
    if (!pack.handlers[manifest.entry]) {
      fail('HANDLER_NOT_FOUND', `入口处理器未注册：${manifest.entry}`);
    }
    if (manifest.approval_handler && !pack.handlers[manifest.approval_handler]) {
      fail('HANDLER_NOT_FOUND', `审批处理器未注册：${manifest.approval_handler}`);
    }

    // ---------- 安全回退声明（回到安全值） ----------
    // 安全值由场景声明与实现；内核只在失败时调用并留痕，所以处理器必须真实存在。
    const safeRevert = manifest.safe_revert ?? manifest.revert_to_safe;
    if (safeRevert) {
      if (!safeRevert.handler || typeof safeRevert.handler !== 'string') {
        fail('MANIFEST_MISSING_DECLARATION', 'safe_revert.handler 未声明');
      }
      if (!pack.handlers[safeRevert.handler]) {
        fail('HANDLER_NOT_FOUND', `安全回退处理器未注册：${safeRevert.handler}`, {
          handler: safeRevert.handler,
        });
      }
      if (
        safeRevert.on &&
        safeRevert.on.some((item) => item !== 'failed' && item !== 'rejected')
      ) {
        fail('MANIFEST_INVALID', `safe_revert.on 只允许 failed / rejected：${safeRevert.on.join(',')}`);
      }
      // 通知对象：缺失合法（内核默认通知租户管理员），但声明了就必须可解析
      if (safeRevert.notify !== undefined) {
        const notify = safeRevert.notify;
        if (!notify || typeof notify !== 'object') {
          fail('MANIFEST_INVALID', 'safe_revert.notify 必须是对象');
        }
        const roles = notify.roles ?? [];
        const users = notify.users ?? [];
        if (!Array.isArray(roles) || !Array.isArray(users)) {
          fail('MANIFEST_INVALID', 'safe_revert.notify.roles / users 必须是数组');
        }
        if (roles.length === 0 && users.length === 0) {
          fail(
            'MANIFEST_INVALID',
            'safe_revert.notify 至少声明一个角色或指定人；不声明请整体省略（内核默认通知本租户管理员）',
          );
        }
        const invalidRole = roles.find((role) => !['admin', 'member', 'viewer'].includes(String(role)));
        if (invalidRole) {
          fail('MANIFEST_INVALID', `safe_revert.notify.roles 含非法角色：${String(invalidRole)}`);
        }
        if (users.some((user) => typeof user !== 'string' || user.trim() === '')) {
          fail('MANIFEST_INVALID', 'safe_revert.notify.users 必须是用户 id 字符串');
        }
        if (roles.length + users.length > 20) {
          fail('MANIFEST_INVALID', 'safe_revert.notify 最多声明 20 个角色 / 指定人');
        }
      }
    }

    // ---------- 2. 形态与能力 ----------
    const shapes = manifest.shapes ?? [];
    if (shapes.length === 0) {
      fail('MANIFEST_MISSING_DECLARATION', 'manifest.shapes 不能为空');
    }
    const stepIds = new Set<string>();
    for (const step of shapes) {
      if (stepIds.has(step.id)) fail('MANIFEST_INVALID', `步骤 id 重复：${step.id}`);
      stepIds.add(step.id);
      checkStep(manifest, step);
    }
    if (!shapes.some((s) => s.type === manifest.primary_shape)) {
      fail('SHAPE_CONTRACT_VIOLATION', 'primary_shape 未出现在 shapes 中');
    }

    // ---------- 2.1 声明式流程与组合合法性 ----------
    // 非法组合（B 内嵌 C、嵌套过深、步骤/处理器缺失）必须在准入期失败，
    // 不能等到运行到一半才由某个形态发现。
    validateFlowComposition(pack);
    for (const step of shapes) {
      if (step.approval_step && !shapes.some((s) => s.id === step.approval_step && s.type === 'E')) {
        fail('SHAPE_CONTRACT_VIOLATION', `approval_step 未指向 E 步骤：${step.approval_step}`, {
          stepId: step.id,
        });
      }
      if (step.handler && !pack.handlers[step.handler]) {
        fail('HANDLER_NOT_FOUND', `步骤处理器未注册：${step.handler}`, { stepId: step.id });
      }
      if (step.compensate && !pack.compensations?.[step.compensate]) {
        fail('COMPENSATION_HANDLER_NOT_FOUND', `补偿处理器未注册：${step.compensate}`, {
          stepId: step.id,
          handler: step.compensate,
        });
      }
    }

    const declared = new Set<CapabilityName>(manifest.capabilities ?? []);
    for (const cap of declared) {
      if (!KERNEL_CAPABILITIES.includes(cap)) {
        fail('MANIFEST_INVALID', `未知能力：${cap}`);
      }
      if (UNAVAILABLE_CAPABILITIES.includes(cap)) {
        fail('CAPABILITY_UNAVAILABLE', `能力 ${cap} 尚未实现，K1 不接受声明`, { capability: cap });
      }
    }
    for (const step of shapes) {
      for (const cap of SHAPE_REQUIRED_CAPABILITIES[step.type]) {
        if (!declared.has(cap)) {
          fail('MANIFEST_MISSING_DECLARATION', `形态 ${step.type} 需要能力 ${cap}，manifest 未声明`, {
            stepId: step.id,
            capability: cap,
          });
        }
      }
    }

    // ---------- 3. 权限 / 策略 / 审计 / 配额 ----------
    const actions = manifest.permissions?.actions ?? [];
    if (actions.length === 0) {
      fail('MANIFEST_MISSING_DECLARATION', 'permissions.actions 为空：场景必须声明可执行动作');
    }
    const actionNames = new Set<string>();
    for (const action of actions) {
      if (actionNames.has(action.name)) fail('MANIFEST_INVALID', `动作重复声明：${action.name}`);
      if (action.mode !== 'read' && action.mode !== 'write') {
        fail('MANIFEST_INVALID', `动作 mode 非法：${action.name}`);
      }
      actionNames.add(action.name);
    }
    const resourceTypes = manifest.permissions.resource_types ?? [];
    if (resourceTypes.length === 0) {
      fail('MANIFEST_MISSING_DECLARATION', 'permissions.resource_types 为空');
    }
    if (manifest.permissions.org_scope && manifest.permissions.org_field !== 'org_unit_id') {
      fail('SCOPE_VIOLATION', '声明了 org_scope 但 org_field 不是 org_unit_id');
    }

    // ---------- 3.1 工具白名单（形态 B） ----------
    const tools = manifest.tools ?? [];
    const toolNames = new Set<string>();
    for (const tool of tools) {
      if (!tool.name || !/^[a-z][a-z0-9_.]*$/.test(tool.name)) {
        fail('MANIFEST_INVALID', `工具名不合法：${tool.name ?? '(空)'}`);
      }
      if (toolNames.has(tool.name)) fail('MANIFEST_INVALID', `工具重复声明：${tool.name}`);
      toolNames.add(tool.name);
      if (!pack.tools?.[tool.name]) {
        fail('HANDLER_NOT_FOUND', `工具处理器未注册：${tool.name}`, { tool: tool.name });
      }
      if (tool.action && !actionNames.has(tool.action)) {
        fail('MANIFEST_INVALID', `工具 ${tool.name} 引用的动作未声明：${tool.action}`, {
          tool: tool.name,
          action: tool.action,
        });
      }
      if (tool.cost !== undefined && !(tool.cost > 0)) {
        fail('MANIFEST_INVALID', `工具成本必须为正数：${tool.name}`);
      }
      // 通用适配器：非法/越权声明在准入期失败，并给出可读原因。
      const adapterIssue = validateToolAdapter(manifest.key, tool.name, tool.adapter);
      if (adapterIssue) {
        fail(adapterIssue.code, adapterIssue.message, { tool: tool.name });
      }
    }
    if (tools.length > 0 && !declared.has('tools')) {
      fail('MANIFEST_MISSING_DECLARATION', '声明了工具但未声明 tools 能力');
    }

    // ---------- 3.2 数据集绑定（P1.1） ----------
    const datasets = manifest.datasets ?? [];
    const datasetKeys = new Set<string>();
    for (const binding of datasets) {
      if (typeof binding.key !== 'string' || !/^[a-z][a-z0-9_.-]{1,127}$/.test(binding.key)) {
        fail('MANIFEST_INVALID', `数据集 key 不合法：${String(binding.key ?? '(空)')}`);
      }
      if (!Number.isInteger(binding.version) || binding.version < 1) {
        fail('MANIFEST_INVALID', `数据集版本号必须为正整数：${binding.key}`);
      }
      if (datasetKeys.has(binding.key)) {
        fail('MANIFEST_INVALID', `数据集重复绑定：${binding.key}`);
      }
      datasetKeys.add(binding.key);
      if (binding.max_rows !== undefined && !(binding.max_rows > 0)) {
        fail('MANIFEST_INVALID', `数据集 max_rows 必须为正数：${binding.key}`);
      }
      if (binding.max_scan_bytes !== undefined && !(binding.max_scan_bytes > 0)) {
        fail('MANIFEST_INVALID', `数据集 max_scan_bytes 必须为正数：${binding.key}`);
      }
    }
    if (datasets.length > 0 && !declared.has('datasets')) {
      fail('MANIFEST_MISSING_DECLARATION', '声明了数据集但未声明 datasets 能力');
    }
    if (declared.has('datasets') && datasets.length === 0) {
      fail('MANIFEST_MISSING_DECLARATION', '声明 datasets 能力但未绑定任何数据集');
    }
    for (const tool of tools) {
      if (tool.name.startsWith('kernel.')) {
        fail('MANIFEST_INVALID', `工具名使用内核保留前缀：${tool.name}`);
      }
    }

    const policyKeys = new Set<string>();
    for (const policy of manifest.policies ?? []) {
      if (policyKeys.has(`${policy.key}@${policy.version}`)) {
        fail('MANIFEST_INVALID', `策略版本重复：${policy.key}@${policy.version}`);
      }
      if (!Number.isInteger(policy.version) || policy.version < 1) {
        fail('MANIFEST_INVALID', `策略版本号必须为正整数：${policy.key}`);
      }
      policyKeys.add(`${policy.key}@${policy.version}`);
    }

    const auditCategories = new Set((manifest.audit_events ?? []).map((e) => e.category));
    for (const required of ['created', 'state_changed', 'denied', 'decision'] as const) {
      if (!auditCategories.has(required)) {
        fail('MANIFEST_MISSING_DECLARATION', `审计事件缺少类别：${required}`);
      }
    }
    if (shapes.some((s) => s.type === 'C') && !auditCategories.has('compensated')) {
      fail('MANIFEST_MISSING_DECLARATION', '包含形态 C 但未声明 compensated 审计类别');
    }

    if ((manifest.quotas ?? []).length > 0 && !declared.has('quota')) {
      fail('MANIFEST_MISSING_DECLARATION', '声明了配额但未声明 quota 能力');
    }
    for (const quota of manifest.quotas ?? []) {
      if (!(quota.limit > 0)) fail('MANIFEST_INVALID', `配额上限必须为正：${quota.metric}`);
      if (!['reject', 'queue', 'alert'].includes(quota.action)) {
        fail('MANIFEST_INVALID', `配额动作非法：${quota.action}`);
      }
    }

    // ---------- 3.1 策略闸门绑定（P0：写工具没有策略 → 准入直接失败） ----------
    // 对历史已批准版本（1.0.0 等不可改写的快照）跳过此校验，
    // 由调用方显式传 enforcePolicy=false；新版本一律强制。
    if (opts?.enforcePolicy !== false) {
      // 策略库表化后：manifest 可以只引用 policyKey@version，定义在库里。
      // 库里查不到的部分再回落到内联声明（保证旧场景不需要改包）。
      const knownRefs = await loadManifestKnownPolicies(manifest);
      const policyBodies = await loadManifestPolicyBodies(manifest);
      const issues = validateManifestPolicyBindings(manifest, knownRefs, policyBodies);
      if (issues.length > 0) {
        const first = issues[0];
        fail(
          first.code === 'POLICY_GATE_MISSING' || first.code === 'POLICY_BINDING_MISSING'
            ? 'MANIFEST_MISSING_DECLARATION'
            : 'MANIFEST_INVALID',
          first.message,
          { issues, tool: first.tool ?? null },
        );
      }
      validateToolGuardrails(manifest, pack);
    }

    // ---------- 4. 表范围（越权声明） ----------
    const expectedPrefix = `scn_${manifest.key.replace(/\./g, '_')}_`;
    for (const table of manifest.tables ?? []) {
      if (!table.startsWith(expectedPrefix)) {
        fail('SCOPE_VIOLATION', `场景只允许建 ${expectedPrefix}* 表，但声明了 ${table}`, { table });
      }
    }
    if ((manifest.tables ?? []).length === 0 && datasets.length === 0) {
      fail('MANIFEST_MISSING_DECLARATION', 'manifest.tables 为空：场景必须声明自己的表');
    }
    await assertTablesExist(manifest.tables);

    // ---------- 5. 指标注册表 ----------
    const metrics = manifest.metrics ?? [];
    if (metrics.length > 0) {
      const { rows } = await queryDb<{ metric: string }>(
        `SELECT metric FROM kernel_metric_registry WHERE metric = ANY($1)`,
        [metrics],
      );
      const known = new Set(rows.map((r) => r.metric));
      const missing = metrics.filter((m) => !known.has(m));
      if (missing.length > 0) {
        fail('MANIFEST_MISSING_DECLARATION', `指标未注册：${missing.join(', ')}（先写入 kernel_metric_registry）`, {
          metrics: missing,
        });
      }
    }

    // ---------- 6. 与已准入场景的冲突 ----------
    const { rows: others } = await queryDb<{ scenario_key: string; manifest: ScenarioManifest }>(
      `SELECT scenario_key, manifest FROM kernel_scenario_registry
       WHERE scenario_key <> $1 AND status = 'active'`,
      [manifest.key],
    );
    for (const other of others) {
      const otherManifest = other.manifest;
      const otherActions = new Set((otherManifest?.permissions?.actions ?? []).map((a) => a.name));
      for (const action of actionNames) {
        if (otherActions.has(action)) {
          fail('ACTION_CONFLICT', `动作 ${action} 已被场景 ${other.scenario_key} 占用`, {
            action,
            conflictingScenario: other.scenario_key,
          });
        }
      }
      const otherResources = new Set(otherManifest?.permissions?.resource_types ?? []);
      for (const rt of resourceTypes) {
        if (otherResources.has(rt)) {
          fail('RESOURCE_TYPE_CONFLICT', `资源类型 ${rt} 已被场景 ${other.scenario_key} 占用`, {
            resourceType: rt,
            conflictingScenario: other.scenario_key,
          });
        }
      }
    }

    // ---------- 7. 通过：落注册表 + 配额策略 + 场景定义 ----------
    const result: AdmissionResult = {
      admitted: true,
      scenarioKey: manifest.key,
      version: manifest.version,
      shapes: Array.from(new Set(shapes.map((s) => s.type))),
      capabilities: Array.from(declared),
      checkedAt: new Date().toISOString(),
    };
    if (opts?.dryRun) return result;

    await queryDb(
      `INSERT INTO kernel_scenario_registry
         (scenario_key, version, kernel_api, primary_shape, shapes, capabilities, manifest,
          status, enabled, last_error, admitted_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,'active',TRUE,NULL,NOW(),NOW())
       ON CONFLICT (scenario_key) DO UPDATE
         SET version = EXCLUDED.version,
             kernel_api = EXCLUDED.kernel_api,
             primary_shape = EXCLUDED.primary_shape,
             shapes = EXCLUDED.shapes,
             capabilities = EXCLUDED.capabilities,
             manifest = EXCLUDED.manifest,
             status = 'active',
             enabled = TRUE,
             last_error = NULL,
             admitted_at = NOW(),
             updated_at = NOW()`,
      [
        manifest.key,
        manifest.version,
        manifest.kernel_api,
        manifest.primary_shape,
        JSON.stringify(manifest.shapes),
        JSON.stringify(manifest.capabilities),
        JSON.stringify(manifest),
      ],
    );
    await ensureQuotaPolicies(manifest);
    if (pack.ensureDefinitions) {
      await pack.ensureDefinitions();
    }

    return result;
  } catch (err) {
    if (err instanceof KernelError) {
      return reject(err);
    }
    return reject(
      new KernelError('MANIFEST_INVALID', err instanceof Error ? err.message : '准入校验失败', { cause: err }),
    );
  }
}
