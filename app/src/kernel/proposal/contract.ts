// 场景级模型输出契约：与平台全局契约合并、校验、生成 response_format
// 只服务端使用；合并规则「只能收窄，不能放宽」。
import type { ScenarioManifest, ToolValueSchema } from '../contracts';
import { sha256, stableStringify } from '../util';

/** 平台全局契约的五个字段（场景不可删除、不可放宽类型） */
export const GLOBAL_PROPOSAL_FIELDS = [
  'intent',
  'tool',
  'params',
  'reasoning',
  'confidence',
] as const;

/** 平台全局提议 JSON Schema（未配置场景契约时的唯一来源） */
export const GLOBAL_PROPOSAL_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [...GLOBAL_PROPOSAL_FIELDS],
  properties: {
    intent: { type: 'string', minLength: 1 },
    tool: { type: ['string', 'null'] },
    params: { type: 'object' },
    reasoning: { type: ['string', 'null'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
};

export const PROPOSAL_SCHEMA_NAME = 'kernel_proposal';

/**
 * 保留字段：原生 function calling 协议的键。
 * 场景契约不得声明，避免提议里的数据被下游误当成真实工具调用。
 */
export const RESERVED_PROPOSAL_FIELDS = [
  'tool_calls',
  'function_call',
  'function',
  'arguments',
] as const;

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function asTypeList(schema: ToolValueSchema): string[] | null {
  if (!schema.type) return null;
  return Array.isArray(schema.type) ? schema.type.map(String) : [String(schema.type)];
}

function isNullOnly(schema: ToolValueSchema): boolean {
  const types = asTypeList(schema);
  return Boolean(types && types.length === 1 && types[0] === 'null');
}

/** 工具入参字段 → 声明该字段的工具名（用于冲突提示） */
function toolInputFields(manifest: ScenarioManifest): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const tool of manifest.tools ?? []) {
    for (const field of Object.keys(tool.input_schema?.properties ?? {})) {
      const list = map.get(field) ?? [];
      list.push(tool.name);
      map.set(field, list);
    }
  }
  return map;
}

const ALLOWED_NARROW_KEYS = new Set([
  'type',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'description',
]);

/**
 * 收窄一个已存在的全局字段。
 * 返回合并后的 schema 与错误；任何「放宽」都会产生错误。
 */
function narrowField(
  field: string,
  base: ToolValueSchema,
  patch: unknown,
): { schema: ToolValueSchema; errors: string[] } {
  const errors: string[] = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { schema: base, errors: [`字段 ${field} 的收窄规则必须是对象`] };
  }
  const next = clone(base);

  if (field === 'params') {
    const illegal = Object.keys(patch).filter((key) => key !== 'description');
    if (illegal.length > 0) {
      errors.push(
        `字段 params 的内部结构由工具 input_schema 管理，场景契约不得修改（非法项：${illegal.join(', ')}）`,
      );
    }
    if (typeof (patch as Record<string, unknown>).description === 'string') {
      next.description = (patch as Record<string, unknown>).description as string;
    }
    return { schema: next, errors };
  }

  for (const key of Object.keys(patch)) {
    if (!ALLOWED_NARROW_KEYS.has(key)) {
      errors.push(`字段 ${field} 不允许声明 ${key}（只能收窄类型/枚举/边界或覆盖 description）`);
    }
  }
  const p = patch as Record<string, unknown>;

  if (p.type !== undefined) {
    const baseTypes = asTypeList(base) ?? [];
    const patchTypes = Array.isArray(p.type) ? p.type.map(String) : [String(p.type)];
    const widened = patchTypes.filter((type) => !baseTypes.includes(type));
    if (widened.length > 0) {
      errors.push(`字段 ${field} 不能放宽类型：${widened.join('|')} 不在 ${baseTypes.join('|')} 内`);
    } else {
      next.type = p.type as ToolValueSchema['type'];
    }
  }

  if (p.enum !== undefined) {
    if (!Array.isArray(p.enum) || p.enum.length === 0) {
      errors.push(`字段 ${field} 的 enum 必须是非空数组`);
    } else if (base.enum) {
      const outside = p.enum.filter(
        (item) => !base.enum!.some((allowed) => stableStringify(allowed) === stableStringify(item)),
      );
      if (outside.length > 0) {
        errors.push(
          `字段 ${field} 的 enum 不能超出全局范围（越界：${outside.map((v) => stableStringify(v)).join(', ')}）`,
        );
      } else {
        next.enum = p.enum;
      }
    } else {
      next.enum = p.enum;
    }
  }

  const lowerBound = (key: 'minimum' | 'minLength', stricter: (patchValue: number, baseValue: number) => boolean) => {
    const value = p[key];
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`字段 ${field} 的 ${key} 必须是数字`);
      return;
    }
    const baseValue = base[key];
    if (baseValue !== undefined && stricter(value, baseValue)) {
      errors.push(`字段 ${field} 的 ${key} 不能放宽（当前 ${baseValue}，提交 ${value}）`);
      return;
    }
    next[key] = value;
  };
  const upperBound = (key: 'maximum' | 'maxLength', stricter: (patchValue: number, baseValue: number) => boolean) => {
    const value = p[key];
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`字段 ${field} 的 ${key} 必须是数字`);
      return;
    }
    const baseValue = base[key];
    if (baseValue !== undefined && stricter(value, baseValue)) {
      errors.push(`字段 ${field} 的 ${key} 不能放宽（当前 ${baseValue}，提交 ${value}）`);
      return;
    }
    next[key] = value;
  };
  lowerBound('minimum', (a, b) => a < b);
  lowerBound('minLength', (a, b) => a < b);
  upperBound('maximum', (a, b) => a > b);
  upperBound('maxLength', (a, b) => a > b);

  if (typeof p.description === 'string') next.description = p.description;
  return { schema: next, errors };
}

export interface MergedProposalContract {
  schema: Record<string, unknown>;
  responseFormat: Record<string, unknown>;
  source: 'global' | 'scenario';
  digest: string;
  /** 场景新增的字段名（不在平台全局字段内） */
  extraFields: string[];
  errors: string[];
}

/**
 * 合并平台全局契约与场景契约。
 *
 * - properties：新增字段，或收窄全局字段；
 * - required：并集（全局必填不可删）；
 * - additionalProperties / strict：锁定为 false / true；
 * - 新增字段不得与任一工具 input_schema 的字段同名。
 */
export function mergeProposalContract(manifest: ScenarioManifest): MergedProposalContract {
  const errors: string[] = [];
  const contract = manifest.model_output;
  const proposal = contract?.proposal;

  const schema = clone(GLOBAL_PROPOSAL_SCHEMA) as {
    required: string[];
    properties: Record<string, ToolValueSchema>;
    [key: string]: unknown;
  };

  const extraFields: string[] = [];
  const toolFields = toolInputFields(manifest);

  if (contract && Object.keys(contract).some((key) => key !== 'proposal')) {
    errors.push('model_output 仅支持 proposal 配置项');
  }
  if (proposal?.strict !== undefined && proposal.strict !== true) {
    errors.push('model_output.proposal.strict 只能为 true（不允许弱化后端强约束）');
  }
  if (proposal?.additionalProperties !== undefined && proposal.additionalProperties !== false) {
    errors.push('model_output.proposal.additionalProperties 只能为 false');
  }

  const configured =
    Boolean(proposal) &&
    ((proposal?.properties && Object.keys(proposal.properties).length > 0) ||
      (proposal?.required && proposal.required.length > 0));

  if (!configured) {
    return {
      schema,
      responseFormat: {
        type: 'json_schema',
        json_schema: { name: PROPOSAL_SCHEMA_NAME, strict: true, schema },
      },
      source: 'global',
      digest: sha256(stableStringify(schema)),
      extraFields: [],
      errors,
    };
  }

  const patchProperties = proposal?.properties ?? {};
  if (!patchProperties || typeof patchProperties !== 'object' || Array.isArray(patchProperties)) {
    errors.push('model_output.proposal.properties 必须是对象');
  } else {
    for (const [field, patch] of Object.entries(patchProperties)) {
      if (!FIELD_NAME.test(field)) {
        errors.push(`字段名不合法：${field}（只允许字母/数字/下划线，且不能以数字开头）`);
        continue;
      }
      if (schema.properties[field]) {
        const narrowed = narrowField(field, schema.properties[field], patch);
        errors.push(...narrowed.errors);
        schema.properties[field] = narrowed.schema;
        continue;
      }
      if ((RESERVED_PROPOSAL_FIELDS as readonly string[]).includes(field)) {
        errors.push(
          `字段 ${field} 为保留字段（原生 function calling 结构），不能在场景契约中声明；单次工具调用请用 tool + params 表达`,
        );
        continue;
      }
      const conflicts = toolFields.get(field);
      if (conflicts) {
        errors.push(`字段 ${field} 与工具入参同名（工具：${conflicts.join(', ')}），请在 params 内表达该业务事实`);
        continue;
      }
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        errors.push(`新增字段 ${field} 的 schema 必须是对象`);
        continue;
      }
      const schemaOfField = patch as ToolValueSchema;
      if (!schemaOfField.type) {
        errors.push(`新增字段 ${field} 必须声明 type`);
        continue;
      }
      if (schemaOfField.enum !== undefined && (!Array.isArray(schemaOfField.enum) || schemaOfField.enum.length === 0)) {
        errors.push(`新增字段 ${field} 的 enum 必须是非空数组`);
        continue;
      }
      schema.properties[field] = clone(schemaOfField);
      extraFields.push(field);
    }
  }

  const additions = Array.isArray(proposal?.required) ? proposal!.required : [];
  if (proposal?.required !== undefined && !Array.isArray(proposal.required)) {
    errors.push('model_output.proposal.required 必须是数组');
  }
  const required = new Set<string>(GLOBAL_PROPOSAL_FIELDS);
  for (const field of additions) {
    if (typeof field !== 'string') {
      errors.push('required 只能包含字段名');
      continue;
    }
    if (GLOBAL_PROPOSAL_FIELDS.includes(field as (typeof GLOBAL_PROPOSAL_FIELDS)[number])) {
      required.add(field);
      continue;
    }
    // 保留字段已在 properties 阶段报错，这里不再重复提示
    if ((RESERVED_PROPOSAL_FIELDS as readonly string[]).includes(field)) continue;
    if (!schema.properties[field]) {
      errors.push(`required 字段 ${field} 未在 properties 中声明`);
      continue;
    }
    if (isNullOnly(schema.properties[field])) {
      errors.push(`required 字段 ${field} 不能只允许 null`);
      continue;
    }
    required.add(field);
  }
  schema.required = Array.from(required);

  return {
    schema,
    responseFormat: {
      type: 'json_schema',
      json_schema: { name: PROPOSAL_SCHEMA_NAME, strict: true, schema },
    },
    source: 'scenario',
    digest: sha256(stableStringify(schema)),
    extraFields,
    errors,
  };
}

/** 保存（草稿 API）与准入共用：返回契约错误列表，空数组表示合法 */
export function validateScenarioOutputContract(manifest: ScenarioManifest): string[] {
  const contract = manifest?.model_output;
  if (contract === undefined) return [];
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return ['model_output 必须是对象'];
  }
  if (contract.proposal === undefined) {
    return Object.keys(contract).some((key) => key !== 'proposal')
      ? ['model_output 仅支持 proposal 配置项']
      : [];
  }
  if (!contract.proposal || typeof contract.proposal !== 'object' || Array.isArray(contract.proposal)) {
    return ['model_output.proposal 必须是对象'];
  }
  return mergeProposalContract(manifest).errors;
}

/** 版本列表展示用摘要（不返回完整 schema） */
export function describeProposalContract(manifest: ScenarioManifest): {
  configured: boolean;
  source: 'global' | 'scenario';
  digest: string;
  fields: string[];
  required: string[];
} {
  const merged = mergeProposalContract(manifest);
  const mergedSchema = merged.schema as { required?: string[]; properties?: Record<string, unknown> };
  return {
    configured: merged.source === 'scenario',
    source: merged.source,
    digest: merged.digest,
    fields: Object.keys(mergedSchema.properties ?? {}),
    required: mergedSchema.required ?? [],
  };
}
