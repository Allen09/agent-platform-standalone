import { queryDb } from '@/lib/db';
import type { KernelActor, ToolAdapterSpec } from '../contracts';
import { KernelError } from '../errors';
import { sha256, stableStringify } from '../util';
import { executeExternalOperation } from './external/registry';
import type { ExternalRequestPayload } from './external/contract';

/**
 * 通用工具适配器（HTTP / SQL）。
 *
 * 只做「把 manifest 的声明翻译成一次外部调用」，不做任何治理动作；
 * 治理动作（鉴权、schema、策略闸门、预演、幂等、限幅、限速、重试、熔断、回读、截断、审计）
 * 全部在统一工具出口 `kernel/tools` 完成，适配器无法绕过。
 *
 * 安全边界（适配器自己的职责）：
 *   - HTTP 默认拒绝私网/回环地址，避免 SSRF；确需访问内网时 manifest 显式声明并走审批；
 *   - SQL 只允许单条参数化语句，只允许访问本场景 `scn_<key>_*` 表，且语句必须包含
 *     `tenant_id`，由适配器从上下文注入，避免漏掉租户条件造成跨租户读写。
 */

export type AdapterIssue = { code: 'MANIFEST_INVALID' | 'SCOPE_VIOLATION'; message: string };

const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const MAX_TIMEOUT_MS = 60_000;

function tablePrefix(scenarioKey: string): string {
  return `scn_${scenarioKey.replace(/\./g, '_')}_`;
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  if (host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return true;
  if (host === '0.0.0.0') return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  return false;
}

function extractTables(sql: string): string[] {
  const tables: string[] = [];
  const pattern = /(?:from|join|update|into)\s+([a-zA-Z0-9_."]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql))) {
    const raw = match[1].replace(/"/g, '');
    const name = raw.includes('.') ? raw.slice(raw.lastIndexOf('.') + 1) : raw;
    tables.push(name);
  }
  return tables;
}

function validateExternalRequest(
  toolName: string,
  spec: ToolAdapterSpec['request'] | undefined,
  label: string,
): AdapterIssue | null {
  if (spec === undefined) return null;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的外部 ${label} 必须是对象` };
  }
  if (spec.method !== undefined && typeof spec.method !== 'string') {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的外部 ${label}.method 必须是字符串` };
  }
  if (spec.path !== undefined && typeof spec.path !== 'string') {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的外部 ${label}.path 必须是字符串` };
  }
  if (spec.query !== undefined) {
    if (!spec.query || typeof spec.query !== 'object' || Array.isArray(spec.query)) {
      return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的外部 ${label}.query 必须是对象` };
    }
    for (const [name, value] of Object.entries(spec.query)) {
      if (!name.trim() || typeof value !== 'string') {
        return {
          code: 'MANIFEST_INVALID',
          message: `工具 ${toolName} 的外部 ${label}.query 项必须是非空名 + 字符串值：${name}`,
        };
      }
    }
  }
  if (spec.function !== undefined && ![3, 6, 16].includes(Number(spec.function))) {
    return {
      code: 'MANIFEST_INVALID',
      message: `工具 ${toolName} 的外部 ${label}.function 仅支持 3（读）/6（单写）/16（多写）`,
    };
  }
  if (spec.address !== undefined) {
    const n = Number(spec.address);
    if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
      return {
        code: 'MANIFEST_INVALID',
        message: `工具 ${toolName} 的外部 ${label}.address 必须是 0..65535 的整数`,
      };
    }
  }
  if (spec.count !== undefined) {
    const n = Number(spec.count);
    if (!Number.isInteger(n) || n < 1 || n > 125) {
      return {
        code: 'MANIFEST_INVALID',
        message: `工具 ${toolName} 的外部 ${label}.count 必须是 1..125 的整数`,
      };
    }
  }
  if (spec.values !== undefined && !Array.isArray(spec.values)) {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的外部 ${label}.values 必须是数组` };
  }
  if (spec.match !== undefined) {
    if (!spec.match || typeof spec.match !== 'object' || Array.isArray(spec.match)) {
      return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的外部 ${label}.match 必须是对象` };
    }
    for (const [path, argName] of Object.entries(spec.match)) {
      if (!path.trim() || typeof argName !== 'string' || !argName.trim()) {
        return {
          code: 'MANIFEST_INVALID',
          message: `工具 ${toolName} 的外部 ${label}.match 必须是非空字段路径 + 非空入参名`,
        };
      }
    }
  }
  if (spec.expect) {
    const status = spec.expect.status;
    if (status !== undefined && (!Array.isArray(status) || status.some((s) => !Number.isInteger(Number(s))))) {
      return {
        code: 'MANIFEST_INVALID',
        message: `工具 ${toolName} 的外部 ${label}.expect.status 必须是整数数组`,
      };
    }
    const fields = spec.expect.fields;
    if (fields !== undefined) {
      const allowed = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];
      for (const [path, type] of Object.entries(fields)) {
        if (!path.trim() || !allowed.includes(type)) {
          return {
            code: 'MANIFEST_INVALID',
            message: `工具 ${toolName} 的外部 ${label}.expect.fields 不合法：${path}`,
          };
        }
      }
    }
  }
  return null;
}

/**
 * 准入期校验：非法声明在准入就失败，并给出可读原因；不留「运行到一半才炸」的配置。
 */
export function validateToolAdapter(
  scenarioKey: string,
  toolName: string,
  adapter: ToolAdapterSpec | undefined,
): AdapterIssue | null {
  if (!adapter) return null;
  if (!['http', 'sql', 'script', 'message', 'external'].includes(adapter.kind)) {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的适配器类型非法：${String(adapter.kind)}` };
  }
  if (adapter.kind === 'script') {
    return {
      code: 'MANIFEST_INVALID',
      message: `工具 ${toolName} 声明了 script 适配器：脚本沙箱当前只开放契约，尚未启用执行；请改用 http 或 sql`,
    };
  }
  if (adapter.kind === 'message') {
    return {
      code: 'MANIFEST_INVALID',
      message: `工具 ${toolName} 声明了 message 适配器：消息类当前只开放契约，尚未启用执行；请改用 http 或 sql`,
    };
  }
  if (adapter.timeout_ms !== undefined) {
    if (!Number.isInteger(adapter.timeout_ms) || adapter.timeout_ms <= 0 || adapter.timeout_ms > MAX_TIMEOUT_MS) {
      return {
        code: 'MANIFEST_INVALID',
        message: `工具 ${toolName} 的适配器超时必须为 1-${MAX_TIMEOUT_MS} 的整数毫秒`,
      };
    }
  }

  if (adapter.kind === 'external') {
    const ref = adapter.connection_ref;
    if (!ref || typeof ref !== 'string' || !/^[a-z][a-z0-9_.-]{1,63}$/.test(ref)) {
      return {
        code: 'MANIFEST_INVALID',
        message: `工具 ${toolName} 的外部适配器必须声明 connection_ref（小写字母开头，仅字母数字 ._- ，2-64 位）`,
      };
    }
    const operation = adapter.operation;
    if (!operation || !['read', 'write', 'health'].includes(operation)) {
      return {
        code: 'MANIFEST_INVALID',
        message: `工具 ${toolName} 的外部适配器 operation 必须是 read/write/health`,
      };
    }
    if (operation !== 'health' && !adapter.request) {
      return {
        code: 'MANIFEST_INVALID',
        message: `工具 ${toolName} 的外部适配器缺少 request 声明`,
      };
    }
    const issue = validateExternalRequest(toolName, adapter.request, 'request')
      ?? validateExternalRequest(toolName, adapter.readback_request, 'readback_request');
    if (issue) return issue;
    if (operation === 'write' && !adapter.readback_request) {
      return {
        code: 'MANIFEST_INVALID',
        message: `工具 ${toolName} 的外部写操作必须声明 readback_request，否则无法确认写入结果`,
      };
    }
    return null;
  }

  if (adapter.kind === 'http') {
    if (!adapter.url || typeof adapter.url !== 'string') {
      return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 HTTP 适配器缺少 url` };
    }
    let parsed: URL;
    try {
      parsed = new URL(adapter.url);
    } catch {
      return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 HTTP url 不是合法 URL：${adapter.url}` };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 HTTP url 只支持 http/https` };
    }
    if (parsed.username || parsed.password) {
      return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 HTTP url 不允许内嵌账号密码，请用 headers 的 env: 引用` };
    }
    const method = (adapter.method ?? 'POST').toUpperCase();
    if (!ALLOWED_METHODS.includes(method as (typeof ALLOWED_METHODS)[number])) {
      return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 HTTP method 非法：${method}` };
    }
    for (const [name, value] of Object.entries(adapter.headers ?? {})) {
      if (!/^[A-Za-z0-9-]+$/.test(name)) {
        return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 HTTP 头名非法：${name}` };
      }
      if (typeof value !== 'string' || /[\r\n]/.test(value)) {
        return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 HTTP 头 ${name} 含非法字符` };
      }
    }
    if (adapter.output_map) {
      for (const [field, path] of Object.entries(adapter.output_map)) {
        if (!field.trim() || typeof path !== 'string' || !path.trim()) {
          return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的出参映射不合法：${field}` };
        }
      }
    }
    return null;
  }

  // SQL
  if (!adapter.sql || typeof adapter.sql !== 'string' || !adapter.sql.trim()) {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 SQL 适配器缺少 sql` };
  }
  const sql = adapter.sql.trim();
  if (sql.replace(/;\s*$/, '').includes(';')) {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 SQL 只允许单条语句，不能包含分号分隔的多条语句` };
  }
  if (/--|\/\*/.test(sql)) {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 SQL 不允许注释，避免隐藏语句` };
  }
  if (/^\s*(alter|drop|truncate|grant|revoke|create|copy|vacuum|set|reset|do|call)\b/i.test(sql)) {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 SQL 只允许 select / insert / update / delete` };
  }
  const prefix = tablePrefix(scenarioKey);
  const tables = extractTables(sql);
  if (tables.length === 0) {
    return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的 SQL 无法识别目标表，必须显式引用本场景 scn_<key>_* 表` };
  }
  for (const table of tables) {
    if (!table.startsWith(prefix)) {
      return {
        code: 'SCOPE_VIOLATION',
        message: `工具 ${toolName} 的 SQL 只能访问 ${prefix}* 表，但引用了 ${table}`,
      };
    }
  }
  if (!/\btenant_id\b/i.test(sql)) {
    return {
      code: 'SCOPE_VIOLATION',
      message: `工具 ${toolName} 的 SQL 必须包含 tenant_id 条件（适配器会注入当前租户）`,
    };
  }
  for (const key of Object.keys(adapter.output_map ?? {})) {
    if (!key.trim()) {
      return { code: 'MANIFEST_INVALID', message: `工具 ${toolName} 的出参映射包含空字段名` };
    }
  }
  return null;
}

// ========== 运行期执行 ==========

function pathGet(source: unknown, path: string): unknown {
  if (!path) return source;
  let current: unknown = source;
  for (const part of path.split('.')) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(part);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function pathLookup(args: Record<string, unknown>, name: string): unknown {
  const value = pathGet(args, name);
  if (value !== undefined) return value;
  throw new KernelError('ADAPTER_INPUT_INVALID', `适配器参数缺失：${name}`, {
    details: { parameter: name, provided: Object.keys(args) },
  });
}

function resolveTemplate(value: unknown, args: Record<string, unknown>): unknown {
  if (typeof value === 'string' && value.startsWith(':') && value.length > 1) {
    return pathLookup(args, value.slice(1));
  }
  if (Array.isArray(value)) return value.map((item) => resolveTemplate(item, args));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        resolveTemplate(item, args),
      ]),
    );
  }
  return value;
}

function resolveHeader(value: string): string {
  if (value.startsWith('env:')) {
    const name = value.slice(4);
    const resolved = process.env[name];
    if (!resolved) {
      throw new KernelError('ADAPTER_CONFIG_INVALID', `适配器引用的环境变量未设置：${name}`);
    }
    return resolved;
  }
  return value;
}

function mapOutput(
  adapter: ToolAdapterSpec,
  source: Record<string, unknown>,
): unknown {
  if (!adapter.output_map) return source.body;
  const mapped: Record<string, unknown> = {};
  for (const [field, path] of Object.entries(adapter.output_map)) {
    mapped[field] = pathGet(source, path);
  }
  return mapped;
}

async function executeHttp(
  scenarioKey: string,
  toolName: string,
  adapter: ToolAdapterSpec,
  args: Record<string, unknown>,
): Promise<unknown> {
  const rawUrl = adapter.url as string;
  const parsed = new URL(rawUrl);
  if (isPrivateHost(parsed.hostname) && !adapter.allow_private_host) {
    throw new KernelError(
      'ADAPTER_HTTP_BLOCKED',
      `适配器拒绝访问私网/回环地址：${parsed.hostname}（如确需访问请在 manifest 声明 allow_private_host 并走审批）`,
    );
  }
  const method = (adapter.method ?? 'POST').toUpperCase();
  for (const [name, template] of Object.entries(adapter.query ?? {})) {
    parsed.searchParams.set(name, String(resolveTemplate(template, args)));
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(adapter.headers ?? {})) {
    headers[name] = resolveHeader(value);
  }
  let body: string | undefined;
  if (adapter.body !== undefined && method !== 'GET') {
    const resolved = resolveTemplate(adapter.body, args);
    body = typeof resolved === 'string' ? resolved : JSON.stringify(resolved);
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json';
    }
  }

  const controller = new AbortController();
  const timeout = Math.min(adapter.timeout_ms ?? 10_000, MAX_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeout);
  let response: Response;
  try {
    response = await fetch(parsed.toString(), {
      method,
      headers,
      body,
      signal: controller.signal,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new KernelError('ADAPTER_HTTP_ERROR', `HTTP 适配器调用失败（${scenarioKey}/${toolName}）：${message}`);
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let parsedBody: unknown = text;
  if (contentType.includes('application/json') && text) {
    try {
      parsedBody = JSON.parse(text);
    } catch {
      parsedBody = text;
    }
  }
  if (!response.ok) {
    throw new KernelError(
      'ADAPTER_HTTP_ERROR',
      `HTTP 适配器返回 ${response.status}（${scenarioKey}/${toolName}）：${text.slice(0, 300)}`,
      { details: { status: response.status, body: text.slice(0, 1000) } },
    );
  }
  return mapOutput(adapter, {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: parsedBody,
  });
}

function bindSql(
  sql: string,
  args: Record<string, unknown>,
): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const indexes = new Map<string, number>();
  const text = sql.replace(/(?<!:):([a-zA-Z_][a-zA-Z0-9_]*)/g, (_match, name: string) => {
    let index = indexes.get(name);
    if (index === undefined) {
      index = values.length + 1;
      indexes.set(name, index);
      values.push(pathLookup(args, name));
    }
    return `$${index}`;
  });
  return { text, values };
}

async function executeSql(
  scenarioKey: string,
  toolName: string,
  adapter: ToolAdapterSpec,
  args: Record<string, unknown>,
  ctx: { tenantId: string; instanceId?: string | null; actor: KernelActor },
): Promise<unknown> {
  const sql = (adapter.sql as string).replace(/;\s*$/, '');
  const bound = bindSql(sql, args);
  // 租户与实例由内核上下文注入，工具入参不能覆盖（防止调用方伪造 tenant_id）
  const values = bound.values;
  const text = bound.text;
  try {
    const result = await queryDb(text, values);
    return mapOutput(adapter, {
      row_count: result.rowCount ?? 0,
      rows: result.rows,
      body: { row_count: result.rowCount ?? 0, rows: result.rows },
    });
  } catch (err) {
    if (err instanceof KernelError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new KernelError('ADAPTER_SQL_ERROR', `SQL 适配器执行失败（${scenarioKey}/${toolName}）：${message}`);
  }
}

/** 路径中的 `{arg}` 占位符（用于 `/items/{id}` 这类 REST 路径），未提供的占位符保持原样 */
function interpolatePath(value: string, args: Record<string, unknown>): string {
  return value.replace(/\{([a-zA-Z_][a-zA-Z0-9_.]*)\}/g, (raw, name: string) => {
    const resolved = pathGet(args, name);
    return resolved === undefined ? raw : String(resolved);
  });
}

function prepareExternalPayload(
  spec: ToolAdapterSpec['request'],
  args: Record<string, unknown>,
): ExternalRequestPayload {
  const payload = resolveTemplate(spec ?? {}, args) as ExternalRequestPayload;
  if (typeof payload.path === 'string') payload.path = interpolatePath(payload.path, args);
  return payload;
}

/**
 * 执行外部适配器：连接登记按租户解析，凭据在注册表内从 env: 引用读取；
 * 具体协议由连接登记的 protocol 决定，manifest 只声明请求。
 */
async function executeExternal(
  scenarioKey: string,
  toolName: string,
  adapter: ToolAdapterSpec,
  args: Record<string, unknown>,
  ctx: AdapterExecutionContext,
): Promise<unknown> {
  const connectionRef = adapter.connection_ref as string;
  const operation = adapter.operation ?? 'read';
  const payload = prepareExternalPayload(adapter.request, args);
  const timeoutMs = Math.min(adapter.timeout_ms ?? 10_000, MAX_TIMEOUT_MS);
  const data = await executeExternalOperation({
    tenantId: ctx.tenantId,
    connectionRef,
    operation,
    payload,
    timeoutMs,
  });
  return mapOutput(adapter, { ...data, body: data.body ?? data });
}

/**
 * 外部写操作的回读：用 readback_request 再读一次，返回可比较的指纹。
 * 回读也走统一工具出口（`ctx.tools.call` → 本函数），不绕过任何护栏。
 */
export async function executeExternalReadback(
  toolName: string,
  adapter: ToolAdapterSpec,
  args: Record<string, unknown>,
  ctx: AdapterExecutionContext,
): Promise<{ ok: boolean; observed?: unknown; detail?: string }> {
  const spec = adapter.readback_request ?? adapter.request;
  if (!adapter.connection_ref || !spec) {
    return { ok: false, detail: `工具 ${toolName} 缺少回读声明` };
  }
  try {
    const payload = prepareExternalPayload(spec, args);
    const data = await executeExternalOperation({
      tenantId: ctx.tenantId,
      connectionRef: adapter.connection_ref,
      operation: 'read',
      payload,
      timeoutMs: Math.min(adapter.timeout_ms ?? 10_000, MAX_TIMEOUT_MS),
    });
    // 回读比对：声明了 match 时必须与写入入参一致，否则视为回读失败（不假装成功）
    for (const [path, argName] of Object.entries(spec.match ?? {})) {
      const observed = pathGet(data, path);
      const expected = pathGet(args, argName);
      if (observed === undefined || String(observed) !== String(expected)) {
        return {
          ok: false,
          observed: { fingerprint: sha256(stableStringify(data)), data },
          detail: `回读不一致：${path}=${observed === undefined ? '(缺失)' : String(observed)}，入参 ${argName}=${String(expected)}`,
        };
      }
    }
    return { ok: true, observed: { fingerprint: sha256(stableStringify(data)), data } };
  } catch (err) {
    return {
      ok: false,
      detail: `回读失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface AdapterExecutionContext {
  scenarioKey: string;
  tenantId: string;
  instanceId?: string | null;
  actor: KernelActor;
}

/**
 * 执行适配器。由声明式场景包生成的工具处理器调用，最终仍回到 `ctx.tools.call` 出口。
 */
export async function executeToolAdapter(
  toolName: string,
  adapter: ToolAdapterSpec,
  args: Record<string, unknown>,
  ctx: AdapterExecutionContext,
): Promise<unknown> {
  const reserved: Record<string, unknown> = {
    tenant_id: ctx.tenantId,
    instance_id: ctx.instanceId ?? null,
    actor_id: ctx.actor.id,
    actor_role: ctx.actor.role,
  };
  const merged = { ...args, ...reserved };
  switch (adapter.kind) {
    case 'http':
      return executeHttp(ctx.scenarioKey, toolName, adapter, merged);
    case 'sql':
      return executeSql(ctx.scenarioKey, toolName, adapter, merged, ctx);
    case 'external':
      return executeExternal(ctx.scenarioKey, toolName, adapter, merged, ctx);
    case 'script':
    case 'message':
      throw new KernelError(
        'ADAPTER_NOT_AVAILABLE',
        `适配器类型 ${adapter.kind} 仅声明契约，当前未启用执行`,
      );
    default:
      throw new KernelError('ADAPTER_CONFIG_INVALID', `未知适配器类型：${String(adapter.kind)}`);
  }
}
