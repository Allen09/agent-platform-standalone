// 生成期结构约束：把工具 input_schema 编译成 strict 兼容的 params schema。
//
// 只用于 response_format（约束模型生成），不改变校验口径：
// 校验仍以工具原始 input_schema 为准（validateProposalInput）。
// 无法在不丢失语义的前提下严格化时返回 null，调用方回退为自由对象 params。

import type { ScenarioManifest, ToolValueSchema } from '../contracts';

export type ParamsConstraintMode = 'fixed' | 'union' | 'free';

export interface ParamsConstraint {
  /** 生成期 params 的 JSON Schema；null 表示保持自由对象 */
  schema: Record<string, unknown> | null;
  mode: ParamsConstraintMode;
  /** 参与约束的工具名 */
  tools: string[];
}

const SCALAR_KEYS = ['enum', 'minimum', 'maximum', 'minLength', 'maxLength'] as const;

function typesOf(schema: ToolValueSchema): string[] {
  if (!schema.type) return [];
  return Array.isArray(schema.type) ? schema.type.map(String) : [String(schema.type)];
}

function withType(type: string | string[], nullable: boolean): string | string[] {
  if (!nullable) return type;
  const list = Array.isArray(type) ? type : [type];
  return list.includes('null') ? list : [...list, 'null'];
}

/**
 * 生成 strict 兼容的 schema：
 * - 对象一律 additionalProperties=false，required 覆盖全部字段（strict 的硬要求）；
 * - 原本非必填的字段放宽为 `<type>|null` 表达“缺省”，生成后由 stripOptionalNulls 移除；
 * - 空对象、显式 additionalProperties=true、无 items 的数组等无法严格化的情形返回 null。
 */
export function strictifyForGeneration(schema: ToolValueSchema): Record<string, unknown> | null {
  const types = typesOf(schema);
  const nonNull = types.filter((type) => type !== 'null');
  if (nonNull.length !== 1) return null;
  const kind = nonNull[0];
  const nullable = types.includes('null');

  if (kind === 'object') {
    const properties = schema.properties ?? {};
    const keys = Object.keys(properties);
    // 空对象锁不住任何字段；显式允许扩展字段时无法在 strict 下保留语义
    if (keys.length === 0 || schema.additionalProperties === true) return null;
    const required = new Set(schema.required ?? []);
    const props: Record<string, unknown> = {};
    for (const key of keys) {
      const child = strictifyForGeneration(properties[key]);
      if (!child) return null;
      props[key] = required.has(key) ? child : asNullable(child);
    }
    const out: Record<string, unknown> = {
      type: withType('object', nullable),
      additionalProperties: false,
      required: keys,
      properties: props,
    };
    if (typeof schema.description === 'string') out.description = schema.description;
    return out;
  }

  if (kind === 'array') {
    if (!schema.items) return null;
    const items = strictifyForGeneration(schema.items);
    if (!items) return null;
    const out: Record<string, unknown> = { type: withType('array', nullable), items };
    if (typeof schema.description === 'string') out.description = schema.description;
    return out;
  }

  if (kind !== 'string' && kind !== 'number' && kind !== 'integer' && kind !== 'boolean') return null;
  const out: Record<string, unknown> = { type: withType(kind, nullable) };
  for (const key of SCALAR_KEYS) {
    if (schema[key] !== undefined) out[key] = schema[key];
  }
  if (typeof schema.description === 'string') out.description = schema.description;
  return out;
}

function asNullable(schema: Record<string, unknown>): Record<string, unknown> {
  const type = schema.type;
  if (typeof type === 'string') {
    return { ...schema, type: type === 'null' ? ['null'] : [type, 'null'] };
  }
  if (Array.isArray(type)) {
    return type.includes('null') ? schema : { ...schema, type: [...type, 'null'] };
  }
  return schema;
}

/**
 * 规划 params 的生成期约束。
 *   fixed：已知目标工具，直接套用其 input_schema；
 *   union：工具未知且所有工具都可严格化，用 anyOf 覆盖全部候选；
 *   free ：存在不可严格化的工具（空对象 / additionalProperties=true 等），保持自由对象。
 */
export function planParamsConstraint(
  manifest: ScenarioManifest,
  toolName: string | null,
): ParamsConstraint {
  const free: ParamsConstraint = { schema: null, mode: 'free', tools: [] };
  const tools = manifest.tools ?? [];

  if (toolName) {
    const tool = tools.find((item) => item.name === toolName);
    const schema = tool?.input_schema ? strictifyForGeneration(tool.input_schema) : null;
    return schema ? { schema, mode: 'fixed', tools: [toolName] } : free;
  }

  if (tools.length === 0) return free;
  const branches: Record<string, unknown>[] = [];
  for (const tool of tools) {
    if (!tool.input_schema) return free;
    const branch = strictifyForGeneration(tool.input_schema);
    if (!branch) return free;
    branches.push(branch);
  }
  if (branches.length === 1) {
    return { schema: branches[0], mode: 'fixed', tools: [tools[0].name] };
  }
  return { schema: { anyOf: branches }, mode: 'union', tools: tools.map((tool) => tool.name) };
}

/** 把 params 约束写进 response_format，未提供约束时原样返回 */
export function applyParamsConstraint(
  responseFormat: Record<string, unknown>,
  paramsSchema: Record<string, unknown> | null,
): Record<string, unknown> {
  if (!paramsSchema) return responseFormat;
  const clone = JSON.parse(JSON.stringify(responseFormat)) as {
    json_schema?: { schema?: { properties?: Record<string, unknown> } };
  };
  const properties = clone.json_schema?.schema?.properties;
  if (!properties) return responseFormat;
  properties.params = paramsSchema;
  return clone;
}

/**
 * 归约生成期用于表达“缺省”的 null：
 * 非必填字段为 null 时整键删除，必填字段的 null 原样保留（交由校验报错）。
 */
export function stripOptionalNulls(schema: ToolValueSchema, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    const items = schema.items;
    return items ? value.map((item) => stripOptionalNulls(items, item)) : value;
  }
  if (typeof value !== 'object') return value;

  const record = value as Record<string, unknown>;
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (raw === null && !required.has(key)) continue;
    const child = properties[key];
    out[key] = child ? stripOptionalNulls(child, raw) : raw;
  }
  return out;
}
