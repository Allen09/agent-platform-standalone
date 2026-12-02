/**
 * 工具参数执行前校验（fail-closed）。
 *
 * 顺序：JSON 解析 → 对象 → 大小/深度 → 服务端字段剥离 → schema 校验 →
 *       未知字段拒绝 → 服务端字段覆盖 → 破坏性操作审批闸。
 */

export const SERVER_OWNED_FIELDS = [
  'tenant_id',
  'instance_id',
  'run_id',
  'node_id',
  'approval_id',
  'proposal_id',
  'actor_id',
  'actor_role',
  'scenario_key',
  'item_id',
  'event_id',
] as const;

const SERVER_OWNED = new Set<string>(SERVER_OWNED_FIELDS);

export type ToolSideEffect = 'read' | 'write' | 'destructive';

export interface ToolArgumentContract {
  name: string;
  /** JSON Schema（对象） */
  parameters?: Record<string, unknown> | null;
  sideEffect?: ToolSideEffect;
}

export interface ToolValidationOptions {
  /** 内核提供的服务端字段，最终覆盖模型入参 */
  serverFields?: Record<string, unknown>;
  /** 是否已有有效审批（破坏性工具必需） */
  approved?: boolean;
  maxBytes?: number;
  maxDepth?: number;
  /** 默认 true：schema 未显式允许时拒绝未知字段 */
  strictUnknown?: boolean;
}

export type ToolValidationCode =
  | 'invalid_json'
  | 'not_object'
  | 'too_large'
  | 'too_deep'
  | 'schema_invalid'
  | 'unknown_field'
  | 'needs_approval';

export type ToolValidationResult =
  | { ok: true; args: Record<string, unknown>; overridden: string[] }
  | { ok: false; code: ToolValidationCode; reason: string; needsApproval?: boolean };

const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_MAX_DEPTH = 6;

function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function typesOf(schema: Record<string, unknown>): string[] {
  const type = schema.type;
  if (typeof type === 'string') return [type];
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === 'string');
  return [];
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case 'null': return value === null;
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'number': return typeof value === 'number';
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    default: return true;
  }
}

function depthOf(value: unknown, depth = 0): number {
  if (value === null || typeof value !== 'object') return depth;
  if (depth > 12) return depth;
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  let max = depth;
  for (const child of children) {
    max = Math.max(max, depthOf(child, depth + 1));
    if (max > 12) return max;
  }
  return max;
}

function validateValue(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
  strictUnknown: boolean,
): void {
  if (errors.length >= 5) return;
  if (!schema || typeof schema !== 'object') return;

  const expected = typesOf(schema);
  if (expected.length > 0 && !expected.some((type) => typeMatches(value, type))) {
    errors.push(`${path} 类型应为 ${expected.join('|')}，实际 ${jsonType(value)}`);
    return;
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const ok = schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value));
    if (!ok) errors.push(`${path} 不在枚举范围内`);
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path} 长度小于 ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path} 长度大于 ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path} 小于最小值 ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path} 大于最大值 ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path} 元素数量小于 ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path} 元素数量大于 ${schema.maxItems}`);
    }
    const items = schema.items;
    if (items && typeof items === 'object' && !Array.isArray(items)) {
      value.forEach((item, index) =>
        validateValue(item, items as Record<string, unknown>, `${path}[${index}]`, errors, strictUnknown),
      );
    }
    return;
  }

  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties && typeof schema.properties === 'object'
      ? schema.properties
      : {}) as Record<string, unknown>;
    const required = Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : [];
    for (const key of required) {
      if (!(key in record)) errors.push(`${path}.${key} 必填`);
    }
    const allowExtra = schema.additionalProperties === true || !strictUnknown;
    for (const [key, child] of Object.entries(record)) {
      const childSchema = properties[key];
      if (childSchema && typeof childSchema === 'object' && !Array.isArray(childSchema)) {
        validateValue(child, childSchema as Record<string, unknown>, `${path}.${key}`, errors, strictUnknown);
      } else if (!allowExtra) {
        errors.push(`${path}.${key} 是未声明字段`);
      }
    }
  }
}

export function validateToolCall(
  contract: ToolArgumentContract,
  rawArgs: string,
  options: ToolValidationOptions = {},
): ToolValidationResult {
  const strictUnknown = options.strictUnknown !== false;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;

  let parsed: unknown;
  try {
    parsed = rawArgs && rawArgs.trim() ? JSON.parse(rawArgs) : {};
  } catch {
    return { ok: false, code: 'invalid_json', reason: `工具 ${contract.name} 的参数不是合法 JSON` };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'not_object', reason: `工具 ${contract.name} 的参数必须是对象` };
  }

  const input = { ...(parsed as Record<string, unknown>) };
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > maxBytes) {
    return { ok: false, code: 'too_large', reason: `工具 ${contract.name} 的参数超过 ${maxBytes} 字节` };
  }
  if (depthOf(input) > maxDepth) {
    return { ok: false, code: 'too_deep', reason: `工具 ${contract.name} 的参数嵌套超过 ${maxDepth} 层` };
  }

  // 服务端字段先剥离，避免被当成未知字段或被模型伪造
  const overridden: string[] = [];
  for (const field of SERVER_OWNED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, field)) {
      delete input[field];
      overridden.push(field);
    }
  }

  const errors: string[] = [];
  if (contract.parameters && typeof contract.parameters === 'object') {
    validateValue(input, contract.parameters, contract.name, errors, strictUnknown);
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: 'schema_invalid',
      reason: errors.join('；'),
    };
  }

  if (contract.sideEffect === 'destructive' && !options.approved) {
    return {
      ok: false,
      code: 'needs_approval',
      reason: `工具 ${contract.name} 是破坏性操作，需要人工审批`,
      needsApproval: true,
    };
  }

  const args = { ...input, ...(options.serverFields ?? {}) };
  return { ok: true, args, overridden };
}

/** 从 OpenAI tools 定义里提取 name / parameters，便于在聊天工具循环里校验 */
export function toolContractFromOpenAiTool(tool: unknown): ToolArgumentContract | null {
  if (!tool || typeof tool !== 'object') return null;
  const fn = (tool as { function?: unknown }).function;
  if (!fn || typeof fn !== 'object') return null;
  const record = fn as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  if (!name) return null;
  const parameters =
    record.parameters && typeof record.parameters === 'object' && !Array.isArray(record.parameters)
      ? (record.parameters as Record<string, unknown>)
      : null;
  return { name, parameters };
}
