/**
 * Agent 工具化：把已发布的机理/hybrid 模型暴露成可发现、可调用的工具。
 *
 * 复用现有 MCP 工具注册表 mcp_tools（source_service='mechanism'），
 * 不另造平行机制；工具名/描述/入参/出参 schema 全部由变量清单自动生成。
 * 本文件只负责注册与发现，实际调用必须走 mechanism.ts 的 invokeModel 统一链路。
 */
import { queryDb } from '@/lib/db';

export interface ToolVariableLike {
  direction: string;
  code: string;
  name: string;
  unit?: string | null;
  dimension?: string | null;
  data_type?: string | null;
  required?: boolean;
  default_value?: unknown;
  min_value?: number | null;
  max_value?: number | null;
  enum_values?: unknown[];
  description?: string | null;
}

export interface ToolModelLike {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  kind: string;
  mechanism_type?: string | null;
  process_code?: string | null;
  line_id?: string | null;
  version: number;
  version_id: string;
  status: string;
  enabled: boolean;
}

export interface ToolParamDescriptor {
  name: string;
  title: string;
  type: string;
  required: boolean;
  unit: string | null;
  dimension: string | null;
  description: string | null;
  default: unknown;
  minimum: number | null;
  maximum: number | null;
  enum: unknown[];
}

export interface MechanismToolDescriptor {
  tool_id: string;
  name: string;
  display_name: string;
  description: string;
  model_id: string;
  model_code: string;
  kind: string;
  version: number;
  version_id: string;
  endpoint: string;
  parameters: ToolParamDescriptor[];
  outputs: ToolParamDescriptor[];
  input_schema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: false;
  };
  output_schema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: string[];
    additionalProperties: true;
  };
}

const TOOL_PREFIX = 'mechanism';

export function sanitizeToolName(code: string): string {
  const slug = String(code)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 55);
  return `${TOOL_PREFIX}_${slug || 'model'}`;
}

function jsonTypeFor(dataType?: string | null): string {
  const t = String(dataType ?? 'number').toLowerCase();
  if (t === 'integer' || t === 'int') return 'integer';
  if (t === 'boolean' || t === 'bool') return 'boolean';
  if (t === 'string' || t === 'text') return 'string';
  if (t === 'array') return 'array';
  if (t === 'object' || t === 'json') return 'object';
  return 'number';
}

export function buildParamDescriptor(v: ToolVariableLike, required: boolean): ToolParamDescriptor {
  return {
    name: v.code,
    title: v.name,
    type: jsonTypeFor(v.data_type),
    required,
    unit: v.unit ?? null,
    dimension: v.dimension ?? null,
    description: v.description ?? null,
    default: v.default_value ?? null,
    minimum: v.min_value ?? null,
    maximum: v.max_value ?? null,
    enum: Array.isArray(v.enum_values) ? v.enum_values : [],
  };
}

export function buildMechanismToolDescriptor(
  model: ToolModelLike,
  variables: ToolVariableLike[],
): MechanismToolDescriptor {
  const inputVars = variables.filter((v) => v.direction === 'input' || v.direction === 'parameter');
  const outputVars = variables.filter((v) => v.direction === 'output');
  const parameters = inputVars.map((v) =>
    buildParamDescriptor(v, v.direction === 'input' && Boolean(v.required)),
  );
  const outputs = outputVars.map((v) => buildParamDescriptor(v, true));
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const p of parameters) {
    const prop: Record<string, unknown> = {
      type: p.type,
      title: p.title,
      description: p.description ?? p.title,
    };
    if (p.unit) prop['x-unit'] = p.unit;
    if (p.dimension) prop['x-dimension'] = p.dimension;
    if (p.default !== null && p.default !== undefined) prop.default = p.default;
    if (p.minimum !== null) prop.minimum = p.minimum;
    if (p.maximum !== null) prop.maximum = p.maximum;
    if (p.enum.length > 0) prop.enum = p.enum;
    properties[p.name] = prop;
    if (p.required) required.push(p.name);
  }
  const outProps: Record<string, Record<string, unknown>> = {};
  for (const p of outputs) {
    const prop: Record<string, unknown> = {
      type: p.type,
      title: p.title,
      description: p.description ?? p.title,
    };
    if (p.unit) prop['x-unit'] = p.unit;
    if (p.dimension) prop['x-dimension'] = p.dimension;
    outProps[p.name] = prop;
  }
  const outRequired = outputs.filter((o) => o.unit || o.dimension).map((o) => o.name);
  const descParts = [
    model.description ?? `${model.name} 机理模型试算`,
    `工序：${model.process_code ?? '-'}`,
    model.line_id ? `产线：${model.line_id}` : null,
    outputs.length > 0
      ? `输出：${outputs.map((o) => `${o.name}${o.unit ? `(${o.unit})` : ''}`).join('、')}`
      : null,
  ].filter(Boolean);
  return {
    tool_id: `mmtool_${model.id}`,
    name: sanitizeToolName(model.code),
    display_name: model.name,
    description: descParts.join('；'),
    model_id: model.id,
    model_code: model.code,
    kind: model.kind,
    version: model.version,
    version_id: model.version_id,
    endpoint: `/api/v1/mechanism-tools/${model.id}/invoke`,
    parameters,
    outputs,
    input_schema: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
    output_schema: {
      type: 'object',
      properties: outProps,
      required: outRequired,
      additionalProperties: true,
    },
  };
}

interface PublishedRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  kind: string;
  mechanism_type: string | null;
  process_code: string | null;
  line_id: string | null;
  status: string;
  enabled: boolean;
  version_id: string;
  version: number;
}

async function loadPublishedModels(): Promise<PublishedRow[]> {
  const { rows } = await queryDb(
    `SELECT m.id, m.code, m.name, m.description, m.kind, m.mechanism_type, m.process_code, m.line_id,
            m.status, m.enabled, v.id AS version_id, v.version
       FROM mechanism_models m
       JOIN mechanism_model_versions v ON v.model_id = m.id AND v.version = m.published_version
      WHERE m.status = 'published' AND m.enabled = true AND m.kind IN ('mechanism', 'hybrid')
      ORDER BY m.process_code NULLS LAST, m.code`,
  );
  return rows as PublishedRow[];
}

async function loadVariablesByVersion(versionIds: string[]): Promise<Map<string, ToolVariableLike[]>> {
  const map = new Map<string, ToolVariableLike[]>();
  if (versionIds.length === 0) return map;
  const { rows } = await queryDb(
    `SELECT * FROM mechanism_model_variables WHERE version_id = ANY($1::text[]) ORDER BY sort_order, code`,
    [versionIds],
  );
  for (const r of rows as Array<Record<string, unknown>>) {
    const vid = String(r.version_id);
    if (!map.has(vid)) map.set(vid, []);
    map.get(vid)!.push({
      direction: String(r.direction),
      code: String(r.code),
      name: String(r.name),
      unit: (r.unit as string | null) ?? null,
      dimension: (r.dimension as string | null) ?? null,
      data_type: (r.data_type as string | null) ?? null,
      required: Boolean(r.required),
      default_value: r.default_value ?? null,
      min_value: r.min_value === null || r.min_value === undefined ? null : Number(r.min_value),
      max_value: r.max_value === null || r.max_value === undefined ? null : Number(r.max_value),
      enum_values: Array.isArray(r.enum_values) ? r.enum_values : [],
      description: (r.description as string | null) ?? null,
    });
  }
  return map;
}

/** 生成全部已发布模型的工具描述（未发布天然不出现） */
export async function listPublishedToolDescriptors(): Promise<MechanismToolDescriptor[]> {
  const models = await loadPublishedModels();
  const variableMap = await loadVariablesByVersion(models.map((m) => m.version_id));
  return models.map((m) =>
    buildMechanismToolDescriptor(
      {
        id: m.id,
        code: m.code,
        name: m.name,
        description: m.description,
        kind: m.kind,
        mechanism_type: m.mechanism_type,
        process_code: m.process_code,
        line_id: m.line_id,
        version: Number(m.version),
        version_id: m.version_id,
        status: m.status,
        enabled: m.enabled,
      },
      variableMap.get(m.version_id) ?? [],
    ),
  );
}

/** 把描述同步进既有 mcp_tools 注册表；下线的工具置为 disabled/hidden */
export async function syncMechanismTools(): Promise<{ synced: number; disabled: number }> {
  const descriptors = await listPublishedToolDescriptors();
  let synced = 0;
  for (const d of descriptors) {
    await queryDb(
      `INSERT INTO mcp_tools
         (id, name, description, param_count, source_service, visibility, status, input_schema, output_schema,
          connection_id, resource_uri, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'mechanism','model_visible','enabled',$5::jsonb,$6::jsonb,NULL,$7,now(),now())
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         param_count = EXCLUDED.param_count,
         source_service = 'mechanism',
         visibility = 'model_visible',
         status = 'enabled',
         input_schema = EXCLUDED.input_schema,
         output_schema = EXCLUDED.output_schema,
         resource_uri = EXCLUDED.resource_uri,
         updated_at = now()`,
      [
        d.tool_id,
        d.name,
        d.description,
        d.parameters.length,
        JSON.stringify(d.parameters),
        JSON.stringify(d.outputs),
        `mechanism://models/${d.model_id}`,
      ],
    );
    synced += 1;
  }
  const keep = descriptors.map((d) => d.tool_id);
  const { rowCount } = await queryDb(
    `UPDATE mcp_tools SET status = 'disabled', visibility = 'hidden', updated_at = now()
      WHERE source_service = 'mechanism'
        AND id <> ALL($1::text[])`,
    [keep],
  );
  return { synced, disabled: Number(rowCount ?? 0) };
}

/** 通过工具 ID 或模型 ID 定位已注册的工具 */
export async function resolveMechanismTool(toolIdOrModelId: string): Promise<{
  tool_id: string;
  model_id: string;
  source_service: string;
  status: string;
} | null> {
  const { rows } = await queryDb(
    `SELECT id, resource_uri, source_service, status FROM mcp_tools
      WHERE source_service = 'mechanism'
        AND (id = $1 OR resource_uri = $2)
      LIMIT 1`,
    [toolIdOrModelId, `mechanism://models/${toolIdOrModelId}`],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const uri = String(row.resource_uri ?? '');
  return {
    tool_id: String(row.id),
    model_id: uri.startsWith('mechanism://models/') ? uri.slice('mechanism://models/'.length) : '',
    source_service: String(row.source_service),
    status: String(row.status),
  };
}
