/**
 * 数据源适配层（可插拔 provider）。
 *
 * 已实现：manual（手工）/ workflow（工作流变量）/ http（可配置 REST 数据源，含字段映射与超时）。
 * 仅保留注册位：mes_l1 / realtime_db（调用时立即返回 NOT_IMPLEMENTED，不挂起、不等待超时）。
 * 数据库不可达/超时一律转成明确错误码，不会无限等待。
 */
import { randomBytes } from 'crypto';
import { assertTablesExist, queryDb, toNumber } from '@/lib/db';
import { MechanismError } from '@/lib/mechanism-errors';
import { resolveAuthHeaders, sanitizeRawResponse } from '@/lib/runtime/auth';

export type DataSourceProvider = 'manual' | 'workflow' | 'http' | 'mes_l1' | 'realtime_db';

export const DATA_SOURCE_PROVIDERS: Record<
  DataSourceProvider,
  { implemented: boolean; description: string }
> = {
  manual: { implemented: true, description: '手工录入，调用方直接传入变量值' },
  workflow: { implemented: true, description: '工作流变量，由节点上下文的映射提供' },
  http: { implemented: true, description: 'REST 数据源，支持字段映射、超时与 auth_ref' },
  mes_l1: { implemented: false, description: 'MES/L1 协议接入（仅注册位，本期不实现）' },
  realtime_db: { implemented: false, description: '实时库接入（仅注册位，本期不实现）' },
};

/**
 * 不发起网络请求的 provider（manual / workflow）。
 * 网络类配置（base_url / method / path_template / timeout_ms / max_retries / auth_type / auth_ref）
 * 对其无意义：保存时归一为默认值，校验时跳过，/test 直接返回 NO_NETWORK_PROVIDER。
 */
const NON_NETWORK_PROVIDERS = new Set(['manual', 'workflow']);

export function isNonNetworkProvider(provider: string | null | undefined): boolean {
  return NON_NETWORK_PROVIDERS.has(String(provider ?? 'manual'));
}

/** 非网络类 provider 的网络类字段默认值（写入库，避免“填了却不生效”的残留配置） */
const NON_NETWORK_FIELD_DEFAULTS = {
  base_url: null,
  method: 'GET',
  path_template: null,
  auth_type: 'none',
  auth_ref: null,
  timeout_ms: 5000,
  max_retries: 0,
} as const;

/** 按 provider 归一网络类字段：manual / workflow 一律落默认值，http 等保持原样 */
export function normalizeDataSourceNetworkFields<T extends DataSourceInput>(input: T): T {
  if (!isNonNetworkProvider(input.provider)) return input;
  return { ...input, ...NON_NETWORK_FIELD_DEFAULTS };
}

export class DataSourceError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'DataSourceError';
    this.code = code;
    this.status = status;
  }
}

export interface DataSourceInput {
  name?: string;
  provider?: string;
  description?: string | null;
  base_url?: string | null;
  method?: string;
  path_template?: string | null;
  auth_type?: string;
  auth_ref?: string | null;
  timeout_ms?: number;
  max_retries?: number;
  field_mapping?: Record<string, string>;
  config?: Record<string, unknown>;
  enabled?: boolean;
}

function genId(): string {
  return `mmds_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

let schemaReady: Promise<void> | null = null;
function ensureDataSourceSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = assertTablesExist(['mechanism_data_sources']).catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 校验 field_mapping 形状：必须是「非空字符串 → 非空字符串」的对象 */
function validateFieldMapping(mapping: unknown, pathLabel: string): string[] {
  const errors: string[] = [];
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    errors.push(`field_mapping 必须是变量编码到${pathLabel}的对象`);
    return errors;
  }
  for (const [key, value] of Object.entries(mapping as Record<string, unknown>)) {
    if (!key.trim() || typeof value !== 'string' || !value.trim()) {
      errors.push(`field_mapping 条目非法：${key}`);
    }
  }
  return errors;
}

export function validateDataSourceConfig(input: DataSourceInput): string[] {
  const errors: string[] = [];
  const provider = String(input.provider || 'manual') as DataSourceProvider;
  const meta = DATA_SOURCE_PROVIDERS[provider];
  if (!meta) errors.push(`未注册的数据源 provider：${provider}`);
  if (!String(input.name || '').trim()) errors.push('数据源名称不能为空');

  // manual / workflow 不发起网络请求，网络类字段（含 auth_ref）整体跳过校验
  if (!isNonNetworkProvider(provider)) {
    const authRef = input.auth_ref ? String(input.auth_ref) : '';
    if (authRef && !/^(env|secret|envvar):(?:[\\/]{0,2})?[A-Za-z_][A-Za-z0-9_]*$/i.test(authRef)) {
      errors.push('auth_ref 必须使用 env:NAME / secret:NAME 引用，禁止写入明文密钥');
    }
  }

  if (provider === 'http') {
    const baseUrl = String(input.base_url || '').trim();
    if (!baseUrl) {
      errors.push('http provider 必须配置 base_url');
    } else {
      try {
        const parsed = new URL(baseUrl);
        if (!/^https?:$/.test(parsed.protocol)) errors.push('base_url 必须是 http/https 地址');
      } catch {
        errors.push('base_url 不是合法 URL');
      }
    }
    const method = String(input.method || 'GET').toUpperCase();
    if (!['GET', 'POST'].includes(method)) errors.push('http provider 仅支持 GET/POST');
    const mapping = input.field_mapping;
    if (mapping !== undefined) {
      errors.push(...validateFieldMapping(mapping, '响应点路径'));
    }
    const timeout = Number(input.timeout_ms ?? 5000);
    if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 120000) {
      errors.push('timeout_ms 必须在 1~120000 之间');
    }
  }
  if (provider === 'workflow' && input.field_mapping !== undefined) {
    errors.push(...validateFieldMapping(input.field_mapping, '节点上下文路径'));
  }
  return errors;
}

export async function listDataSources(): Promise<Array<Record<string, unknown>>> {
  await ensureDataSourceSchema();
  const { rows } = await queryDb('SELECT * FROM mechanism_data_sources ORDER BY created_at DESC');
  return rows as Array<Record<string, unknown>>;
}

export async function getDataSource(id: string): Promise<Record<string, unknown>> {
  await ensureDataSourceSchema();
  const { rows } = await queryDb('SELECT * FROM mechanism_data_sources WHERE id = $1', [id]);
  if (!rows[0]) throw new MechanismError('数据源不存在', 404);
  return rows[0] as Record<string, unknown>;
}

export async function createDataSource(
  input: DataSourceInput,
  actor?: { id: string } | null,
): Promise<Record<string, unknown>> {
  await ensureDataSourceSchema();
  // manual / workflow 不发起网络请求：网络类字段一律落默认值后再校验与入库
  const effective = normalizeDataSourceNetworkFields(input);
  const errors = validateDataSourceConfig(effective);
  if (errors.length > 0) throw new MechanismError(errors.join('；'), 400);
  const id = genId();
  const provider = String(effective.provider || 'manual');
  const { rows } = await queryDb(
    `INSERT INTO mechanism_data_sources
       (id, name, provider, description, base_url, method, path_template, auth_type, auth_ref,
        timeout_ms, max_retries, field_mapping, config, enabled, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15)
     RETURNING *`,
    [
      id,
      String(effective.name).trim(),
      provider,
      effective.description ?? null,
      effective.base_url ?? null,
      String(effective.method || 'GET').toUpperCase(),
      effective.path_template ?? null,
      String(effective.auth_type || 'none'),
      effective.auth_ref ?? null,
      Number(effective.timeout_ms ?? 5000),
      Number(effective.max_retries ?? 0),
      JSON.stringify(effective.field_mapping ?? {}),
      JSON.stringify(effective.config ?? {}),
      effective.enabled ?? true,
      actor?.id ?? null,
    ],
  );
  return rows[0] as Record<string, unknown>;
}

export async function updateDataSource(
  id: string,
  input: DataSourceInput,
): Promise<Record<string, unknown>> {
  await ensureDataSourceSchema();
  const existing = await getDataSource(id);
  const merged: DataSourceInput = {
    name: input.name ?? String(existing.name ?? ''),
    provider: input.provider ?? String(existing.provider ?? 'manual'),
    description: input.description ?? (existing.description as string | null),
    base_url: input.base_url ?? (existing.base_url as string | null),
    method: input.method ?? String(existing.method ?? 'GET'),
    path_template: input.path_template ?? (existing.path_template as string | null),
    auth_type: input.auth_type ?? String(existing.auth_type ?? 'none'),
    auth_ref: input.auth_ref ?? (existing.auth_ref as string | null),
    timeout_ms: input.timeout_ms ?? toNumber(existing.timeout_ms) ?? 5000,
    max_retries: input.max_retries ?? toNumber(existing.max_retries) ?? 0,
    field_mapping:
      input.field_mapping ?? (asObject(existing.field_mapping) as Record<string, string>),
    config: input.config ?? asObject(existing.config),
    enabled: input.enabled ?? Boolean(existing.enabled),
  };
  const effective = normalizeDataSourceNetworkFields(merged);
  const errors = validateDataSourceConfig(effective);
  if (errors.length > 0) throw new MechanismError(errors.join('；'), 400);
  const { rows } = await queryDb(
    `UPDATE mechanism_data_sources
       SET name=$1, provider=$2, description=$3, base_url=$4, method=$5, path_template=$6,
           auth_type=$7, auth_ref=$8, timeout_ms=$9, max_retries=$10,
           field_mapping=$11::jsonb, config=$12::jsonb, enabled=$13, updated_at=now()
     WHERE id=$14
     RETURNING *`,
    [
      String(effective.name).trim(),
      effective.provider,
      effective.description ?? null,
      effective.base_url ?? null,
      String(effective.method || 'GET').toUpperCase(),
      effective.path_template ?? null,
      String(effective.auth_type || 'none'),
      effective.auth_ref ?? null,
      Number(effective.timeout_ms ?? 5000),
      Number(effective.max_retries ?? 0),
      JSON.stringify(effective.field_mapping ?? {}),
      JSON.stringify(effective.config ?? {}),
      effective.enabled ?? true,
      id,
    ],
  );
  return rows[0] as Record<string, unknown>;
}

export async function deleteDataSource(id: string): Promise<void> {
  await ensureDataSourceSchema();
  const { rowCount } = await queryDb('DELETE FROM mechanism_data_sources WHERE id = $1', [id]);
  if (rowCount === 0) throw new MechanismError('数据源不存在', 404);
}

function getPath(source: unknown, path: string): unknown {
  if (!path) return source;
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object' && key in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, source);
}

function coerceScalar(value: unknown): unknown {
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return value;
}

/**
 * source_values（数据源自带值）必须是普通 JSON 对象（变量编码 → 值）。
 * 合法（含未传）返回 null，非法返回错误原因（由调用方拼接字段名与节点前缀）。
 */
export function validateSourceValues(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    return '必须是 JSON 对象（变量编码 → 值）';
  }
  return null;
}

/** 拉取数据源值（字段映射后按变量编码返回） */
export async function fetchDataSourceValues(
  source: Record<string, unknown>,
  opts: {
    values?: Record<string, unknown>;
    query?: Record<string, unknown>;
    fetchImpl?: typeof fetch;
    /**
     * 工作流节点执行上下文快照（仅工作流节点场景传入；HTTP invoke / 试算不传）。
     * 传入时 workflow provider 会按 field_mapping 从上下文取路径；
     * 未配置 field_mapping 时按变量编码同名取值。
     */
    context?: Record<string, unknown>;
    /** 未配置 field_mapping 时用于同名取值的变量编码列表（可选） */
    codes?: string[];
  } = {},
): Promise<{ values: Record<string, unknown>; raw_response: string | null; provider: string }> {
  const provider = String(source.provider || 'manual');
  if (provider === 'manual') {
    // manual 在所有场景都只认调用方自带值，不读节点上下文
    return { values: opts.values ?? {}, raw_response: null, provider };
  }
  if (provider === 'workflow') {
    // workflow：有节点上下文时按 field_mapping（变量编码 → 上下文路径）取值；
    // 无上下文（HTTP invoke / 试算）时退化为 manual，只认 values，避免破坏现有调用。
    if (!opts.context) {
      return { values: opts.values ?? {}, raw_response: null, provider };
    }
    const mapping = asObject(source.field_mapping) as Record<string, string>;
    const values: Record<string, unknown> = {};
    if (Object.keys(mapping).length > 0) {
      const missing: string[] = [];
      for (const [code, path] of Object.entries(mapping)) {
        const value = getPath(opts.context, String(path));
        if (value === undefined) missing.push(`${code}(${path})`);
        else values[code] = coerceScalar(value);
      }
      if (missing.length > 0) {
        throw new DataSourceError('MISSING_FIELD', `数据源上下文缺少映射字段：${missing.join('、')}`, 502);
      }
      return { values, raw_response: null, provider };
    }
    // 无 mapping：按变量编码同名取值；上下文取不到时用 source_values 兜底
    const codes = opts.codes && opts.codes.length > 0 ? opts.codes : Object.keys(opts.values ?? {});
    for (const code of codes) {
      const value = getPath(opts.context, code);
      if (value !== undefined) values[code] = coerceScalar(value);
      else if (opts.values && opts.values[code] !== undefined) values[code] = opts.values[code];
    }
    for (const [key, value] of Object.entries(opts.values ?? {})) {
      if (values[key] === undefined) values[key] = value;
    }
    return { values, raw_response: null, provider };
  }
  if (provider === 'mes_l1' || provider === 'realtime_db') {
    throw new DataSourceError(
      'NOT_IMPLEMENTED',
      `数据源 provider「${provider}」暂未实现（仅保留注册位），请改用手工/工作流/HTTP 数据源`,
      501,
    );
  }
  if (provider !== 'http') {
    throw new DataSourceError('UNKNOWN_PROVIDER', `未注册的数据源 provider：${provider}`, 400);
  }

  const baseUrl = String(source.base_url || '').trim();
  if (!baseUrl) throw new DataSourceError('INVALID_CONFIG', 'http 数据源缺少 base_url', 500);
  const method = String(source.method || 'GET').toUpperCase();
  const path = String(source.path_template || '');
  const timeoutMs = Math.max(1, toNumber(source.timeout_ms) ?? 5000);
  const retries = Math.max(0, toNumber(source.max_retries) ?? 0);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const auth = await resolveAuthHeaders(String(source.auth_type || 'none'), source.auth_ref as string | null);

  let url = `${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  const query = opts.query ?? {};
  if (method === 'GET' && Object.keys(query).length > 0) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) search.append(key, String(value));
    }
    url += `${url.includes('?') ? '&' : '?'}${search.toString()}`;
  }

  let lastError: DataSourceError | null = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers: { 'Content-Type': 'application/json', ...auth.headers },
        body: method === 'POST' ? JSON.stringify(query) : undefined,
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new DataSourceError(
          'HTTP_ERROR',
          `数据源请求失败：HTTP ${response.status} ${response.statusText || ''}`.trim() +
            (text ? `，响应片段：${sanitizeRawResponse(text, auth.secrets, 200)}` : ''),
          502,
        );
      }
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        throw new DataSourceError('INVALID_RESPONSE', '数据源响应不是合法 JSON', 502);
      }

      const mapping = asObject(source.field_mapping) as Record<string, string>;
      const values: Record<string, unknown> = {};
      if (Object.keys(mapping).length > 0) {
        const missing: string[] = [];
        for (const [code, pointPath] of Object.entries(mapping)) {
          const value = getPath(body, String(pointPath));
          if (value === undefined) missing.push(`${code}(${pointPath})`);
          else values[code] = coerceScalar(value);
        }
        if (missing.length > 0) {
          throw new DataSourceError('MISSING_FIELD', `数据源响应缺少映射字段：${missing.join('、')}`, 502);
        }
      } else {
        const candidate =
          body && typeof body === 'object' && !Array.isArray(body) && 'data' in (body as Record<string, unknown>)
            ? (body as Record<string, unknown>).data
            : body;
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
          throw new DataSourceError('INVALID_RESPONSE', '数据源响应不是字段对象，且未配置 field_mapping', 502);
        }
        for (const [key, value] of Object.entries(candidate as Record<string, unknown>)) {
          values[key] = coerceScalar(value);
        }
      }
      return {
        values,
        raw_response: sanitizeRawResponse(body, auth.secrets),
        provider,
      };
    } catch (e) {
      if (e instanceof DataSourceError) {
        if (e.code === 'HTTP_ERROR' && attempt <= retries) {
          lastError = e;
          continue;
        }
        throw e;
      }
      const isAbort = e instanceof Error && e.name === 'AbortError';
      const err = new DataSourceError(
        isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
        isAbort
          ? `数据源请求超时（${timeoutMs}ms）`
          : `数据源网络错误：${e instanceof Error ? e.message : String(e)}`,
        isAbort ? 504 : 502,
      );
      lastError = err;
      if (attempt <= retries) continue;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new DataSourceError('NETWORK_ERROR', '数据源请求失败', 502);
}

/** 合并优先级：手工/上游输入覆盖数据源值（纯函数，不修改入参） */
export function mergeSourceInputs(
  fetched: Record<string, unknown>,
  manual: Record<string, unknown>,
): Record<string, unknown> {
  return { ...fetched, ...manual };
}

/**
 * 统一入口：按 data_source_id 拉取数据源并合并输入。
 * invoke / 试算 / 工作流节点共用同一份拉取+合并逻辑，避免各处复制。
 * 未传 data_source_id 时原样返回手工输入（行为与不带数据源完全一致）。
 */
export async function resolveDataSourceInputs(
  dataSourceId: string | null | undefined,
  manualInputs: Record<string, unknown>,
  opts: {
    values?: Record<string, unknown>;
    query?: Record<string, unknown>;
    manualParams?: Record<string, unknown>;
    /** 工作流节点执行上下文快照（仅工作流节点场景传入） */
    context?: Record<string, unknown>;
    /** 未配置 field_mapping 时用于同名取值的变量编码列表 */
    codes?: string[];
  } = {},
): Promise<{
  inputs: Record<string, unknown>;
  params: Record<string, unknown>;
  data_source_id: string | null;
  data_source_name: string | null;
  fetched: Record<string, unknown>;
}> {
  const id = String(dataSourceId ?? '').trim();
  const manualParams = opts.manualParams ?? {};
  if (!id) {
    return {
      inputs: manualInputs,
      params: manualParams,
      data_source_id: null,
      data_source_name: null,
      fetched: {},
    };
  }
  const source = await getDataSource(id);
  if (!source.enabled) throw new MechanismError('数据源已停用', 409);
  const result = await fetchDataSourceValues(source, {
    values: opts.values,
    query: opts.query,
    context: opts.context,
    codes: opts.codes,
  });
  return {
    inputs: mergeSourceInputs(result.values, manualInputs),
    // 参数/常量同样可由数据源铺底；显式 params 覆盖数据源值
    params: mergeSourceInputs(result.values, manualParams),
    data_source_id: id,
    data_source_name: String(source.name ?? '') || null,
    fetched: result.values,
  };
}

/** 非网络类 provider 在管理页「测试」时的统一说明 */
export const NON_NETWORK_TEST_MESSAGE = '该类型不发起网络请求，请改在模型试算或工作流节点中验证';

/**
 * manual / workflow 的 /test 结果：不伪造「连接成功」，也不返回 4xx/5xx，
 * 前端按 error_code=NO_NETWORK_PROVIDER 与 status=not_applicable 给出明确说明。
 */
export function noNetworkProviderTestResult(provider: string): Record<string, unknown> {
  return {
    ok: false,
    provider,
    status: 'not_applicable',
    values: {},
    raw_response: null,
    latency_ms: 0,
    error_code: 'NO_NETWORK_PROVIDER',
    error: NON_NETWORK_TEST_MESSAGE,
  };
}

export async function testDataSource(
  id: string,
  opts: { values?: Record<string, unknown>; query?: Record<string, unknown> } = {},
): Promise<Record<string, unknown>> {
  const source = await getDataSource(id);
  const provider = String(source.provider || 'manual');
  const started = Date.now();
  if (isNonNetworkProvider(provider)) {
    const result = noNetworkProviderTestResult(provider);
    // 独立状态：不发起网络请求 ≠ 故障，避免被当作 unhealthy 统计/告警
    await queryDb(
      `UPDATE mechanism_data_sources SET status='not_applicable', last_checked_at=now(), last_error=$1, updated_at=now() WHERE id=$2`,
      [NON_NETWORK_TEST_MESSAGE, id],
    );
    return result;
  }
  try {
    const result = await fetchDataSourceValues(source, opts);
    await queryDb(
      `UPDATE mechanism_data_sources SET status='healthy', last_checked_at=now(), last_error=NULL, updated_at=now() WHERE id=$1`,
      [id],
    );
    return {
      ok: true,
      provider: result.provider,
      status: 'healthy',
      values: result.values,
      raw_response: result.raw_response,
      latency_ms: Date.now() - started,
      error_code: null,
      error: null,
    };
  } catch (e) {
    const err = e instanceof DataSourceError ? e : null;
    const message = e instanceof Error ? e.message : String(e);
    await queryDb(
      `UPDATE mechanism_data_sources SET status='unhealthy', last_checked_at=now(), last_error=$1, updated_at=now() WHERE id=$2`,
      [message.slice(0, 500), id],
    );
    return {
      ok: false,
      provider: String(source.provider || 'manual'),
      status: 'unhealthy',
      values: {},
      raw_response: null,
      latency_ms: Date.now() - started,
      error_code: err?.code ?? 'UNKNOWN',
      error: message,
    };
  }
}
