import type { CapabilityName, ScenarioManifest, ScenarioOutputContract, ToolAdapterSpec } from '../contracts';
import { KernelError } from '../errors';

/**
 * 场景模板：业务人员填参数即可生成 manifest。
 *
 * 三条约束：
 *   1. 模板只产出「通用语义」清单，不出现任何行业词；
 *   2. 工具一律通过 adapter 声明，运行期仍走统一工具出口；
 *   3. 生成的 manifest 必须再走 `admitScenario`，非法配置在准入期给出可读原因。
 */

export type ScenarioTemplateKey = 'approval' | 'long_transaction' | 'event';

export interface TemplateParam {
  name: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  required?: boolean;
  default?: string | number | boolean;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
  help?: string;
}

export interface ScenarioTemplateDefinition {
  key: ScenarioTemplateKey;
  label: string;
  description: string;
  shape: 'E' | 'C' | 'D';
  params: TemplateParam[];
  example: Record<string, unknown>;
}

const COMMON_PARAMS: TemplateParam[] = [
  {
    name: 'key',
    label: '场景 key',
    type: 'string',
    required: true,
    placeholder: '例如 demo.approval',
    help: 'domain.action 形式，只能用小写字母、数字、下划线与点',
  },
  {
    name: 'version',
    label: '版本',
    type: 'string',
    default: '1.0.0',
    help: '语义化版本；新草稿必须与已存在版本不同',
  },
];

export const SCENARIO_TEMPLATES: ScenarioTemplateDefinition[] = [
  {
    key: 'approval',
    label: '审批型',
    description: '创建实例 → 打开一条审批 → 通过/驳回后关单。无需外部工具，适合人工确认类场景。',
    shape: 'E',
    params: [
      ...COMMON_PARAMS,
      {
        name: 'assignee',
        label: '审批人规则',
        type: 'select',
        default: 'admin',
        options: [
          { value: 'admin', label: '管理员' },
          { value: 'org_manager', label: '组织负责人' },
        ],
      },
      {
        name: 'timeout_seconds',
        label: '审批超时（秒）',
        type: 'number',
        default: 3600,
        help: '超时按拒绝处理，由内核审批扫描器触发',
      },
      {
        name: 'approval_prompt',
        label: '审批提示',
        type: 'string',
        default: '请确认本次操作',
      },
    ],
    example: { key: 'demo.approval', version: '1.0.0', assignee: 'admin', timeout_seconds: 3600 },
  },
  {
    key: 'long_transaction',
    label: '长事务型',
    description:
      '创建实例 → 写入本场景表 → 执行正向工具 → 失败时按声明补偿/回到安全值。默认使用本场景表的 SQL 适配器。',
    shape: 'C',
    params: [
      ...COMMON_PARAMS,
      {
        name: 'forward_url',
        label: '正向 HTTP 地址（可选）',
        type: 'string',
        placeholder: '留空则用本场景表 SQL 适配器',
        help: '与补偿地址同时填写时改用 HTTP 适配器',
      },
      {
        name: 'compensate_url',
        label: '补偿 HTTP 地址（可选）',
        type: 'string',
        placeholder: '留空则用本场景表 SQL 适配器',
      },
      {
        name: 'allow_private_host',
        label: '允许访问内网地址',
        type: 'boolean',
        default: false,
        help: '仅在内网联调时需要；默认拒绝回环/私网，避免 SSRF',
      },
      {
        name: 'read_sql',
        label: '回读 SQL（可选）',
        type: 'string',
        placeholder: 'SELECT id, status FROM scn_<key>_items WHERE tenant_id = :tenant_id AND id = :item_id',
        help: '填写后会在收尾前通过只读工具回读一行，确认写入结果；必须是单条 select 且带 tenant_id',
      },
      {
        name: 'required_output_field',
        label: '正向工具必填出参（可选）',
        type: 'string',
        placeholder: '例如 ok',
        help: '填写后要求 HTTP 正向工具返回体里包含该字段，缺失按出参结构不符失败',
      },
      {
        name: 'forward_timeout_ms',
        label: '正向工具超时（毫秒）',
        type: 'number',
        default: 10000,
        help: 'HTTP 适配器超时，1-60000；超时按调用失败处理并进入补偿',
      },
    ],
    example: { key: 'demo.long_run', version: '1.0.0' },
  },
  {
    key: 'event',
    label: '事件型',
    description:
      '接收一个事件 → 调用一次工具落库/转发 → 收敛到终态。默认把事件写入本场景表，也可转发到 HTTP。',
    shape: 'D',
    params: [
      ...COMMON_PARAMS,
      {
        name: 'sink',
        label: '落点',
        type: 'select',
        default: 'sql',
        options: [
          { value: 'sql', label: '写入本场景表（SQL）' },
          { value: 'http', label: '转发到 HTTP' },
        ],
      },
      {
        name: 'http_url',
        label: 'HTTP 地址',
        type: 'string',
        placeholder: 'sink=http 时必填',
      },
      {
        name: 'http_method',
        label: 'HTTP 方法',
        type: 'select',
        default: 'POST',
        options: [
          { value: 'POST', label: 'POST' },
          { value: 'PUT', label: 'PUT' },
          { value: 'PATCH', label: 'PATCH' },
        ],
      },
      {
        name: 'allow_private_host',
        label: '允许访问内网地址',
        type: 'boolean',
        default: false,
      },
    ],
    example: { key: 'demo.event', version: '1.0.0', sink: 'sql' },
  },
];

const KEY_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/;
const SEMVER = /^\d+\.\d+\.\d+$/;

export interface GeneratedScenario {
  template: ScenarioTemplateKey;
  manifest: ScenarioManifest;
  tablesDdl: string[];
}

export function listScenarioTemplates(): ScenarioTemplateDefinition[] {
  return SCENARIO_TEMPLATES;
}

export function getScenarioTemplate(key: string): ScenarioTemplateDefinition | null {
  return SCENARIO_TEMPLATES.find((item) => item.key === key) ?? null;
}

function str(params: Record<string, unknown>, name: string, fallback?: string): string | undefined {
  const value = params[name];
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).trim();
}

function bool(params: Record<string, unknown>, name: string): boolean {
  return params[name] === true || params[name] === 'true';
}

function num(params: Record<string, unknown>, name: string, fallback: number): number {
  const value = Number(params[name]);
  return Number.isFinite(value) ? value : fallback;
}

function tableNames(key: string): { items: string; events: string } {
  const base = `scn_${key.replace(/\./g, '_')}`;
  return { items: `${base}_items`, events: `${base}_events` };
}

function itemsDdl(table: string, initialStatus: string): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
       id text PRIMARY KEY DEFAULT md5(random()::text || clock_timestamp()::text),
       tenant_id text NOT NULL,
       instance_id text,
       status text NOT NULL DEFAULT '${initialStatus}',
       payload jsonb NOT NULL DEFAULT '{}'::jsonb,
       created_at timestamptz NOT NULL DEFAULT NOW(),
       updated_at timestamptz NOT NULL DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS idx_${table}_tenant_instance ON ${table} (tenant_id, instance_id)`,
  ];
}

function eventsDdl(table: string): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
       id text PRIMARY KEY DEFAULT md5(random()::text || clock_timestamp()::text),
       tenant_id text NOT NULL,
       instance_id text,
       kind text NOT NULL DEFAULT 'event',
       payload jsonb NOT NULL DEFAULT '{}'::jsonb,
       created_at timestamptz NOT NULL DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS idx_${table}_tenant_instance ON ${table} (tenant_id, instance_id)`,
  ];
}

function policyOf(key: string): ScenarioManifest['policies'] {
  return [
    {
      key: `${key}.gate`,
      version: 1,
      rules: [],
      default: 'pass',
      safety_level: 'low',
    },
  ];
}

const AUDIT_EVENTS: ScenarioManifest['audit_events'] = [
  { category: 'created', action: 'scenario.instance.created' },
  { category: 'state_changed', action: 'scenario.state.changed' },
  { category: 'denied', action: 'scenario.call.denied' },
  { category: 'decision', action: 'scenario.decision.recorded' },
];

function commonManifest(key: string, version: string): Pick<
  ScenarioManifest,
  'key' | 'version' | 'kernel_api' | 'declarative' | 'permissions' | 'quotas' | 'audit_events'
> {
  return {
    key,
    version,
    kernel_api: '^1.0.0',
    declarative: true,
    permissions: {
      // 资源类型全局唯一：带上场景 key，避免多个声明式场景互相占用。
      resource_types: [`${key}.item`],
      actions: [
        { name: `${key}.write`, mode: 'write' },
        { name: `${key}.read`, mode: 'read' },
      ],
      org_scope: false,
    },
    quotas: [],
    audit_events: AUDIT_EVENTS,
  };
}

function approvalManifest(params: Record<string, unknown>, key: string, version: string): ScenarioManifest {
  const tables = tableNames(key);
  const assignee = str(params, 'assignee', 'admin') as string;
  const timeout = Math.max(1, Math.round(num(params, 'timeout_seconds', 3600)));
  const prompt = str(params, 'approval_prompt', '请确认本次操作') as string;
  return {
    ...commonManifest(key, version),
    primary_shape: 'E',
    gate: { policy: `${key}.gate`, version: 1, on_reject: 'rejected' },
    entry: 'declarative.entry',
    approval_handler: 'declarative.on_approval',
    capabilities: ['instances', 'identity', 'authz', 'audit', 'approval', 'jobs', 'trace'],
    policies: policyOf(key),
    states: ['awaiting_approval', 'approved', 'rejected'],
    initial_state: 'awaiting_approval',
    terminal_states: ['approved', 'rejected'],
    transitions: [
      { from: 'awaiting_approval', event: 'approval_approved', to: 'approved' },
      { from: 'awaiting_approval', event: 'approval_rejected', to: 'rejected' },
      { from: 'awaiting_approval', event: 'gate_reject', to: 'rejected' },
    ],
    shapes: [
      {
        id: 'approval',
        type: 'E',
        assignee,
        timeout_seconds: timeout,
        on_timeout: 'reject',
        on_approve: 'approved',
        on_reject: 'rejected',
        description: prompt,
      },
    ],
    flows: [
      {
        key: 'default',
        default: true,
        steps: [{ prepare: 'declarative.prepare', step: 'approval' }],
      },
    ],
    tables: [tables.items],
  };
}

function longTransactionManifest(
  params: Record<string, unknown>,
  key: string,
  version: string,
): ScenarioManifest {
  const tables = tableNames(key);
  const forwardUrl = str(params, 'forward_url');
  const compensateUrl = str(params, 'compensate_url');
  if ((forwardUrl && !compensateUrl) || (!forwardUrl && compensateUrl)) {
    throw new KernelError('TEMPLATE_PARAM_INVALID', '正向地址与补偿地址必须同时填写，或同时留空');
  }
  const useHttp = Boolean(forwardUrl && compensateUrl);
  const allowPrivate = bool(params, 'allow_private_host');
  const readSql = str(params, 'read_sql');
  const requiredOutputField = str(params, 'required_output_field');
  const rawTimeout = params.forward_timeout_ms;
  if (
    rawTimeout !== undefined &&
    rawTimeout !== '' &&
    (!Number.isInteger(Number(rawTimeout)) || Number(rawTimeout) < 1 || Number(rawTimeout) > 60_000)
  ) {
    throw new KernelError(
      'TEMPLATE_PARAM_INVALID',
      `正向工具超时必须是 1-60000 的整数毫秒，当前为：${String(rawTimeout)}`,
    );
  }
  const forwardTimeoutMs = num(params, 'forward_timeout_ms', 10000);
  const policyKey = `${key}.gate`;

  const forwardAdapter: ToolAdapterSpec = useHttp
    ? {
        kind: 'http',
        method: 'POST',
        url: forwardUrl as string,
        allow_private_host: allowPrivate,
        timeout_ms: forwardTimeoutMs,
        body: { item_id: ':item_id', tenant_id: ':tenant_id' },
        ...(requiredOutputField
          ? { output_map: { [requiredOutputField]: `body.${requiredOutputField}` } }
          : {}),
      }
    : {
        kind: 'sql',
        sql: `UPDATE ${tables.items}
                 SET status = 'forwarded', updated_at = NOW()
               WHERE id = :item_id AND tenant_id = :tenant_id`,
      };
  const compensateAdapter: ToolAdapterSpec = useHttp
    ? {
        kind: 'http',
        method: 'POST',
        url: compensateUrl as string,
        allow_private_host: allowPrivate,
        body: { item_id: ':item_id', tenant_id: ':tenant_id' },
      }
    : {
        kind: 'sql',
        sql: `UPDATE ${tables.items}
                 SET status = 'compensated', updated_at = NOW()
               WHERE id = :item_id AND tenant_id = :tenant_id`,
      };

  return {
    ...commonManifest(key, version),
    primary_shape: 'C',
    gate: { policy: `${key}.gate`, version: 1, on_reject: 'safe' },
    entry: 'declarative.entry',
    capabilities: [
      'instances',
      'identity',
      'authz',
      'audit',
      'compensation',
      'approval',
      'jobs',
      'trace',
      'tools',
    ],
    policies: policyOf(key),
    states: ['running', 'completed', 'safe'],
    initial_state: 'running',
    terminal_states: ['completed', 'safe'],
    transitions: [
      { from: 'running', event: 'flow_completed', to: 'completed' },
      { from: 'running', event: 'safe_revert', to: 'safe' },
      { from: 'running', event: 'gate_reject', to: 'safe' },
    ],
    shapes: [
      {
        id: 'forward',
        type: 'C',
        handler: 'tool.forward',
        compensate: 'tool.forward.compensate',
        on_success: 'completed',
        description: useHttp ? '调用正向 HTTP 工具' : '更新本场景表状态',
      },
    ],
    flows: [
      {
        key: 'default',
        default: true,
        steps: [{ prepare: 'declarative.prepare', step: 'forward' }],
        finalize: 'declarative.finalize',
      },
    ],
    safe_revert: { handler: 'declarative.safe_revert', targets: ['safe'], on: ['failed', 'rejected'] },
    tools: [
      {
        name: 'forward',
        version: '1.0.0',
        description: '正向写入',
        action: `${key}.write`,
        mode: 'write',
        side_effect: 'write',
        risk_level: 'low',
        policy: { key: policyKey, version: 1 },
        idempotency_key_field: 'item_id',
        input_schema: {
          type: 'object',
          required: ['item_id'],
          properties: { item_id: { type: 'string' } },
          additionalProperties: true,
        },
        timeout_ms: forwardTimeoutMs,
        adapter: forwardAdapter,
        ...(requiredOutputField
          ? {
              output_schema: {
                type: 'object',
                required: [requiredOutputField],
                properties: { [requiredOutputField]: {} },
              },
            }
          : {}),
      },
      {
        name: 'forward.compensate',
        version: '1.0.0',
        description: '正向写入的补偿',
        action: `${key}.write`,
        mode: 'write',
        side_effect: 'write',
        risk_level: 'low',
        policy: { key: policyKey, version: 1 },
        idempotency_key_field: 'item_id',
        input_schema: {
          type: 'object',
          required: ['item_id'],
          properties: { item_id: { type: 'string' } },
          additionalProperties: true,
        },
        timeout_ms: 10000,
        adapter: compensateAdapter,
      },
      ...(readSql
        ? [
            {
              name: 'verify',
              version: '1.0.0',
              description: '收尾前回读一行，确认写入结果',
              action: `${key}.read`,
              mode: 'read' as const,
              side_effect: 'read' as const,
              risk_level: 'low' as const,
              input_schema: {
                type: 'object',
                required: ['item_id'],
                properties: { item_id: { type: 'string' } },
                additionalProperties: true,
              },
              timeout_ms: 10000,
              adapter: { kind: 'sql' as const, sql: readSql },
            },
          ]
        : []),
    ],
    audit_events: [...AUDIT_EVENTS, { category: 'compensated', action: 'scenario.compensated' }],
    tables: [tables.items],
  } as ScenarioManifest;
}

function eventManifest(params: Record<string, unknown>, key: string, version: string): ScenarioManifest {
  const tables = tableNames(key);
  const sink = str(params, 'sink', 'sql') as string;
  if (sink !== 'sql' && sink !== 'http') {
    throw new KernelError('TEMPLATE_PARAM_INVALID', 'sink 只能是 sql 或 http');
  }
  const httpUrl = str(params, 'http_url');
  if (sink === 'http' && !httpUrl) {
    throw new KernelError('TEMPLATE_PARAM_INVALID', 'sink=http 时必须填写 http_url');
  }
  const method = (str(params, 'http_method', 'POST') as string).toUpperCase();
  if (!['POST', 'PUT', 'PATCH'].includes(method)) {
    throw new KernelError('TEMPLATE_PARAM_INVALID', 'http_method 只能是 POST / PUT / PATCH');
  }
  const allowPrivate = bool(params, 'allow_private_host');
  const policyKey = `${key}.gate`;
  const adapter: ToolAdapterSpec =
    sink === 'http'
      ? {
          kind: 'http',
          method: method as 'POST' | 'PUT' | 'PATCH',
          url: httpUrl as string,
          allow_private_host: allowPrivate,
          body: { payload: ':payload' },
        }
      : {
          kind: 'sql',
          sql: `INSERT INTO ${tables.events} (tenant_id, instance_id, payload)
                VALUES (:tenant_id, :instance_id, :payload::jsonb)`,
        };

  return {
    ...commonManifest(key, version),
    primary_shape: 'D',
    gate: { policy: `${key}.gate`, version: 1, on_reject: 'failed' },
    entry: 'declarative.entry',
    capabilities: ['instances', 'identity', 'authz', 'audit', 'jobs', 'trace', 'tools'],
    policies: policyOf(key),
    states: ['receiving', 'processed', 'failed'],
    initial_state: 'receiving',
    terminal_states: ['processed', 'failed'],
    transitions: [
      { from: 'receiving', event: 'flow_completed', to: 'processed' },
      { from: 'receiving', event: 'safe_revert', to: 'failed' },
      { from: 'receiving', event: 'gate_reject', to: 'failed' },
    ],
    shapes: [
      {
        id: 'ingest',
        type: 'D',
        handler: 'tool.ingest',
        on_success: 'processed',
        description: sink === 'http' ? '转发事件到 HTTP' : '把事件写入本场景表',
      },
    ],
    flows: [
      {
        key: 'default',
        default: true,
        steps: [{ step: 'ingest' }],
        finalize: 'declarative.event_finalize',
      },
    ],
    safe_revert: { handler: 'declarative.event_safe_revert', targets: ['failed'], on: ['failed', 'rejected'] },
    tools: [
      {
        name: 'ingest',
        version: '1.0.0',
        description: '事件落点',
        action: `${key}.write`,
        mode: 'write',
        side_effect: 'write',
        risk_level: 'low',
        policy: { key: policyKey, version: 1 },
        idempotency_key_field: 'event_id',
        input_schema: {
          type: 'object',
          required: ['payload', 'event_id'],
          properties: { payload: { type: ['object', 'string'] }, event_id: { type: 'string' } },
          additionalProperties: true,
        },
        timeout_ms: 10000,
        adapter,
      },
    ],
    tables: [tables.events],
  } as ScenarioManifest;
}

/**
 * 解析参数里的模型输出契约（可选）。
 * 支持对象或 JSON 字符串；结构合法性由准入（admitScenario）统一校验。
 */
function modelOutputOf(params: Record<string, unknown>): ScenarioOutputContract | undefined {
  const raw = params.model_output;
  if (raw === undefined || raw === null || raw === '') return undefined;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new KernelError('TEMPLATE_PARAM_INVALID', 'model_output 不是合法 JSON');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new KernelError('TEMPLATE_PARAM_INVALID', 'model_output 必须是 JSON 对象');
  }
  return value as ScenarioOutputContract;
}

/**
 * 从模板生成 manifest 与建表语句。只做生成，不做准入；
 * 调用方必须先跑 `admitScenario`，再登记草稿。
 */
export function buildScenarioFromTemplate(
  templateKey: string,
  params: Record<string, unknown>,
): GeneratedScenario {
  const template = getScenarioTemplate(templateKey);
  if (!template) {
    throw new KernelError('TEMPLATE_NOT_FOUND', `未知场景模板：${templateKey}`);
  }
  const key = str(params, 'key', '') as string;
  const version = str(params, 'version', '1.0.0') as string;
  if (!KEY_PATTERN.test(key)) {
    throw new KernelError('TEMPLATE_PARAM_INVALID', `场景 key 不合法：${key}（要求 domain.action 形式）`);
  }
  if (!SEMVER.test(version)) {
    throw new KernelError('TEMPLATE_PARAM_INVALID', `版本必须是语义化版本：${version}`);
  }
  const modelOutput = modelOutputOf(params);
  const withContract = (manifest: ScenarioManifest): ScenarioManifest =>
    modelOutput === undefined ? manifest : { ...manifest, model_output: modelOutput };
  const tables = tableNames(key);
  if (template.key === 'approval') {
    return {
      template: template.key,
      manifest: withContract(approvalManifest(params, key, version)),
      tablesDdl: itemsDdl(tables.items, 'awaiting_approval'),
    };
  }
  if (template.key === 'long_transaction') {
    return {
      template: template.key,
      manifest: withContract(longTransactionManifest(params, key, version)),
      tablesDdl: itemsDdl(tables.items, 'running'),
    };
  }
  return {
    template: template.key,
    manifest: withContract(eventManifest(params, key, version)),
    tablesDdl: eventsDdl(tables.events),
  };
}

/** 供调用方在写表前复核：只接受模板生成的安全标识符。 */
export function assertSafeDdl(statements: string[]): void {
  for (const statement of statements) {
    const normalized = statement.trim();
    if (!/^CREATE (TABLE|INDEX) IF NOT EXISTS [a-z0-9_]+/i.test(normalized)) {
      throw new KernelError('TEMPLATE_PARAM_INVALID', '模板建表语句必须是以 CREATE TABLE/INDEX IF NOT EXISTS 开头的安全语句');
    }
    if (normalized.includes(';')) {
      throw new KernelError('TEMPLATE_PARAM_INVALID', '模板建表语句不允许包含分号');
    }
  }
}

export function capabilitiesOf(manifest: ScenarioManifest): CapabilityName[] {
  return manifest.capabilities;
}
