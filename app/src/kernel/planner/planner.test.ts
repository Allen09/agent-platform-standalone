import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { KernelContext } from '../contracts';
import type {
  BoundedActionIntent,
  BoundedLoopResult,
} from '@/shapes/b-bounded-loop/contracts';
import {
  DEFAULT_TASK_PLAN_BUDGET,
  PLANNER_CEILING,
  mergeLoopBudget,
  normalizeTaskPlanBudget,
} from './guard';
import {
  createDeclaredToolStepResolver,
  createExplicitPlanGenerator,
} from './generators';
import { createLlmTaskPlanGenerator } from './llm';
import { runTaskPlan } from './runner';
import { normalizePlan } from './validate';
import type {
  FinishTaskPlanRunInput,
  RecordTaskPlanStepInput,
  SaveTaskPlanInput,
  TaskPlan,
  TaskPlanStep,
  TaskPlanStore,
} from './contracts';
import { validatePlan } from './validate';

function makeCtx(
  overrides: Partial<KernelContext> = {},
): { ctx: KernelContext; audits: Array<Record<string, unknown>> } {
  const audits: Array<Record<string, unknown>> = [];
  const ctx = {
    scenarioKey: 'test.planner',
    tenantId: 't-default',
    actor: { id: 'u1', role: 'admin', teamId: 't-default' },
    instanceId: 'inst_test',
    runId: null,
    audit: {
      append: async (input: Record<string, unknown>) => {
        audits.push(input);
        return { id: `a_${audits.length}`, seq: audits.length, hash: 'h', legacyWritten: true };
      },
      verify: async () => ({ ok: true, checked: 0 }),
    },
    trace: {
      traceId: 'trace_test',
      event: async () => undefined,
      span: async (
        _name: string,
        _attrs: Record<string, unknown>,
        fn: (span: { traceId: string; set: (attrs: Record<string, unknown>) => void }) => Promise<unknown>,
      ) => fn({ traceId: 'trace_test', set: () => undefined }),
    },
    ...overrides,
  } as unknown as KernelContext;
  return { ctx, audits };
}

interface MemoryStoreState {
  runs: number;
  plans: SaveTaskPlanInput[];
  steps: RecordTaskPlanStepInput[];
  finishes: FinishTaskPlanRunInput[];
}

function memoryStore(): { store: TaskPlanStore; state: MemoryStoreState } {
  const state: MemoryStoreState = { runs: 0, plans: [], steps: [], finishes: [] };
  const store: TaskPlanStore = {
    async createRun() {
      state.runs += 1;
    },
    async markRunning() {
      state.runs += 1;
    },
    async savePlan(input) {
      state.plans.push(input);
    },
    async recordStep(input) {
      state.steps.push(input);
    },
    async finishRun(input) {
      state.finishes.push(input);
    },
  };
  return { store, state };
}

function completedLoop(overrides: Partial<BoundedLoopResult> = {}): BoundedLoopResult {
  return {
    sessionId: 'sb_test',
    status: 'completed',
    stopReason: 'completed',
    steps: 1,
    toolCalls: 0,
    costUnits: 1,
    durationMs: 5,
    turns: [],
    ...overrides,
  };
}

function planOf(...steps: TaskPlanStep[]): TaskPlan {
  return { goal: '测试目标', steps };
}

function step(id: string, tool?: string): TaskPlanStep {
  return { id, title: `步骤 ${id}`, intent: `完成 ${id}`, tool: tool ?? null };
}

const finishIntent = async (): Promise<BoundedActionIntent> => ({
  action: 'finish',
  output: { ok: true },
});

test('计划预算只能收紧，默认值与内核上限生效', () => {
  const defaults = normalizeTaskPlanBudget();
  assert.equal(defaults.maxSteps, DEFAULT_TASK_PLAN_BUDGET.maxSteps);
  assert.equal(defaults.maxReplans, 2);

  const tightened = normalizeTaskPlanBudget({
    maxSteps: 1,
    maxToolCalls: 9999,
    maxPlanSteps: 2,
    maxReplans: 99,
  });
  assert.equal(tightened.maxSteps, 1);
  assert.equal(tightened.maxToolCalls, PLANNER_CEILING.maxToolCalls);
  assert.equal(tightened.maxPlanSteps, 2);
  assert.equal(tightened.maxReplans, PLANNER_CEILING.maxReplans);

  // 0 是有效值：显式关闭重规划
  assert.equal(normalizeTaskPlanBudget({ maxReplans: 0 }).maxReplans, 0);
});

test('mergeLoopBudget 取计划剩余预算与步骤预算的较小值', () => {
  const merged = mergeLoopBudget(
    { maxSteps: 5, maxToolCalls: 10, maxDurationMs: 1000, maxCostUnits: 10 },
    { maxSteps: 9, maxToolCalls: 3, maxCostUnits: 30 },
  );
  assert.equal(merged.maxSteps, 5);
  assert.equal(merged.maxToolCalls, 3);
  assert.equal(merged.maxDurationMs, 1000);
  assert.equal(merged.maxCostUnits, 10);
});

test('计划结构校验：空步骤、超限、重复 id、缺字段都被拒绝', () => {
  assert.deepEqual(validatePlan({ goal: 'g', steps: [] }, 8), ['计划至少包含一个步骤']);

  const tooMany = Array.from({ length: 3 }, (_, index) => step(`s${index + 1}`));
  assert.deepEqual(validatePlan({ goal: 'g', steps: tooMany }, 2), ['计划步骤数 3 超过上限 2']);

  const duplicated = planOf(step('s1'), step('s1'));
  assert.ok(validatePlan(duplicated, 8).some((error) => error.includes('id 重复')));

  const malformed = {
    goal: 'g',
    steps: [{ id: 'bad id', title: '', intent: '' } as unknown as TaskPlanStep],
  };
  const errors = validatePlan(malformed, 8);
  assert.ok(errors.some((error) => error.includes('id 不合法')));
  assert.ok(errors.some((error) => error.includes('缺少 title')));
  assert.ok(errors.some((error) => error.includes('缺少 intent')));

  const normalized = normalizePlan(
    {
      goal: 'g',
      steps: [{ id: 's1', title: 't', intent: 'i', compensate_steps: ['hold'] }],
    },
    'fallback',
  );
  assert.deepEqual(normalized.steps[0].compensation, [{ stepId: 'hold' }]);
});

test('多步计划成功：每一步都落到一次 B 有界循环', async () => {
  const { ctx } = makeCtx();
  const { store, state } = memoryStore();
  let loops = 0;

  const result = await runTaskPlan(
    ctx,
    {
      goal: '完成两件事',
      generatePlan: async () => planOf(step('s1'), step('s2')),
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () => {
        loops += 1;
        return completedLoop({ sessionId: `sb_${loops}` });
      },
    },
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.stopReason, 'completed');
  assert.equal(loops, 2);
  assert.equal(result.steps.length, 2);
  assert.deepEqual(
    result.steps.map((item) => item.status),
    ['completed', 'completed'],
  );
  assert.deepEqual(result.steps.map((item) => item.sessionId), ['sb_1', 'sb_2']);
  assert.equal(result.usage.steps, 2);
  assert.equal(state.steps.length, 2);
  assert.equal(state.plans.length, 1);
  assert.equal(state.finishes.length, 1);
});

test('步骤失败后重规划一次，并在新计划中跳过已完成步骤', async () => {
  const { ctx } = makeCtx();
  const { store, state } = memoryStore();
  let generated = 0;
  let loops = 0;
  let sawFailure: string | null = null;
  let sawCompleted: string[] = [];

  const result = await runTaskPlan(
    ctx,
    {
      goal: '失败后换计划',
      generatePlan: async (_ctx, request) => {
        generated += 1;
        if (generated === 1) return planOf(step('s1'), step('s2'));
        sawFailure = request.failure?.stepId ?? null;
        sawCompleted = request.completedSteps.map((item) => item.id);
        return planOf(step('s1'), step('s3'));
      },
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () => {
        loops += 1;
        if (loops === 2) {
          return completedLoop({
            sessionId: 'sb_failed',
            status: 'failed',
            stopReason: 'failed',
            error: '工具失败',
          });
        }
        return completedLoop({ sessionId: `sb_${loops}` });
      },
    },
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.attempts, 2);
  assert.equal(result.replans, 1);
  assert.equal(generated, 2);
  assert.equal(sawFailure, 's2');
  assert.deepEqual(sawCompleted, ['s1']);
  assert.deepEqual(
    result.steps.map((item) => [item.stepId, item.status]),
    [
      ['s1', 'completed'],
      ['s2', 'failed'],
      ['s1', 'skipped'],
      ['s3', 'completed'],
    ],
  );
  assert.equal(state.steps.length, 4);
});

test('重规划次数达到上限后收敛为 replan_limit', async () => {
  const { ctx } = makeCtx();
  const { store } = memoryStore();
  let generated = 0;
  let loops = 0;

  const result = await runTaskPlan(
    ctx,
    {
      goal: '始终失败',
      budget: { maxReplans: 1 },
      generatePlan: async () => {
        generated += 1;
        return planOf(step('s1'));
      },
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () => {
        loops += 1;
        return completedLoop({ status: 'failed', stopReason: 'failed', error: 'always' });
      },
    },
  );

  assert.equal(result.status, 'failed');
  assert.equal(result.stopReason, 'replan_limit');
  assert.equal(result.attempts, 2);
  assert.equal(result.replans, 1);
  assert.equal(generated, 2);
  assert.equal(loops, 2);
});

test('计划生成失败后可在上限内重规划', async () => {
  const { ctx } = makeCtx();
  const { store } = memoryStore();
  let generated = 0;

  const result = await runTaskPlan(
    ctx,
    {
      goal: '生成失败后恢复',
      budget: { maxReplans: 1 },
      generatePlan: async () => {
        generated += 1;
        if (generated === 1) throw new Error('生成器暂时不可用');
        return planOf(step('s1'));
      },
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    { store, runLoop: async () => completedLoop() },
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.attempts, 2);
  assert.equal(result.replans, 1);
  assert.equal(generated, 2);
});

test('maxReplans=0 时步骤失败直接收敛为 step_failed', async () => {
  const { ctx } = makeCtx();
  const { store } = memoryStore();
  let generated = 0;

  const result = await runTaskPlan(
    ctx,
    {
      goal: '关闭重规划',
      budget: { maxReplans: 0 },
      generatePlan: async () => {
        generated += 1;
        return planOf(step('s1'));
      },
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () => completedLoop({ status: 'failed', stopReason: 'failed' }),
    },
  );

  assert.equal(result.status, 'failed');
  assert.equal(result.stopReason, 'step_failed');
  assert.equal(result.attempts, 1);
  assert.equal(result.replans, 0);
  assert.equal(generated, 1);
});

test('等待审批直接收敛，不消耗重规划次数', async () => {
  const { ctx } = makeCtx();
  const { store } = memoryStore();
  let generated = 0;

  const result = await runTaskPlan(
    ctx,
    {
      goal: '等待人工',
      generatePlan: async () => {
        generated += 1;
        return planOf(step('s1'));
      },
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () =>
        completedLoop({
          status: 'waiting_approval',
          stopReason: 'approval_pending',
        }),
    },
  );

  assert.equal(result.status, 'waiting_approval');
  assert.equal(result.stopReason, 'approval_pending');
  assert.equal(result.replans, 0);
  assert.equal(generated, 1);
});

test('计划级轮次预算跨步骤累计，触顶后不再启动下一步', async () => {
  const { ctx } = makeCtx();
  const { store } = memoryStore();
  let loops = 0;

  const result = await runTaskPlan(
    ctx,
    {
      goal: '只能跑一轮',
      budget: { maxSteps: 1 },
      generatePlan: async () => planOf(step('s1'), step('s2')),
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () => {
        loops += 1;
        return completedLoop();
      },
    },
  );

  assert.equal(result.status, 'stopped');
  assert.equal(result.stopReason, 'step_limit');
  assert.equal(loops, 1);
  assert.equal(result.steps.length, 1);
});

test('显式生成器 + 声明式工具执行器可组合成最小计划链路', async () => {
  const { ctx } = makeCtx();
  const { store } = memoryStore();
  const stepWithTool = step('s1', 'demo.echo');
  stepWithTool.args = { text: 'hello' };

  const result = await runTaskPlan(
    ctx,
    {
      goal: '调用一次声明工具',
      generatePlan: createExplicitPlanGenerator([stepWithTool]),
      resolveStep: createDeclaredToolStepResolver(),
    },
    {},
    {
      store,
      runLoop: async (_ctx, boundedSpec) => {
        const intent = await boundedSpec.decide(
          ctx,
          { turn: 1, scratch: {}, history: [] },
        );
        assert.equal(intent.action, 'tool');
        assert.equal(intent.tool, 'demo.echo');
        return completedLoop();
      },
    },
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.steps[0].stepId, 's1');
});

test('步骤失败时把部分副作用交给形态 C 补偿', async () => {
  const compensationCalls: Array<Record<string, unknown>> = [];
  const { ctx } = makeCtx({
    compensation: {
      run: async (input: Parameters<KernelContext['compensation']['run']>[0]) => {
        compensationCalls.push(input as unknown as Record<string, unknown>);
        return {
          id: 'cmp_test',
          status: 'completed',
          stopReason: 'completed',
          steps: [],
          approvalId: null,
          error: null,
        };
      },
    } as unknown as KernelContext['compensation'],
  });
  const { store } = memoryStore();
  const failing = step('s1');
  failing.compensation = [{ stepId: 'reimburse_hold' }];

  const result = await runTaskPlan(
    ctx,
    {
      goal: '失败补偿',
      budget: { maxReplans: 0 },
      generatePlan: createExplicitPlanGenerator([failing]),
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () => completedLoop({ status: 'failed', stopReason: 'failed', error: '工具失败' }),
    },
  );

  assert.equal(compensationCalls.length, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.stopReason, 'step_failed');
  assert.equal(result.steps[0].compensationId, 'cmp_test');
  assert.equal(result.steps[0].compensationStatus, 'completed');
});

test('补偿失败时计划收敛为 compensation_failed', async () => {
  const { ctx } = makeCtx({
    compensation: {
      run: async () => ({
        id: 'cmp_failed',
        status: 'failed',
        stopReason: 'step_failed',
        steps: [],
        approvalId: null,
        error: '回滚失败',
      }),
    } as unknown as KernelContext['compensation'],
  });
  const { store } = memoryStore();
  const failing = step('s1');
  failing.compensation = [{ stepId: 'reimburse_hold' }];

  const result = await runTaskPlan(
    ctx,
    {
      goal: '补偿失败',
      budget: { maxReplans: 2 },
      generatePlan: createExplicitPlanGenerator([failing]),
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () => completedLoop({ status: 'failed', stopReason: 'failed', error: '工具失败' }),
    },
  );

  assert.equal(result.status, 'failed');
  assert.equal(result.stopReason, 'compensation_failed');
  assert.equal(result.replans, 0);
});

test('审批通过后续跑：跳过待审批步骤并执行剩余步骤', async () => {
  const { ctx } = makeCtx();
  const { store } = memoryStore();
  const plan = planOf(step('s1'), step('s2'));
  let loops = 0;

  const result = await runTaskPlan(
    ctx,
    {
      goal: '审批后续跑',
      generatePlan: async () => {
        throw new Error('续跑不应重新生成计划');
      },
      resolveStep: () => ({ decide: finishIntent }),
    },
    {},
    {
      store,
      runLoop: async () => {
        loops += 1;
        return completedLoop();
      },
      resume: {
        planId: 'tp_resume',
        tenantId: 't-default',
        instanceId: 'inst_test',
        scenarioKey: 'test.planner',
        goal: '审批后续跑',
        input: {},
        budget: DEFAULT_TASK_PLAN_BUDGET,
        plan,
        plans: [plan],
        completedSteps: [plan.steps[0]],
        stepRecords: [
          {
            planId: 'tp_resume',
            attempt: 1,
            stepId: 's1',
            title: '步骤 s1',
            status: 'waiting_approval',
            stopReason: 'approval_pending',
            sessionId: 'sb_wait',
            steps: 1,
            toolCalls: 0,
            costUnits: 1,
            durationMs: 5,
            output: null,
            error: null,
            approvalId: 'kap_test',
            compensationId: null,
            compensationStatus: null,
            compensationError: null,
          },
        ],
        outputs: {},
        lastOutput: null,
        attempts: 1,
        replans: 0,
        usage: { steps: 1, toolCalls: 0, costUnits: 1, durationMs: 5, plans: 1, replans: 0 },
        approvalId: 'kap_test',
        pendingStepId: 's1',
        pendingStepIndex: 0,
        decision: 'approved',
        plannerOptions: { model_alias: 'test' },
      },
    },
  );

  assert.equal(result.status, 'completed');
  assert.equal(loops, 1);
  assert.equal(result.planId, 'tp_resume');
});

test('LLM 计划生成器只产出计划数据，并容忍代码块包裹', async () => {
  const generator = createLlmTaskPlanGenerator(
    { model_alias: 'test-model', max_steps: 3 },
    {
      chat: async () => ({
        success: true,
        data: {
          model: 'test-model',
          latency_ms: 1,
          content:
            '```json\n{"goal":"查询并处理","steps":[{"id":"s1","title":"查询","intent":"调用工具","tool":"demo.echo","args":{"text":"hi"}}]}\n```',
        },
      }),
    },
  );
  const { ctx } = makeCtx();
  const plan = await generator(ctx, {
    goal: '查询并处理',
    input: {},
    attempt: 0,
    previousPlan: null,
    completedSteps: [],
    failure: null,
  });
  assert.equal(plan.goal, '查询并处理');
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].tool, 'demo.echo');
});

test('LLM 调用失败映射为 PLAN_GENERATION_FAILED', async () => {
  const generator = createLlmTaskPlanGenerator(
    { model_alias: 'test-model' },
    {
      chat: async () => ({
        success: false,
        error: { code: 500, message: '模型服务不可用', type: 'unknown' },
      }),
    },
  );
  const { ctx } = makeCtx();
  await assert.rejects(
    generator(ctx, {
      goal: '失败',
      input: {},
      attempt: 0,
      previousPlan: null,
      completedSteps: [],
      failure: null,
    }),
    /PLAN_GENERATION_FAILED|模型服务不可用/,
  );
});
