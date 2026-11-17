import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMechanismToolDescriptor,
  buildParamDescriptor,
  sanitizeToolName,
  type ToolModelLike,
  type ToolVariableLike,
} from './mechanism-tools';

const model: ToolModelLike = {
  id: 'mm_hyb_1',
  code: 'MM-HYB-001',
  name: '转炉终点温度组合模型',
  description: '机理 + LLM 组合',
  kind: 'hybrid',
  mechanism_type: 'physical',
  process_code: 'BOF',
  line_id: 'line_bof_1',
  version: 2,
  version_id: 'mmv_2',
  status: 'published',
  enabled: true,
};

const variables: ToolVariableLike[] = [
  {
    direction: 'input',
    code: 'tap_temp',
    name: '出钢温度',
    unit: '℃',
    dimension: 'temperature',
    data_type: 'number',
    required: true,
    min_value: 1600,
    max_value: 1750,
    description: '转炉终点温度',
  },
  {
    direction: 'input',
    code: 'grade',
    name: '钢种',
    data_type: 'string',
    required: true,
    enum_values: ['Q235', 'HRB400'],
  },
  {
    direction: 'parameter',
    code: 'eff',
    name: '效率系数',
    data_type: 'number',
    required: true,
    default_value: 0.92,
  },
  {
    direction: 'output',
    code: 'y',
    name: '预测温度',
    unit: '℃',
    dimension: 'temperature',
    data_type: 'number',
  },
  {
    direction: 'output',
    code: 'confidence',
    name: '置信度',
    data_type: 'number',
  },
];

test('sanitizeToolName：小写化、非法字符替换、长度截断', () => {
  assert.equal(sanitizeToolName('MM-HYB-001'), 'mechanism_mm_hyb_001');
  assert.equal(sanitizeToolName('  BOF/Calc #1  '), 'mechanism_bof_calc_1');
  assert.equal(sanitizeToolName(''), 'mechanism_model');
  assert.ok(sanitizeToolName('a'.repeat(80)).length <= 65);
});

test('buildParamDescriptor：保留量纲/范围/枚举/默认值', () => {
  const d = buildParamDescriptor(variables[0], true);
  assert.equal(d.name, 'tap_temp');
  assert.equal(d.type, 'number');
  assert.equal(d.unit, '℃');
  assert.equal(d.dimension, 'temperature');
  assert.equal(d.required, true);
  assert.equal(d.minimum, 1600);
  assert.equal(d.maximum, 1750);
  assert.deepEqual(d.enum, []);

  const grade = buildParamDescriptor(variables[1], true);
  assert.equal(grade.type, 'string');
  assert.deepEqual(grade.enum, ['Q235', 'HRB400']);
  assert.equal(grade.unit, null);
});

test('buildMechanismToolDescriptor：入参 schema 只含 input/parameter，必填仅 input', () => {
  const desc = buildMechanismToolDescriptor(model, variables);
  assert.equal(desc.tool_id, 'mmtool_mm_hyb_1');
  assert.equal(desc.name, 'mechanism_mm_hyb_001');
  assert.equal(desc.kind, 'hybrid');
  assert.equal(desc.version, 2);
  assert.equal(desc.endpoint, '/api/v1/mechanism-tools/mm_hyb_1/invoke');
  assert.deepEqual(Object.keys(desc.input_schema.properties), ['tap_temp', 'grade', 'eff']);
  assert.deepEqual(desc.input_schema.required, ['tap_temp', 'grade']);
  assert.equal(desc.input_schema.additionalProperties, false);

  const tap = desc.input_schema.properties.tap_temp;
  assert.equal(tap.type, 'number');
  assert.equal(tap['x-unit'], '℃');
  assert.equal(tap['x-dimension'], 'temperature');
  assert.equal(tap.minimum, 1600);
  assert.equal(tap.maximum, 1750);

  const eff = desc.input_schema.properties.eff;
  assert.equal(eff.default, 0.92);
  assert.equal(desc.parameters.find((p) => p.name === 'eff')?.required, false);
});

test('buildMechanismToolDescriptor：出参 schema 含量纲信息', () => {
  const desc = buildMechanismToolDescriptor(model, variables);
  assert.deepEqual(Object.keys(desc.output_schema.properties), ['y', 'confidence']);
  assert.deepEqual(desc.output_schema.required, ['y']);
  assert.equal(desc.output_schema.additionalProperties, true);
  assert.equal(desc.output_schema.properties.y['x-unit'], '℃');
  assert.equal(desc.outputs.find((o) => o.name === 'confidence')?.unit, null);
});

test('buildMechanismToolDescriptor：描述包含工序/产线/输出摘要', () => {
  const desc = buildMechanismToolDescriptor(model, variables);
  assert.ok(desc.description.includes('机理 + LLM 组合'));
  assert.ok(desc.description.includes('工序：BOF'));
  assert.ok(desc.description.includes('产线：line_bof_1'));
  assert.ok(desc.description.includes('y(℃)'));
});

test('buildMechanismToolDescriptor：无变量时 schema 为空对象', () => {
  const desc = buildMechanismToolDescriptor({ ...model, description: null }, []);
  assert.equal(desc.parameters.length, 0);
  assert.deepEqual(desc.input_schema.properties, {});
  assert.deepEqual(desc.input_schema.required, []);
  assert.equal(desc.description.includes('机理模型试算'), true);
});
