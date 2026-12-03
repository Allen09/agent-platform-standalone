import type { ManifestTool, ScenarioManifest, ToolValueSchema } from '../contracts';
import { stableStringify } from '../util';

/**
 * 场景入参契约（内核侧，不依赖场景包实现）。
 *
 * 场景没有单独的 `inputs` 声明，入参事实来源是工具清单：
 *   - 工具级契约：该工具自己的 `input_schema`；
 *   - 场景级契约：所有写工具 `input_schema` 的并集（必填取并集，字段结构按首个声明）。
 * 提议创建时按这里的契约校验，避免只检查“第一个写工具”而漏掉其它写工具。
 */

/** 内核自己生成、不需要业务方提供的字段 */
export const GENERATED_INPUT_FIELDS = new Set([
  'item_id',
  'event_id',
  'instance_id',
  'tenant_id',
  'proposal_id',
  'run_id',
  'node_id',
  'approval_id',
]);

/** 运行期由内核注入的身份/上下文字段；策略可以引用，但不要求业务入参提供 */
export const INJECTED_INPUT_FIELDS = new Set([
  'actor_id',
  'actor_role',
  'tenant_id',
  'instance_id',
  'run_id',
  'proposal_id',
  'intent',
  'scenario_key',
  'item_id',
  'event_id',
  'approval_id',
]);

/**
 * 仲裁前由信号层注入的命名空间根：机理输出 / 平台内信号 / 联锁结果。
 * 这些字段不在场景入参契约里，但策略规则可以合法引用。
 */
export const SIGNAL_INPUT_ROOTS = new Set(['mechanism', 'signal', 'interlock']);

export function isSignalInputField(field: string): boolean {
  return SIGNAL_INPUT_ROOTS.has(String(field ?? '').split('.')[0]);
}

/** 某些闸门天然拿不到的上下文字段，缺失时不做 fail-closed 判定 */
export const OPTIONAL_RUNTIME_FIELDS = new Set([
  'instance_id',
  'run_id',
  'node_id',
  'approval_id',
  'proposal_id',
  'intent',
  'scenario_key',
  'item_id',
  'event_id',
]);

export interface ScenarioInputContract {
  properties: Record<string, ToolValueSchema>;
  required: string[];
  /** 字段 → 声明它的工具名，用于错误信息 */
  sources: Record<string, string[]>;
  /** 同名字段在不同写工具里结构不一致时记录下来，供准入告警 */
  conflicts: Array<{ field: string; tools: string[] }>;
}

function effectiveSideEffect(tool: ManifestTool): 'read' | 'write' | 'destructive' {
  if (tool.side_effect) return tool.side_effect;
  return tool.mode === 'write' ? 'write' : 'read';
}

export function isWriteTool(tool: ManifestTool): boolean {
  return effectiveSideEffect(tool) !== 'read';
}

export function writeTools(manifest: ScenarioManifest): ManifestTool[] {
  return (manifest.tools ?? []).filter(isWriteTool);
}

/** 场景级入参契约：所有写工具并集；没有写工具时退化为全部工具 */
export function scenarioInputContract(manifest: ScenarioManifest): ScenarioInputContract {
  const tools = writeTools(manifest);
  const selected = tools.length > 0 ? tools : manifest.tools ?? [];
  const properties: Record<string, ToolValueSchema> = {};
  const required = new Set<string>();
  const sources: Record<string, string[]> = {};
  const conflicts: Array<{ field: string; tools: string[] }> = [];

  for (const tool of selected) {
    const schema = tool.input_schema;
    if (!schema) continue;
    for (const [field, child] of Object.entries(schema.properties ?? {})) {
      if (!sources[field]) sources[field] = [];
      sources[field].push(tool.name);
      if (!properties[field]) {
        properties[field] = child;
        continue;
      }
      if (stableStringify(properties[field]) !== stableStringify(child)) {
        const existing = conflicts.find((item) => item.field === field);
        if (existing) {
          existing.tools.push(tool.name);
        } else {
          conflicts.push({ field, tools: [sources[field][0], tool.name] });
        }
      }
    }
    for (const field of schema.required ?? []) {
      if (!GENERATED_INPUT_FIELDS.has(field)) required.add(field);
    }
  }

  return { properties, required: Array.from(required), sources, conflicts };
}

export function typeMatches(value: unknown, type: string): boolean {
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
 * 结构校验：类型 / 必填 / 枚举 / 未知字段。
 * 与工具出口使用同一份实现，避免「提议期」与「执行期」两套口径。
 */
export function collectSchemaErrors(
  value: unknown,
  schema: ToolValueSchema,
  path: string,
  errors: string[] = [],
): string[] {
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(value, type))) {
      errors.push(`${path} 期望 ${types.join('|')}，实际 ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  }

  if (schema.enum && !schema.enum.some((item) => stableStringify(item) === stableStringify(value))) {
    errors.push(`${path} 不在枚举范围内（允许：${schema.enum.map((item) => stableStringify(item)).join(' / ')}）`);
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in record) || record[key] === undefined) {
        errors.push(`${path}.${key} 缺失（必填）`);
      }
    }
    const properties = schema.properties ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) errors.push(`${path}.${key} 未在 schema 中声明`);
      }
    }
    for (const [key, child] of Object.entries(properties)) {
      if (!(key in record) || record[key] === undefined) continue;
      collectSchemaErrors(record[key], child, `${path}.${key}`, errors);
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      collectSchemaErrors(value[i], schema.items, `${path}[${i}]`, errors);
    }
  }

  return errors;
}

/** 工具出口使用的单条校验（保持既有行为：返回第一条错误） */
export function validateValueAgainstSchema(
  value: unknown,
  schema: ToolValueSchema,
  path: string,
): string | null {
  return collectSchemaErrors(value, schema, path)[0] ?? null;
}

/**
 * 提议入参校验。
 *   - 指定工具：严格按该工具 input_schema（含未知字段策略）；
 *   - 未指定工具：按场景级契约校验必填并集，并对已提供的字段校验类型/枚举。
 */
export function validateProposalInput(
  manifest: ScenarioManifest,
  toolName: string | null,
  params: Record<string, unknown>,
): string[] {
  if (toolName) {
    const tool = (manifest.tools ?? []).find((item) => item.name === toolName);
    if (!tool?.input_schema) return [];
    return collectSchemaErrors(params, tool.input_schema, '$');
  }

  const contract = scenarioInputContract(manifest);
  const errors: string[] = [];
  for (const field of contract.required) {
    if (!(field in params) || params[field] === undefined) {
      errors.push(`$.${field} 缺失（必填，来源工具：${(contract.sources[field] ?? []).join(', ')}）`);
    }
  }
  for (const [field, value] of Object.entries(params)) {
    const schema = contract.properties[field];
    if (!schema) continue;
    collectSchemaErrors(value, schema, `$.${field}`, errors);
  }
  return errors;
}

/** 策略字段一致性校验：某条策略可用的输入字段集合 */
export function inputFieldsForPolicy(
  manifest: ScenarioManifest,
  toolName: string | null,
): Set<string> {
  const fields = new Set<string>(INJECTED_INPUT_FIELDS);
  if (toolName) {
    const tool = (manifest.tools ?? []).find((item) => item.name === toolName);
    for (const field of Object.keys(tool?.input_schema?.properties ?? {})) fields.add(field);
    return fields;
  }
  for (const tool of manifest.tools ?? []) {
    for (const field of Object.keys(tool.input_schema?.properties ?? {})) fields.add(field);
  }
  return fields;
}
