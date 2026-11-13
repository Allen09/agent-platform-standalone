import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectAliasNamesForModel,
  findFreeTextReferencesInGraph,
  findLlmReferencesInGraph,
  scanWorkflowFreeText,
  scanWorkflowRows,
  strictFreeTextRefsEnabled,
} from './llm-references';

const graph = {
  nodes: [
    { id: 'n1', type: 'llm', data: { label: '意图识别', model_alias: 'fast' } },
    { id: 'n2', type: 'llm', data: { label: '总结', model_id: 'm_1' } },
    { id: 'n3', type: 'start', data: { label: '开始' } },
  ],
  edges: [],
};

test('别名归属：从 model_aliases 行中提取引用该模型的别名', () => {
  const rows = [
    { alias: 'fast', models: [{ model_id: 'm_1' }, { model_id: 'm_2' }] },
    { alias: 'slow', models: [{ model_id: 'm_3' }] },
    { alias: 'broken', models: 'oops' },
  ];
  assert.deepEqual(collectAliasNamesForModel(rows, 'm_1'), ['fast']);
  assert.deepEqual(collectAliasNamesForModel(rows, 'm_9'), []);
});

test('引用扫描：别名 / model_id 命中', () => {
  const refs = findLlmReferencesInGraph(graph, {
    modelId: 'm_1',
    modelName: 'GPT-4o',
    aliasNames: ['fast'],
  });
  assert.equal(refs.length, 2);
  assert.deepEqual(refs.map((r) => r.via).sort(), ['alias', 'model_id']);
  assert.deepEqual(refs.map((r) => r.node_id).sort(), ['n1', 'n2']);
});

test('引用扫描：无引用时不误报（保持正常删除行为）', () => {
  const refs = findLlmReferencesInGraph(graph, {
    modelId: 'm_9',
    modelName: 'Another',
    aliasNames: ['other'],
  });
  assert.deepEqual(refs, []);
});

test('引用扫描：多工作流聚合与图信封兼容', () => {
  const rows = [
    { id: 'wf_1', name: '温控优化', graph_json: graph },
    {
      id: 'wf_2',
      name: '质量诊断',
      graph_json: { data: { graph_json: graph } },
    },
    { id: 'wf_3', name: '无关流程', graph_json: { nodes: [{ id: 'x', type: 'start', data: {} }] } },
  ];
  const refs = scanWorkflowRows(rows, { modelId: 'm_1', aliasNames: ['fast'] });
  assert.equal(refs.length, 4);
  assert.deepEqual(
    Array.from(new Set(refs.map((r) => r.workflow_id))).sort(),
    ['wf_1', 'wf_2'],
  );
  assert.equal(refs.find((r) => r.workflow_id === 'wf_1')?.workflow_name, '温控优化');
});

test('引用扫描：容忍空/非法图数据', () => {
  assert.deepEqual(findLlmReferencesInGraph(null, { modelId: 'm_1', aliasNames: [] }), []);
  assert.deepEqual(findLlmReferencesInGraph('bad-json', { modelId: 'm_1', aliasNames: [] }), []);
  assert.deepEqual(findLlmReferencesInGraph({ nodes: [{ id: 'n', type: 'llm' }] }, { modelId: 'm_1', aliasNames: [] }), []);
});

test('严格模式开关：默认关闭，仅 1/true/on 开启', () => {
  assert.equal(strictFreeTextRefsEnabled({}), false);
  assert.equal(strictFreeTextRefsEnabled({ LLM_DELETE_STRICT_REFS: '0' }), false);
  assert.equal(strictFreeTextRefsEnabled({ LLM_DELETE_STRICT_REFS: 'false' }), false);
  assert.equal(strictFreeTextRefsEnabled({ LLM_DELETE_STRICT_REFS: '1' }), true);
  assert.equal(strictFreeTextRefsEnabled({ LLM_DELETE_STRICT_REFS: 'true' }), true);
  assert.equal(strictFreeTextRefsEnabled({ LLM_DELETE_STRICT_REFS: 'ON' }), true);
});

test('自由文本扫描：精确 token 命中提示词，词边界避免误伤', () => {
  const promptGraph = {
    nodes: [
      {
        id: 'n1',
        type: 'llm',
        data: {
          label: '总结',
          prompt: '请调用 llm-pro 模型总结这段钢材质检结果',
          system_prompt: '你是一个使用 GPT-4o 风格的助手',
        },
      },
      {
        id: 'n2',
        type: 'llm',
        data: {
          label: '对比',
          prompt: 'llm-pro-max 和 llm-pro2 都不是同一个模型，fastest 也不是它',
        },
      },
      {
        id: 'n3',
        type: 'llm',
        data: {
          label: 'llm-pro 提示', // label 不是提示词字段，不扫描
          messages: [{ role: 'system', content: '用 fast 回答' }],
        },
      },
    ],
    edges: [],
  };
  const hits = findFreeTextReferencesInGraph(promptGraph, {
    modelName: 'llm-pro',
    aliasNames: ['fast', 'GPT-4o'],
  });
  // n1: llm-pro + GPT-4o；n2: 只有 GPT-4o 不含（未出现）；n3: messages.content 里的 fast
  const fields = hits.map((h) => h.field).sort();
  assert.deepEqual(fields, [
    'nodes[0].data.prompt',
    'nodes[0].data.system_prompt',
    'nodes[2].data.messages[0].content',
  ]);
  assert.equal(hits.find((h) => h.field === 'nodes[0].data.prompt')?.matched, 'llm-pro');
  assert.ok(hits.find((h) => h.field === 'nodes[0].data.prompt')?.snippet.includes('llm-pro'));
  // label 里的 "llm-pro 提示" 不被扫描
  assert.equal(hits.some((h) => h.field.includes('label')), false);
});

test('自由文本扫描：正常提及（子串/更长 token）不误拦', () => {
  const graph = {
    nodes: [
      { id: 'n1', type: 'llm', data: { prompt: '使用 llm-pro-max 与 llm-pro2 完成推理' } },
      { id: 'n2', type: 'llm', data: { prompt: 'fastest 模式与 breakfast 组合都不相同' } },
    ],
  };
  assert.deepEqual(
    findFreeTextReferencesInGraph(graph, { modelName: 'llm-pro', aliasNames: ['fast'] }),
    [],
  );
});

test('自由文本扫描：多工作流聚合，返回字段与片段', () => {
  const rows = [
    {
      id: 'wf_1',
      name: '温控优化',
      graph_json: { nodes: [{ id: 'n1', data: { prompt_template: '请用 llm-pro 生成解释' } }] },
    },
    { id: 'wf_2', name: '无关流程', graph_json: { nodes: [{ id: 'n1', data: { prompt: '用别的模型' } }] } },
  ];
  const hits = scanWorkflowFreeText(rows, { modelName: 'llm-pro', aliasNames: [] });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].workflow_id, 'wf_1');
  assert.equal(hits[0].workflow_name, '温控优化');
  assert.equal(hits[0].source, 'workflow');
  assert.equal(hits[0].field, 'nodes[0].data.prompt_template');
});
