import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOUNDED_LOOP_CEILING, createLoopGuard } from '../shapes/b-bounded-loop/guard';
import {
  EVENT_REACTOR_CEILING,
  isStaleEvent,
  normalizeEventBudget,
  reactorStatus,
} from '../shapes/d-event-reactor/bounds';
import {
  BATCH_SWEEP_CEILING,
  batchStatusOf,
  normalizeBatchBudget,
  precheckBatch,
} from '../shapes/f-batch-sweep/bounds';
import {
  SHAPE_AVAILABILITY,
  SHAPE_REQUIRED_CAPABILITIES,
  UNAVAILABLE_CAPABILITIES,
  type AuditAppendInput,
  type KernelContext,
  type PolicyArbitration,
  type ScenarioManifest,
  type ScenarioPack,
} from './contracts';
import { KernelError, toErrorResponse } from './errors';
import { resolveFlow, validateFlowComposition } from './flow';
import { arbitratePolicy, createPolicyApi, previewPolicy, validateManifestPolicyBindings, validatePolicyCondition } from './policy';
import { evaluateRuleState } from './policy/conditions';
import { applyConfidenceGate, policyDigestOf, validateProposalShape } from './proposal';
import { createSandboxApi } from './sandbox';
import { createToolsApi, retryDelayMs } from './tools';
import { satisfiesKernelApi, sha256, stableStringify } from './util';

// ============ 契约常量 ============

test('K4 开放形态 C；A/B/D/E/F 保持开放', () => {
  assert.equal(SHAPE_AVAILABILITY.A.available, true);
  assert.equal(SHAPE_AVAILABILITY.B.available, true, 'K2 应开放形态 B');
  assert.equal(SHAPE_AVAILABILITY.E.available, true);
  assert.equal(SHAPE_AVAILABILITY.D.available, true, 'K3 应开放形态 D');
  assert.equal(SHAPE_AVAILABILITY.F.available, true, 'K3 应开放形态 F');
  assert.equal(SHAPE_AVAILABILITY.C.available, true, 'K4 应开放形态 C');
});

test('形态 D/F 的最低能力要求覆盖 jobs，F 额外要求 quota', () => {
  for (const cap of ['instances', 'identity', 'authz', 'audit', 'jobs', 'trace'] as const) {
    assert.ok(SHAPE_REQUIRED_CAPABILITIES.D.includes(cap), `D 缺少 ${cap}`);
    assert.ok(SHAPE_REQUIRED_CAPABILITIES.F.includes(cap), `F 缺少 ${cap}`);
  }
  assert.ok(SHAPE_REQUIRED_CAPABILITIES.F.includes('quota'), 'F 缺少 quota');
});

test('形态 B 的最低能力要求覆盖工具、配额、缓存与策略', () => {
  for (const cap of ['tools', 'quota', 'cache', 'policy', 'audit', 'instances'] as const) {
    assert.ok(SHAPE_REQUIRED_CAPABILITIES.B.includes(cap), `B 缺少 ${cap}`);
  }
});

test('补偿能力已实现，不再属于不可用能力', () => {
  assert.deepEqual(UNAVAILABLE_CAPABILITIES, []);
  assert.ok(SHAPE_REQUIRED_CAPABILITIES.C.includes('compensation'));
  assert.ok(SHAPE_REQUIRED_CAPABILITIES.C.includes('approval'));
});

test('形态 A/E 的最低能力要求覆盖实例、审计与 trace', () => {
  for (const cap of ['instances', 'identity', 'authz', 'audit', 'trace'] as const) {
    assert.ok(SHAPE_REQUIRED_CAPABILITIES.A.includes(cap), `A 缺少 ${cap}`);
  }
  for (const cap of ['approval', 'identity', 'authz', 'audit', 'jobs', 'trace'] as const) {
    assert.ok(SHAPE_REQUIRED_CAPABILITIES.E.includes(cap), `E 缺少 ${cap}`);
  }
});

// ============ kernel_api 区间 ============

test('satisfiesKernelApi 正确解析区间', () => {
  assert.equal(satisfiesKernelApi('>=1.0.0 <2.0.0', '1.0.0'), true);
  assert.equal(satisfiesKernelApi('>=1.0.0 <2.0.0', '1.5.2'), true);
  assert.equal(satisfiesKernelApi('>=1.0.0 <2.0.0', '2.0.0'), false);
  assert.equal(satisfiesKernelApi('>=2.0.0', '1.0.0'), false);
  assert.equal(satisfiesKernelApi('=1.0.0', '1.0.0'), true);
  assert.equal(satisfiesKernelApi('=1.0.0', '1.0.1'), false);
  assert.equal(satisfiesKernelApi('^1.0.0', '1.9.0'), true);
  assert.equal(satisfiesKernelApi('^1.0.0', '2.0.0'), false);
});

// ============ 策略求值（纯函数） ============

const manifest = {
  key: 'expense.reimburse',
  policies: [
    {
      key: 'expense.rules',
      version: 1,
      rules: [
        { field: 'amount_cents', op: 'gt', value: 0, message: '金额必须大于 0' },
        { field: 'amount_cents', op: 'lte', value: 5_000_000, message: '金额超限' },
      ],
      default: 'reject',
    },
  ],
} as unknown as ScenarioManifest;

const policy = createPolicyApi({ scenarioKey: manifest.key, manifest });

test('策略通过：无命中返回 pass，并给出输入摘要', async () => {
  const result = await policy.evaluate('expense.rules', 1, { amount_cents: 128800 });
  assert.equal(result.decision, 'pass');
  assert.deepEqual(result.hits, []);
  assert.equal(result.inputDigest, sha256(stableStringify({ amount_cents: 128800 })));
});

test('策略拒绝：金额为 0 命中 gt 规则', async () => {
  const result = await policy.evaluate('expense.rules', 1, { amount_cents: 0 });
  assert.equal(result.decision, 'reject');
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].message, '金额必须大于 0');
});

test('策略拒绝：超过上限命中 lte 规则', async () => {
  const result = await policy.evaluate('expense.rules', 1, { amount_cents: 5_000_001 });
  assert.equal(result.decision, 'reject');
  assert.equal(result.hits.length, 1);
});

test('策略拒绝：非数值按违反处理（保守）', async () => {
  const result = await policy.evaluate('expense.rules', 1, { amount_cents: 'abc' });
  assert.equal(result.decision, 'reject');
  assert.ok(result.hits.length >= 1);
});

test('策略版本不匹配：抛 POLICY_VERSION_UNPINNED', async () => {
  await assert.rejects(
    () => policy.evaluate('expense.rules', 2, { amount_cents: 1 }),
    (err: unknown) => err instanceof KernelError && err.code === 'POLICY_VERSION_UNPINNED',
  );
});

test('未声明策略：抛 POLICY_NOT_FOUND', async () => {
  await assert.rejects(
    () => policy.evaluate('unknown.rules', 1, {}),
    (err: unknown) => err instanceof KernelError && err.code === 'POLICY_NOT_FOUND',
  );
});

// ============ 策略试跑（纯函数，无副作用） ============

test('试跑：无命中直接放行，不走默认分支', async () => {
  const preview = await previewPolicy(
    { key: 'expense.rules', version: 1, rules: manifest.policies[0].rules, default: 'reject' },
    { amount_cents: 128800 },
  );
  assert.equal(preview.decision, 'pass');
  assert.equal(preview.decisionSource, 'no_hits_pass');
  assert.equal(preview.defaultApplied, false);
  assert.equal(preview.defaultDecision, 'reject');
  assert.equal(preview.hits.length, 0);
  assert.equal(preview.rules.length, 2);
  assert.ok(preview.rules.every((rule) => rule.matched === false));
});

test('试跑：命中规则时返回默认分支与命中明细', async () => {
  const preview = await previewPolicy(
    { key: 'expense.rules', version: 1, rules: manifest.policies[0].rules, default: 'need_approval' },
    { amount_cents: 0 },
  );
  assert.equal(preview.decision, 'need_approval');
  assert.equal(preview.decisionSource, 'default');
  assert.equal(preview.defaultApplied, true);
  assert.equal(preview.hits.length, 1);
  assert.equal(preview.hits[0].ruleIndex, 0);
  assert.equal(preview.hits[0].field, 'amount_cents');
  assert.equal(preview.rules[0].matched, true);
  assert.equal(preview.rules[1].matched, false);
});

test('试跑：候选规则与当前版本互不影响（纯函数）', async () => {
  const candidate = [{ field: 'amount_cents', op: 'lte' as const, value: 100, message: '候选收紧' }];
  const preview = await previewPolicy(
    { key: 'expense.rules', version: 2, rules: candidate, default: 'reject' },
    { amount_cents: 128800 },
  );
  assert.equal(preview.version, 2);
  assert.equal(preview.decision, 'reject');
  assert.equal(preview.hits[0].message, '候选收紧');
  // 当前策略定义未被修改
  assert.equal(manifest.policies[0].rules.length, 2);
});

// ============ 错误映射 ============

test('KernelError 映射为稳定 HTTP 状态与错误码', () => {
  const { status, body } = toErrorResponse(
    new KernelError('APPROVAL_FORBIDDEN', '无权处理该审批单', { details: { approvalId: 'x' } }),
  );
  assert.equal(status, 403);
  assert.equal(body.code, 'APPROVAL_FORBIDDEN');
  assert.equal(body.msg, '无权处理该审批单');
});

test('未知异常映射为 500 INTERNAL_ERROR', () => {
  const { status, body } = toErrorResponse(new Error('boom'));
  assert.equal(status, 500);
  assert.equal(body.code, 'INTERNAL_ERROR');
});

// ============ 序列化稳定性（审计哈希链依赖） ============

test('stableStringify 与键顺序无关', () => {
  const a = stableStringify({ b: 1, a: { d: 2, c: 3 } });
  const b = stableStringify({ a: { c: 3, d: 2 }, b: 1 });
  assert.equal(a, b);
  assert.equal(sha256(a), sha256(b));
});

// ============ 形态 B：有界判定（纯函数） ============

test('形态 B 预算只能收紧，不能突破内核上限', () => {
  const guard = createLoopGuard({ maxSteps: 999, maxToolCalls: 999 });
  assert.equal(guard.budget.maxSteps, BOUNDED_LOOP_CEILING.maxSteps);
  assert.equal(guard.budget.maxToolCalls, BOUNDED_LOOP_CEILING.maxToolCalls);

  const tightened = createLoopGuard({ maxSteps: 2, maxToolCalls: 1, maxDurationMs: 1000 });
  assert.equal(tightened.budget.maxSteps, 2);
  assert.equal(tightened.budget.maxToolCalls, 1);
  assert.equal(tightened.budget.maxDurationMs, 1000);
});

test('形态 B 触顶步数：下一轮开始前返回 step_limit', () => {
  const guard = createLoopGuard({ maxSteps: 2 });
  assert.equal(guard.beginTurn('a'), null);
  assert.equal(guard.beginTurn('b'), null);
  assert.equal(guard.beforeTurn(), 'step_limit');
});

test('形态 B 超时：按注入时钟判定', () => {
  let now = 0;
  const guard = createLoopGuard({ maxDurationMs: 1000 }, () => now);
  assert.equal(guard.beforeTurn(), null);
  now = 1000;
  assert.equal(guard.beforeTurn(), 'timeout');
});

test('形态 B 工具调用次数与预算分别触顶', () => {
  const toolGuard = createLoopGuard({ maxToolCalls: 1 });
  assert.equal(toolGuard.beforeToolCall(), null);
  toolGuard.recordToolCall(1);
  assert.equal(toolGuard.beforeToolCall(), 'tool_call_limit');

  const budgetGuard = createLoopGuard({ maxCostUnits: 5 });
  budgetGuard.recordToolCall(5);
  assert.equal(budgetGuard.overBudget(), true);
  assert.equal(budgetGuard.beforeToolCall(), 'budget_limit');
});

test('形态 B 重复动作判定为死循环', () => {
  const guard = createLoopGuard({ repeatThreshold: 3 });
  assert.equal(guard.beginTurn('same'), null);
  assert.equal(guard.beginTurn('same'), null);
  assert.equal(guard.beginTurn('same'), 'loop_detected');
});

test('形态 B 连续相同结果判定为无进展', () => {
  const guard = createLoopGuard({ maxNoProgressSteps: 2 });
  assert.equal(guard.recordResult('r1'), null);
  assert.equal(guard.recordResult('r1'), 'no_progress');
});

// ============ 工具授权：内核层拒绝并留痕 ============

const toolManifest = {
  key: 'demo.loop',
  permissions: {
    resource_types: ['demo_item'],
    actions: [{ name: 'demo.read', mode: 'read' }],
  },
  tools: [
    { name: 'demo.search', action: 'demo.read', cost: 2, description: '检索' },
    { name: 'demo.missing', action: 'demo.read' },
  ],
} as unknown as ScenarioManifest;

function createToolFixture(options?: {
  manifest?: ScenarioManifest;
  handlers?: Record<string, (input: { args: Record<string, unknown> }) => Promise<unknown>>;
  role?: string;
}) {
  const events: AuditAppendInput[] = [];
  const manifest = options?.manifest ?? toolManifest;
  const ctx = {
    actor: { id: 'u1', role: options?.role ?? 'member', teamId: null },
    instanceId: 'kin_test',
  } as unknown as KernelContext;
  const api = createToolsApi({
    scenarioKey: manifest.key,
    manifest,
    handlers:
      options?.handlers ??
      {
        'demo.search': async ({ args }) => ({ hits: [args.q ?? null] }),
      },
    getCtx: () => ctx,
    audit: {
      append: async (event) => {
        events.push(event);
        return { id: 'kae_test', seq: 1, hash: 'h', legacyWritten: true };
      },
    },
  });
  return { api, events };
}

test('工具清单来自 manifest，成本缺省为 1', () => {
  const { api } = createToolFixture();
  const list = api.list();
  assert.equal(list.length, 2);
  assert.equal(list.find((t) => t.name === 'demo.search')?.cost, 2);
  assert.equal(list.find((t) => t.name === 'demo.missing')?.cost, 1);
});

test('未声明工具：抛 TOOL_NOT_FOUND 并写 denied 审计', async () => {
  const { api, events } = createToolFixture();
  await assert.rejects(
    () => api.authorize('demo.unknown'),
    (err: unknown) => err instanceof KernelError && err.code === 'TOOL_NOT_FOUND',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].category, 'denied');
  assert.equal(events[0].action, 'tool.not_declared');
});

test('声明了但未注册处理器：抛 TOOL_NOT_AUTHORIZED 并写 denied 审计', async () => {
  const { api, events } = createToolFixture();
  await assert.rejects(
    () => api.authorize('demo.missing'),
    (err: unknown) => err instanceof KernelError && err.code === 'TOOL_NOT_AUTHORIZED',
  );
  assert.equal(events[0]?.category, 'denied');
  assert.equal(events[0]?.action, 'tool.not_authorized');
});

test('已声明工具可执行，并写 tool.invoked 审计', async () => {
  const { api, events } = createToolFixture();
  const output = await api.invoke('demo.search', { q: 'invoice' });
  assert.deepEqual(output, { hits: ['invoice'] });
  assert.equal(events.length, 1);
  assert.equal(events[0].category, 'decision');
  assert.equal(events[0].action, 'tool.invoked');
  assert.equal(events[0].resourceId, 'demo.search');
});

// ============ 统一工具出口：入参 / 出参 / 只读写 / 超时 / 截断 ============

const guardedManifest = {
  key: 'demo.guarded',
  permissions: {
    resource_types: ['demo_item'],
    actions: [
      { name: 'demo.read', mode: 'read' },
      { name: 'demo.write', mode: 'write' },
    ],
  },
  tools: [
    {
      name: 'demo.search',
      action: 'demo.read',
      cost: 2,
      input_schema: {
        type: 'object',
        required: ['q'],
        properties: { q: { type: 'string' }, limit: { type: 'integer' } },
        additionalProperties: false,
      },
      output_schema: {
        type: 'object',
        required: ['hits'],
        properties: { hits: { type: 'array' } },
      },
    },
    {
      name: 'demo.write',
      action: 'demo.write',
      mode: 'write',
      input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    },
    {
      name: 'demo.slow',
      action: 'demo.read',
      timeout_ms: 100,
      input_schema: { type: 'object' },
    },
    {
      name: 'demo.blob',
      action: 'demo.read',
      max_result_bytes: 256,
      input_schema: { type: 'object' },
    },
    {
      name: 'demo.bad_output',
      action: 'demo.read',
      output_schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
    },
  ],
} as unknown as ScenarioManifest;

const guardedHandlers = {
  'demo.search': async ({ args }: { args: Record<string, unknown> }) => ({
    hits: [args.q ?? null],
  }),
  'demo.write': async () => ({ saved: true }),
  'demo.slow': async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { done: true };
  },
  'demo.blob': async () => ({ blob: 'x'.repeat(2000) }),
  'demo.bad_output': async () => ({ ok: 'yes' }),
};

test('入参不匹配 schema：返回 TOOL_INPUT_INVALID 并写 tool.failed 审计', async () => {
  const { api, events } = createToolFixture({
    manifest: guardedManifest,
    handlers: guardedHandlers,
  });
  const outcome = await api.call('demo.search', { q: 42 });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.error.code, 'TOOL_INPUT_INVALID');
  assert.match(outcome.error.message, /\$\.q/);

  const missing = await api.call('demo.search', {});
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.equal(missing.error.code, 'TOOL_INPUT_INVALID');

  const extra = await api.call('demo.search', { q: 'ok', unknown: true });
  assert.equal(extra.ok, false);
  if (extra.ok) return;
  assert.equal(extra.error.code, 'TOOL_INPUT_INVALID');

  assert.equal(events.filter((event) => event.action === 'tool.failed').length, 3);
  assert.equal(events.every((event) => event.category === 'error'), true);
});

test('viewer 调用写工具：拒绝并写 tool.mode_forbidden 审计', async () => {
  const { api, events } = createToolFixture({
    manifest: guardedManifest,
    handlers: guardedHandlers,
    role: 'viewer',
  });
  const outcome = await api.call('demo.write', { id: 'd1' });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.error.code, 'TOOL_MODE_FORBIDDEN');
  const denied = events.find((event) => event.action === 'tool.mode_forbidden');
  assert.equal(denied?.category, 'denied');
  assert.equal(denied?.payload?.tool, 'demo.write');
});

test('工具超时：返回 TOOL_TIMEOUT，不返回半成品结果', async () => {
  const { api, events } = createToolFixture({
    manifest: guardedManifest,
    handlers: guardedHandlers,
  });
  const outcome = await api.call('demo.slow', {});
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.error.code, 'TOOL_TIMEOUT');
  assert.equal(events.some((event) => event.payload?.error_code === 'TOOL_TIMEOUT'), true);
});

test('结果超过阈值：返回截断结构并标记 truncated', async () => {
  const { api, events } = createToolFixture({
    manifest: guardedManifest,
    handlers: guardedHandlers,
  });
  const outcome = await api.call('demo.blob', {});
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.truncated, true);
  const output = outcome.output as Record<string, unknown>;
  assert.equal(output.truncated, true);
  assert.equal(output.reason, 'RESULT_TOO_LARGE');
  assert.ok(Number(output.original_bytes) > 256);
  assert.equal(events[0].payload?.truncated, true);
});

test('出参不匹配 schema：返回 TOOL_OUTPUT_INVALID', async () => {
  const { api } = createToolFixture({
    manifest: guardedManifest,
    handlers: guardedHandlers,
  });
  const outcome = await api.call('demo.bad_output', {});
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.error.code, 'TOOL_OUTPUT_INVALID');
});

test('sandbox 能力接的是真实 code-exec：JavaScript 在子进程内执行', async () => {
  const api = createSandboxApi(async () => {
    throw new Error('未注册预演处理器');
  });
  const result = await api.run({
    language: 'javascript',
    code: `let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw);
process.stdout.write(JSON.stringify({ doubled: Number(payload.inputs.n) * 2 }));
`,
    stdin: { n: 21 },
    timeoutMs: 5000,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.output, { doubled: 42 });
  assert.ok(result.durationMs > 0);
});

test('sandbox 不可执行时明确报错，不回退成桩', async () => {
  const api = createSandboxApi(async () => {
    throw new Error('未注册预演处理器');
  });
  const result = await api.run({
    language: 'python',
    code: 'print("{}")\n',
    timeoutMs: 1000,
  });
  // 本环境若没有 Python，必须是明确错误码；有 Python 则正常返回对象，不允许静默假成功
  if (!result.ok) {
    assert.ok(['PYTHON_UNAVAILABLE', 'CODE_UNAVAILABLE'].includes(result.errorCode ?? ''));
    assert.ok((result.message ?? '').length > 0);
  } else {
    assert.equal(typeof result.output, 'object');
  }
});

// ============ 形态 D：事件驱动边界 ============

test('D 预算只能收紧：超上限被夹到内核上限，非法值回落默认', () => {
  const wide = normalizeEventBudget({ maxEvents: 100_000, maxDurationMs: 10_000_000, maxAttempts: 99 });
  assert.equal(wide.maxEvents, EVENT_REACTOR_CEILING.maxEvents);
  assert.equal(wide.maxDurationMs, EVENT_REACTOR_CEILING.maxDurationMs);
  assert.equal(wide.maxAttempts, EVENT_REACTOR_CEILING.maxAttempts);

  const tight = normalizeEventBudget({ maxEvents: 1, maxDurationMs: 500, maxAttempts: 1 });
  assert.deepEqual(tight, { maxEvents: 1, maxDurationMs: 500, maxAttempts: 1 });

  const invalid = normalizeEventBudget({ maxEvents: -3, maxDurationMs: 0 });
  assert.equal(invalid.maxEvents, EVENT_REACTOR_CEILING.maxEvents);
  assert.equal(invalid.maxDurationMs, EVENT_REACTOR_CEILING.maxDurationMs);
});

test('D 乱序判定：早于水位才算陈旧，水位为空时不过滤', () => {
  assert.equal(isStaleEvent('2026-11-11T10:00:00.000Z', null), false);
  assert.equal(isStaleEvent('2026-11-11T09:59:59.000Z', '2026-11-11T10:00:00.000Z'), true);
  assert.equal(isStaleEvent('2026-11-11T10:00:01.000Z', '2026-11-11T10:00:00.000Z'), false);
  // 同一时刻不算陈旧，避免同毫秒事件被误丢
  assert.equal(isStaleEvent('2026-11-11T10:00:00.000Z', '2026-11-11T10:00:00.000Z'), false);
});

test('D 状态收敛：死信优先于拒绝，拒绝优先于待审批，死信在有成功时降级为 partial', () => {
  // 审批闸门拒绝的事件同时计入 denied 与 dead：死信优先，才能体现「可重投」
  assert.equal(
    reactorStatus('dead_letter', { consumed: 1, awaitingApproval: 0, dead: 1, denied: 1 }),
    'partial',
  );
  assert.equal(
    reactorStatus('dead_letter', { consumed: 0, awaitingApproval: 1, dead: 1, denied: 1 }),
    'failed',
  );
  assert.equal(
    reactorStatus('denied', { consumed: 0, awaitingApproval: 1, dead: 0, denied: 1 }),
    'failed',
  );
  assert.equal(
    reactorStatus('approval_pending', { consumed: 1, awaitingApproval: 1, dead: 0, denied: 0 }),
    'waiting_approval',
  );
  assert.equal(
    reactorStatus('dead_letter', { consumed: 2, awaitingApproval: 0, dead: 1, denied: 0 }),
    'partial',
  );
  assert.equal(
    reactorStatus('dead_letter', { consumed: 0, awaitingApproval: 0, dead: 1, denied: 0 }),
    'failed',
  );
  assert.equal(
    reactorStatus('completed', { consumed: 3, awaitingApproval: 0, dead: 0, denied: 0 }),
    'completed',
  );
});

// ============ 形态 F：批量作业边界 ============

test('F 预算只能收紧：条目数/成本上限不可被场景放大', () => {
  const wide = normalizeBatchBudget({ maxItems: 99_999, maxCostUnits: 999_999, maxAttempts: 99 });
  assert.equal(wide.maxItems, BATCH_SWEEP_CEILING.maxItems);
  assert.equal(wide.maxCostUnits, BATCH_SWEEP_CEILING.maxCostUnits);
  assert.equal(wide.maxAttempts, BATCH_SWEEP_CEILING.maxAttempts);

  const tight = normalizeBatchBudget({ maxItems: 20, maxCostUnits: 10, itemCost: 2, maxAttempts: 1 });
  assert.equal(tight.maxItems, 20);
  assert.equal(tight.maxCostUnits, 10);
  assert.equal(tight.itemCost, 2);
  assert.equal(tight.maxAttempts, 1);
});

// ============ P0-1 策略闸门：三态仲裁 / 软拦截 / 准入绑定 ============

const guardPolicy = {
  key: 'demo.guard',
  version: 1,
  safety_level: 'high' as const,
  approver_role: 'admin' as const,
  rules: [
    { field: 'target', op: 'lte' as const, value: 5000, message: '超出硬上限' },
    {
      field: 'target',
      op: 'lte' as const,
      value: 300,
      severity: 'soft' as const,
      approver_role: 'admin' as const,
      message: '大幅变更需人工确认',
    },
  ],
  default: 'reject' as const,
};

test('三态仲裁：无命中放行 / 软拦截转人工 / 硬命中拒绝', async () => {
  const allow = await arbitratePolicy(guardPolicy, { target: 50 });
  assert.equal(allow.decision, 'allow');
  assert.equal(allow.approvalRequiredBy, null);
  assert.equal(allow.softBlocked, false);

  const soft = await arbitratePolicy(guardPolicy, { target: 400 });
  assert.equal(soft.decision, 'require_approval');
  assert.equal(soft.softBlocked, true);
  assert.equal(soft.approvalRequiredBy, 'admin');
  assert.equal(soft.safetyLevel, 'high');
  assert.match(soft.constraintNote ?? '', /软拦截/);

  const reject = await arbitratePolicy(guardPolicy, { target: 6000 });
  assert.equal(reject.decision, 'reject');
  assert.equal(reject.softBlocked, false);
  assert.match(reject.constraintNote ?? '', /硬上限/);
});

test('applies_when 明确不满足时策略不适用；字段缺失时按 fail-closed 处理', async () => {
  const scoped = {
    ...guardPolicy,
    applies_when: { field: 'currency', op: 'eq' as const, value: 'USD' },
  };
  const notApplicable = await arbitratePolicy(scoped, { currency: 'CNY' });
  assert.equal(notApplicable.decision, 'allow');
  assert.equal(notApplicable.applicable, false);

  const missing = await arbitratePolicy(scoped, { target: 50 });
  assert.equal(missing.decision, 'reject');
  assert.equal(missing.applicable, true);
  assert.match(missing.constraintNote ?? '', /适用条件字段缺失/);
});

test('模型输出结构校验：字段/类型/必填/枚举外拒绝，合法对象通过', () => {
  const valid = {
    intent: '提交报销',
    tool: 'expense.draft_voucher',
    params: { amount_cents: 1 },
    reasoning: '用户明确要求',
    confidence: 0.9,
  };
  assert.deepEqual(validateProposalShape(valid), []);
  assert.ok(validateProposalShape({ ...valid, params: [] }).some((item) => item.includes('params')));
  assert.ok(validateProposalShape({ ...valid, confidence: 2 }).some((item) => item.includes('confidence')));
  assert.ok(validateProposalShape({ ...valid, extra: 1 }).some((item) => item.includes('不允许的字段')));
  const { reasoning: _drop, ...missing } = valid;
  assert.ok(validateProposalShape(missing).some((item) => item.includes('reasoning')));
});

test('策略摘要对正文变化敏感，对同一正文稳定', () => {
  const base = {
    key: 'demo.gate',
    version: 1,
    default: 'reject' as const,
    rules: [{ field: 'amount', op: 'gt' as const, value: 0 }],
  };
  assert.equal(policyDigestOf(base), policyDigestOf({ ...base }));
  assert.notEqual(
    policyDigestOf(base),
    policyDigestOf({ ...base, rules: [{ field: 'amount', op: 'gt' as const, value: 1 }] }),
  );
});

test('规则三态：缺字段为 missing，absent 与 guard 语义一致', () => {
  assert.equal(evaluateRuleState({ field: 'amount', op: 'eq', value: 1 }, {}), 'missing');
  assert.equal(evaluateRuleState({ field: 'amount', op: 'exists' }, {}), 'missing');
  assert.equal(evaluateRuleState({ field: 'amount', op: 'absent' }, {}), 'pass');
  assert.equal(evaluateRuleState({ field: 'amount', op: 'absent' }, { amount: 1 }), 'violation');
  assert.equal(evaluateRuleState({ field: 'amount', op: 'exists' }, { amount: 1 }), 'pass');
  assert.equal(evaluateRuleState({ field: 'amount', op: 'gt', value: 10 }, { amount: 'x' }), 'violation');
});

test('previewPolicy 同时给出三态仲裁与逐条规则明细', async () => {
  const preview = await previewPolicy(guardPolicy, { target: 6000 });
  assert.equal(preview.decision, 'reject');
  assert.equal(preview.arbitration.decision, 'reject');
  assert.equal(preview.rules.length, 2);
  assert.equal(preview.rules[1]?.severity, 'soft');
  assert.equal(preview.rules[1]?.matched, true);
});

test('条件组合：and 内嵌 or，只有整体命中才触发默认分支', async () => {
  // 叶子保持既有「约束语义」：matched=true 表示违反该约束
  const policy = {
    key: 'combo.rules',
    version: 1,
    rules: [],
    default: 'reject' as const,
    condition: {
      type: 'all' as const,
      of: [
        { type: 'rule' as const, field: 'amount', op: 'lte' as const, value: 1000, message: '金额上限' },
        {
          type: 'any' as const,
          of: [
            { type: 'rule' as const, field: 'dept', op: 'in' as const, value: ['rnd'] },
            { type: 'rule' as const, field: 'amount', op: 'lte' as const, value: 5000 },
          ],
        },
      ],
    },
  };
  const partial = await arbitratePolicy(policy, { amount: 2000, dept: 'rnd' });
  assert.equal(partial.decision, 'allow');
  assert.equal(partial.evaluationMatched, false);
  assert.equal(partial.evaluation?.children?.length, 2);

  const hit = await arbitratePolicy(policy, { amount: 6000, dept: 'sales' });
  assert.equal(hit.decision, 'reject');
  assert.equal(hit.evaluationMatched, true);
  assert.equal(hit.hits.length, 3);
  assert.equal(hit.hits[0].path, 'condition.of[0]');
  assert.equal(hit.hits[1].path, 'condition.of[1].of[0]');
  assert.equal(hit.hits[2].path, 'condition.of[1].of[1]');
});

test('条件组合：or 命中 soft 叶子 → 人工确认，命中路径可追溯', async () => {
  const policy = {
    key: 'combo.soft',
    version: 1,
    rules: [],
    default: 'reject' as const,
    condition: {
      type: 'any' as const,
      of: [
        { type: 'rule' as const, field: 'target', op: 'lte' as const, value: 300, severity: 'soft' as const },
        { type: 'rule' as const, field: 'target', op: 'lte' as const, value: 5000 },
      ],
    },
  };
  const preview = await previewPolicy(policy, { target: 400 });
  assert.equal(preview.decision, 'need_approval');
  assert.equal(preview.arbitration.softBlocked, true);
  assert.equal(preview.hits[0].path, 'condition.of[0]');
  assert.equal(preview.rules.length, 2);
  assert.equal(preview.rules[1].matched, false);
});

test('不支持的表达式在保存 / 准入期就被拒绝，并给出可读原因', () => {
  const scriptLike = validatePolicyCondition({ type: 'script', code: 'return true' });
  assert.ok(scriptLike.length > 0);
  assert.match(scriptLike[0].message, /不支持的条件类型/);

  const extraKey = validatePolicyCondition({
    type: 'rule',
    field: 'amount',
    op: 'gt',
    value: 1,
    expr: 'amount > 1',
  });
  assert.ok(extraKey.some((issue) => /不支持的字段：expr/.test(issue.message)));

  const badAggregate = validatePolicyCondition({
    type: 'aggregate',
    source: 'shadow_counter',
    window_seconds: 0,
    metric: 'sum',
    op: 'gt',
    value: 1,
  });
  assert.ok(badAggregate.some((issue) => /聚合数据源只允许/.test(issue.message)));
  assert.ok(badAggregate.some((issue) => /window_seconds/.test(issue.message)));
  assert.ok(badAggregate.some((issue) => /value_field/.test(issue.message)));

  const goodAggregate = validatePolicyCondition({
    type: 'aggregate',
    source: 'instances',
    window_seconds: 3600,
    metric: 'sum',
    value_field: 'payload.amount_cents',
    filter: [{ field: 'payload.subject_id', op: 'eq', from_input: 'subject_id' }],
    op: 'gt',
    value: 500000,
  });
  assert.deepEqual(goodAggregate, []);
});

test('写工具未绑定策略：准入校验直接报错', () => {
  const bad = {
    key: 'demo.bad',
    version: '1.0.0',
    gateway: undefined,
    gate: { policy: 'demo.guard', version: 1 },
    states: ['draft', 'rejected'],
    policies: [guardPolicy],
    tools: [{ name: 'demo.write', action: 'demo.write', mode: 'write' }],
  } as unknown as ScenarioManifest;
  const issues = validateManifestPolicyBindings(bad);
  assert.equal(issues[0]?.code, 'POLICY_BINDING_MISSING');
  assert.equal(issues[0]?.tool, 'demo.write');

  const good = {
    ...bad,
    tools: [
      {
        name: 'demo.write',
        action: 'demo.write',
        mode: 'write',
        policy: { key: 'demo.guard', version: 1 },
      },
    ],
  } as unknown as ScenarioManifest;
  assert.deepEqual(validateManifestPolicyBindings(good), []);
});

test('写工具出口强制求值：未绑定策略时内核拒绝执行', async () => {
  const manifest = {
    key: 'demo.gate',
    policies: [guardPolicy],
    permissions: {
      resource_types: ['demo_item'],
      actions: [
        { name: 'demo.read', mode: 'read' },
        { name: 'demo.write', mode: 'write' },
      ],
    },
    tools: [{ name: 'demo.write', action: 'demo.write', mode: 'write' }],
  } as unknown as ScenarioManifest;
  const { api } = createToolFixture({
    manifest,
    handlers: { 'demo.write': async () => ({ ok: true }) },
  });
  const outcome = await api.call('demo.write', { target: 1 });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.error.code, 'TOOL_POLICY_REJECTED');
    assert.match(outcome.policy?.constraintNote ?? '', /未绑定策略/);
  }
});

test('执行护栏：指数退避按次数增长并夹在上下限内', () => {
  const cfg = { base_delay_ms: 200, max_delay_ms: 1000 };
  assert.equal(retryDelayMs(1, cfg, () => 0), 100);
  assert.equal(retryDelayMs(1, cfg, () => 1), 200);
  assert.equal(retryDelayMs(2, cfg, () => 0.5), 300);
  assert.equal(retryDelayMs(3, cfg, () => 1), 800);
  assert.equal(retryDelayMs(10, cfg, () => 1), 1000);
});

test('写工具出口三态：放行执行 / 需确认 / 拒绝，并写 policy.gated 审计', async () => {
  const manifest = {
    key: 'demo.gate',
    policies: [guardPolicy],
    permissions: {
      resource_types: ['demo_item'],
      actions: [
        { name: 'demo.read', mode: 'read' },
        { name: 'demo.write', mode: 'write' },
      ],
    },
    tools: [
      {
        name: 'demo.write',
        action: 'demo.write',
        mode: 'write',
        policy: { key: 'demo.guard', version: 1 },
      },
    ],
  } as unknown as ScenarioManifest;
  const { api, events } = createToolFixture({
    manifest,
    handlers: { 'demo.write': async () => ({ ok: true }) },
  });

  const allowed = await api.call('demo.write', { target: 50 });
  assert.equal(allowed.ok, true);

  const needApproval = await api.call('demo.write', { target: 400 });
  assert.equal(needApproval.ok, false);
  if (!needApproval.ok) {
    assert.equal(needApproval.error.code, 'TOOL_POLICY_APPROVAL_REQUIRED');
    assert.equal(needApproval.policy?.decision, 'require_approval');
    assert.equal(needApproval.policy?.approvalRequiredBy, 'admin');
  }

  const rejected = await api.call('demo.write', { target: 6000 });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.error.code, 'TOOL_POLICY_REJECTED');
    assert.equal(rejected.policy?.decision, 'reject');
  }

  const gateEvents = events.filter((event) => event.action === 'policy.gated');
  assert.equal(gateEvents.length, 3);
  assert.equal(gateEvents[0]?.payload?.gate, 'tool');
  assert.equal(gateEvents[0]?.payload?.decision, 'allow');
  assert.equal(gateEvents[1]?.payload?.decision, 'require_approval');
  assert.equal(gateEvents[2]?.payload?.decision, 'reject');
});


test('F 预检在执行前拦下超限批次', () => {
  const budget = normalizeBatchBudget({ maxItems: 500, maxCostUnits: 500, itemCost: 1 });
  assert.equal(precheckBatch(500, budget), null);
  assert.equal(precheckBatch(501, budget), 'item_limit');

  const tiny = normalizeBatchBudget({ maxItems: 500, maxCostUnits: 10, itemCost: 1 });
  assert.equal(precheckBatch(11, tiny), 'budget_limit');
  assert.equal(precheckBatch(10, tiny), null);
});

test('F 批次汇总允许部分成功', () => {
  assert.equal(batchStatusOf(0, 0), 'succeeded');
  assert.equal(batchStatusOf(490, 10), 'partial');
  assert.equal(batchStatusOf(0, 10), 'failed');
});

// ============ 提议置信度闸门 ============

const allowArbitration = {
  decision: 'allow',
  policyKey: 'demo.guard',
  version: 1,
  hits: [],
  inputDigest: 'digest',
  constraintNote: null,
  approvalRequiredBy: null,
  safetyLevel: 'low',
  softBlocked: false,
  applicable: true,
} as PolicyArbitration;

test('低置信度 allow 被降级为 require_approval', () => {
  const gated = applyConfidenceGate(allowArbitration, 0.4, 0.6, 'member');
  assert.equal(gated.decision, 'require_approval');
  assert.equal(gated.approvalRequiredBy, 'member');
  assert.equal(gated.softBlocked, true);
  assert.match(gated.constraintNote ?? '', /低于阈值/);
});

test('置信度达到阈值时保持 allow', () => {
  const gated = applyConfidenceGate(allowArbitration, 0.8, 0.6, 'admin');
  assert.equal(gated.decision, 'allow');
});

test('无置信度信息时不做降级', () => {
  const gated = applyConfidenceGate(allowArbitration, null, 0.6, 'admin');
  assert.equal(gated.decision, 'allow');
});

test('已经是 require_approval 的结论不被改写', () => {
  const base = { ...allowArbitration, decision: 'require_approval' } as PolicyArbitration;
  const gated = applyConfidenceGate(base, 0.1, 0.6, 'admin');
  assert.equal(gated.decision, 'require_approval');
  assert.equal(gated.constraintNote, null);
});

// ============ 声明式流程：组合合法性（准入期） ============

function flowPack(
  flows: unknown[],
  shapes: unknown[] = [
    { id: 'a1', type: 'A', workflow_id: 'wf-demo' },
    { id: 'b1', type: 'B', handler: 'on_b' },
    { id: 'c1', type: 'C', handler: 'on_c', compensate: 'undo_c' },
  ],
  handlers: string[] = ['on_b', 'on_c', 'on_a', 'on_final'],
): ScenarioPack {
  return {
    manifest: {
      key: 'demo.flow',
      version: '1.0.0',
      kernel_api: '>=1.0.0 <2.0.0',
      primary_shape: 'A',
      entry: 'on_a',
      shapes,
      flows,
      capabilities: [],
      permissions: { resource_types: ['demo_item'], actions: [], org_scope: false },
      policies: [],
      quotas: [],
      audit_events: [],
      states: ['draft'],
      initial_state: 'draft',
      terminal_states: [],
      tables: [],
    } as unknown as ScenarioManifest,
    handlers: Object.fromEntries(handlers.map((name) => [name, async () => ({ ok: true })])),
  };
}

function expectFlowError(fn: () => void, reason: string): void {
  assert.throws(fn, (err: unknown) => {
    if (!(err instanceof KernelError) || err.code !== 'FLOW_COMPOSITION_INVALID') return false;
    return err.details?.reason === reason;
  });
}

test('A→C 顺序组合合法：准入期放行', () => {
  const pack = flowPack([
    { key: 'default', default: true, steps: [{ step: 'a1' }, { step: 'c1' }] },
  ]);
  assert.doesNotThrow(() => validateFlowComposition(pack));
});

test('B 内嵌 C 组合非法：准入期以 b_embeds_c 拒绝', () => {
  const pack = flowPack([
    { key: 'default', default: true, steps: [{ step: 'b1' }, { step: 'c1' }] },
  ]);
  expectFlowError(() => validateFlowComposition(pack), 'b_embeds_c');
});

test('嵌套超过 2 层非法：准入期以 nesting_too_deep 拒绝', () => {
  const pack = flowPack([
    { key: 'default', default: true, steps: [{ flow: 'l2' }] },
    { key: 'l2', when: { field: 'mode', equals: 'l2' }, steps: [{ flow: 'l3' }] },
    { key: 'l3', when: { field: 'mode', equals: 'l3' }, steps: [{ step: 'a1' }] },
  ]);
  expectFlowError(() => validateFlowComposition(pack), 'nesting_too_deep');
});

test('嵌套两层合法：准入期放行', () => {
  const pack = flowPack([
    { key: 'default', default: true, steps: [{ flow: 'l2' }] },
    { key: 'l2', when: { field: 'mode', equals: 'l2' }, steps: [{ step: 'a1' }] },
  ]);
  assert.doesNotThrow(() => validateFlowComposition(pack));
});

test('流程引用未声明的形态步骤：准入期以 flow_step_not_declared 拒绝', () => {
  const pack = flowPack([
    { key: 'default', default: true, steps: [{ step: 'missing' }] },
  ]);
  expectFlowError(() => validateFlowComposition(pack), 'flow_step_not_declared');
});

test('默认流程必须恰好一个', () => {
  const none = flowPack([{ key: 'only', when: { field: 'mode', equals: 'x' }, steps: [{ step: 'a1' }] }]);
  expectFlowError(() => validateFlowComposition(none), 'default_flow_count');

  const two = flowPack([
    { key: 'd1', default: true, steps: [{ step: 'a1' }] },
    { key: 'd2', default: true, steps: [{ step: 'a1' }] },
  ]);
  expectFlowError(() => validateFlowComposition(two), 'default_flow_count');
});

test('未声明 flows 的场景直接拒绝', () => {
  const pack = flowPack([]);
  expectFlowError(() => validateFlowComposition(pack), 'flows_missing');
});

test('resolveFlow 按输入选择器命中，否则回退默认流程', () => {
  const pack = flowPack([
    { key: 'default', default: true, steps: [{ step: 'a1' }] },
    { key: 'bounded', when: { field: 'mode', equals: 'bounded' }, steps: [{ step: 'b1' }] },
  ]);
  assert.equal(resolveFlow(pack.manifest, { mode: 'bounded' })?.key, 'bounded');
  assert.equal(resolveFlow(pack.manifest, { mode: 'other' })?.key, 'default');
  assert.equal(resolveFlow(pack.manifest, {})?.key, 'default');
});
