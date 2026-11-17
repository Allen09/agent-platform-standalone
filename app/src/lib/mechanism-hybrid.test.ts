import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeHybridVersion,
  parseJsonObject,
  renderHybridTemplate,
  resolveHybridMechanismInputs,
  validateHybridPlan,
} from './mechanism-hybrid';

const noopPersist = async () => {};

const goodMechanismFirst = {
  mode: 'mechanism_first',
  mechanism: {
    model_id: 'mm_child',
    version_policy: 'latest_published' as const,
    input_mapping: { t_in: '{{inputs.tap_temp}}', flow: '{{params.flow}}', fixed: 3 },
    params: { eff: 0.92 },
  },
  llm: { model_alias: 'steel-expert', on_failure: 'degrade' },
  output_var: 'llm_explanation',
};

const goodLlmFirst = {
  mode: 'llm_first',
  mechanism: { model_id: 'mm_child', version_policy: 'pinned', version: 2, input_mapping: { t_in: '{{inputs.tap_temp}}' } },
  llm: { model_alias: 'steel-expert', on_failure: 'degrade' },
  hypothesis: {
    schema: [
      { code: 't_in', unit: '℃', min: 1600, max: 1750 },
      { code: 'flow', unit: 't/h' },
    ],
    output_var: 'llm_hypothesis',
  },
  output_var: 'llm_explanation',
};

test('validateHybridPlan：合法编排返回空问题列表', () => {
  assert.deepEqual(validateHybridPlan(goodMechanismFirst), []);
  assert.deepEqual(validateHybridPlan(goodLlmFirst), []);
});

test('validateHybridPlan：缺失/非法字段被识别', () => {
  assert.deepEqual(validateHybridPlan(null), ['hybrid_plan 必须是对象']);
  assert.ok(validateHybridPlan({ mode: 'bad' }).some((m) => m.includes('mode')));
  assert.ok(validateHybridPlan({ mode: 'mechanism_first' }).some((m) => m.includes('mechanism')));
  assert.ok(validateHybridPlan({ mode: 'mechanism_first', mechanism: {}, llm: {} }).some((m) => m.includes('model_id')));
  assert.ok(
    validateHybridPlan({
      mode: 'mechanism_first',
      mechanism: { model_id: 'x', version_policy: 'pinned' },
      llm: { model_alias: 'a' },
    }).some((m) => m.includes('version')),
  );
  assert.ok(
    validateHybridPlan({
      mode: 'llm_first',
      mechanism: { model_id: 'x' },
      llm: { model_alias: 'a' },
      hypothesis: { schema: [{ code: 'a' }, { code: 'a' }] },
    }).some((m) => m.includes('重复')),
  );
});

test('resolveHybridMechanismInputs：显式映射与同名透传', () => {
  const mapped = resolveHybridMechanismInputs(
    goodMechanismFirst.mechanism,
    { tap_temp: 1680, other: 'x' },
    { flow: 120 },
  );
  assert.equal(mapped.t_in, 1680);
  assert.equal(mapped.flow, 120);
  assert.equal(mapped.fixed, 3);
  assert.equal(mapped.other, undefined);

  const passthrough = resolveHybridMechanismInputs({ model_id: 'm' }, { tap_temp: 1680, other: 'x' }, {});
  assert.equal(passthrough.tap_temp, 1680);
  assert.equal(passthrough.other, 'x');
});

test('renderHybridTemplate：嵌套取值、对象 JSON、缺失为空', () => {
  const text = renderHybridTemplate('输出={{mechanism.outputs.y}} 输入={{inputs.tap_temp}} 缺失={{x.y}} 对象={{inputs.obj}}', {
    inputs: { tap_temp: 1680, obj: { a: 1 } },
    mechanism: { outputs: { y: 1520 } },
  });
  assert.equal(text, '输出=1520 输入=1680 缺失= 对象={"a":1}');
});

test('parseJsonObject：普通 JSON / 代码块 / 非法内容', () => {
  assert.deepEqual(parseJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonObject('说明\n```json\n{"a":2}\n```'), { a: 2 });
  assert.equal(parseJsonObject('不是 JSON'), null);
  assert.equal(parseJsonObject(''), null);
});

test('mechanism_first：机理成功 → LLM 解释，落两步轨迹', async () => {
  const calls: Array<{ modelId: string; inputs: Record<string, unknown>; versionPolicy: string }> = [];
  const result = await executeHybridVersion({
    invocationId: 'inv_1',
    model: { id: 'mm_parent', code: 'MM-HYB-001' },
    version: { id: 'v1', version: 1, hybrid_plan: goodMechanismFirst },
    inputs: { tap_temp: 1680 },
    params: { flow: 120 },
    persistSteps: noopPersist,
    runMechanism: async (p) => {
      calls.push({ modelId: p.modelId, inputs: p.inputs, versionPolicy: p.versionPolicy });
      return {
        outputs: { y: 1520 },
        output_meta: { y: { unit: '℃', dimension: 'temperature' } },
        intermediate: { t_eff: 0.9 },
        unit_warnings: [],
        version: { id: 'cv1', version: 2 },
        invocation_id: 'inv_child',
      };
    },
    chat: async () => ({
      success: true,
      data: {
        model: 'steel-expert',
        content: '解释：炉温稳定，建议维持',
        usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
        latency_ms: 10,
      },
    }),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].versionPolicy, 'latest_published');
  assert.deepEqual(calls[0].inputs, { t_in: 1680, flow: 120, fixed: 3 });
  assert.equal(result.outputs.y, 1520);
  assert.equal(result.outputs.llm_explanation, '解释：炉温稳定，建议维持');
  assert.equal(result.degraded, false);
  assert.equal(result.steps.length, 2);
  assert.equal(result.steps[0].step_kind, 'mechanism');
  assert.equal(result.steps[0].model_ref, 'mechanism:mm_child@v2');
  assert.equal(result.steps[1].step_kind, 'llm');
  assert.equal(result.steps[1].total_tokens, 180);
});

test('mechanism_first：LLM 不可用 → 降级返回机理结果', async () => {
  const result = await executeHybridVersion({
    invocationId: 'inv_2',
    model: { id: 'mm_parent', code: 'MM-HYB-001' },
    version: { id: 'v1', version: 1, hybrid_plan: goodMechanismFirst },
    inputs: { tap_temp: 1680 },
    params: {},
    persistSteps: noopPersist,
    runMechanism: async () => ({
      outputs: { y: 1520 },
      version: { id: 'cv1', version: 1 },
      invocation_id: 'inv_child',
    }),
    chat: async () => ({ success: false, error: { message: '模型别名不存在' } }),
  });

  assert.equal(result.degraded, true);
  assert.equal(result.fallback_used, 'llm_unavailable');
  assert.equal(result.outputs.y, 1520);
  assert.equal(result.outputs.llm_explanation, null);
  assert.equal(result.outputs.llm_error, '模型别名不存在');
  assert.equal(result.steps[1].status, 'degraded');
  assert.equal(result.steps[1].fallback, 'llm_unavailable');
});

test('mechanism_first：机理失败 → 使用 fallback_outputs 继续解释', async () => {
  const plan = {
    ...goodMechanismFirst,
    mechanism: { ...goodMechanismFirst.mechanism, fallback_outputs: { y: 1500 } },
  };
  let llmCalled = false;
  const result = await executeHybridVersion({
    invocationId: 'inv_3',
    model: { id: 'mm_parent', code: 'MM-HYB-001' },
    version: { id: 'v1', version: 1, hybrid_plan: plan },
    inputs: { tap_temp: 1680 },
    params: {},
    persistSteps: noopPersist,
    runMechanism: async () => {
      throw new Error('子模型无已发布版本');
    },
    chat: async () => {
      llmCalled = true;
      return { success: true, data: { model: 'm', content: '降级解释', latency_ms: 5 } };
    },
  });

  assert.equal(llmCalled, true);
  assert.equal(result.degraded, true);
  assert.equal(result.fallback_used, 'mechanism_failed');
  assert.equal(result.outputs.y, 1500);
  assert.equal(result.outputs.mechanism_error, '子模型无已发布版本');
  assert.equal(result.steps[0].status, 'degraded');
});

test('mechanism_first：机理 abort → 抛出可读错误', async () => {
  const plan = {
    ...goodMechanismFirst,
    mechanism: { ...goodMechanismFirst.mechanism, on_failure: 'abort' },
  };
  await assert.rejects(
    executeHybridVersion({
      invocationId: 'inv_4',
      model: { id: 'mm_parent', code: 'MM-HYB-001' },
      version: { id: 'v1', version: 1, hybrid_plan: plan },
      inputs: {},
      params: {},
      persistSteps: noopPersist,
      runMechanism: async () => {
        throw new Error('超时');
      },
      chat: async () => ({ success: true, data: { model: 'm', content: 'x', latency_ms: 3 } }),
    }),
    /机理模型步骤失败：超时/,
  );
});

test('llm_first：LLM 假设 → 机理试算，输出假设与校验状态', async () => {
  let received: Record<string, unknown> = {};
  const result = await executeHybridVersion({
    invocationId: 'inv_5',
    model: { id: 'mm_parent', code: 'MM-HYB-002' },
    version: { id: 'v2', version: 1, hybrid_plan: goodLlmFirst },
    inputs: { tap_temp: 1680 },
    params: {},
    persistSteps: noopPersist,
    runMechanism: async (p) => {
      received = p.inputs;
      return {
        outputs: { y: 1510 },
        output_meta: {},
        intermediate: {},
        unit_warnings: [],
        version: { id: 'cv2', version: 2 },
        invocation_id: 'inv_child2',
      };
    },
    chat: async () => ({
      success: true,
      data: {
        model: 'steel-expert',
        content: '```json\n{"t_in":1685,"flow":118}\n```',
        usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
        latency_ms: 8,
      },
    }),
  });

  assert.equal(received.t_in, 1685);
  assert.equal(received.flow, 118);
  assert.deepEqual(result.hypothesis, { t_in: 1685, flow: 118 });
  assert.deepEqual(result.outputs.llm_hypothesis, { t_in: 1685, flow: 118 });
  assert.equal(result.outputs.mechanism_status, 'success');
  assert.equal(result.steps[0].step_kind, 'llm');
  assert.equal(result.steps[0].step_id, 'llm_hypothesis');
  assert.equal(result.steps[1].step_kind, 'mechanism');
  assert.equal(result.degraded, false);
});

test('llm_first：LLM 不可用 → 仅机理试算并标记降级', async () => {
  const result = await executeHybridVersion({
    invocationId: 'inv_6',
    model: { id: 'mm_parent', code: 'MM-HYB-002' },
    version: { id: 'v2', version: 1, hybrid_plan: goodLlmFirst },
    inputs: { tap_temp: 1680 },
    params: {},
    persistSteps: noopPersist,
    runMechanism: async () => ({
      outputs: { y: 1505 },
      version: { id: 'cv2', version: 2 },
      invocation_id: 'inv_child3',
    }),
    chat: async () => ({ success: false, error: { message: 'LLM 网关不可达' } }),
  });

  assert.equal(result.degraded, true);
  assert.equal(result.fallback_used, 'llm_unavailable');
  assert.equal(result.hypothesis, null);
  assert.equal(result.outputs.llm_explanation, null);
  assert.equal(result.outputs.y, 1505);
  assert.equal(result.outputs.mechanism_status, 'success');
  assert.equal(result.steps[0].status, 'degraded');
});

test('llm_first：LLM 返回非法 JSON → 降级标记 llm_invalid_json', async () => {
  const result = await executeHybridVersion({
    invocationId: 'inv_7',
    model: { id: 'mm_parent', code: 'MM-HYB-002' },
    version: { id: 'v2', version: 1, hybrid_plan: goodLlmFirst },
    inputs: {},
    params: {},
    persistSteps: noopPersist,
    runMechanism: async () => ({ outputs: { y: 1 }, version: { id: 'c', version: 1 }, invocation_id: 'i' }),
    chat: async () => ({ success: true, data: { model: 'm', content: '这不是 JSON', latency_ms: 4 } }),
  });
  assert.equal(result.degraded, true);
  assert.equal(result.fallback_used, 'llm_invalid_json');
  assert.equal(result.hypothesis, null);
});

test('llm_first：LLM abort 且失败 → 抛出可读错误', async () => {
  const plan = { ...goodLlmFirst, llm: { ...goodLlmFirst.llm, on_failure: 'abort' } };
  await assert.rejects(
    executeHybridVersion({
      invocationId: 'inv_8',
      model: { id: 'mm_parent', code: 'MM-HYB-002' },
      version: { id: 'v2', version: 1, hybrid_plan: plan },
      inputs: {},
      params: {},
      persistSteps: noopPersist,
      runMechanism: async () => ({ outputs: {}, version: { id: 'c', version: 1 }, invocation_id: 'i' }),
      chat: async () => ({ success: false, error: { message: '超时' } }),
    }),
    /LLM 步骤失败：超时/,
  );
});

test('非法编排在执行时直接抛出可读问题列表', async () => {
  await assert.rejects(
    executeHybridVersion({
      invocationId: 'inv_9',
      model: { id: 'mm_parent', code: 'MM-HYB-003' },
      version: { id: 'v3', version: 1, hybrid_plan: { mode: 'bad' } },
      inputs: {},
      params: {},
      persistSteps: noopPersist,
      runMechanism: async () => ({ outputs: {}, version: { id: 'c', version: 1 }, invocation_id: 'i' }),
    }),
    /mode 仅支持/,
  );
});
