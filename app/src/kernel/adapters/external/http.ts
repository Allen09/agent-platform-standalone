import {
  ExternalAdapterError,
  type ExternalAdapter,
  type ExternalCallOptions,
  type ExternalCallResult,
  type ExternalConnectionRecord,
  type ExternalHealthResult,
  type ExternalRequestPayload,
} from './contract';

/**
 * 通用 HTTP 外部系统参考实现。
 *
 * 只覆盖「通用系统接口」的共性：
 *   - 鉴权用引用：`credential_ref=env:NAME` + config.auth 描述放哪个头、用什么方案；
 *   - 返回结构校验：状态码白名单、是否 JSON、关键字段路径与类型；
 *   - 失败五分类：连接不通 / 超时 / 协议错误 / 业务拒绝 / 结构不符。
 *
 * 不包含任何行业或厂商术语；具体路径、字段由连接登记 + manifest 请求声明描述。
 */

interface HttpAuthConfig {
  type?: 'bearer' | 'header' | 'basic';
  header?: string;
  username?: string;
}

interface HttpConfig {
  base_url?: string;
  health_path?: string;
  headers?: Record<string, string>;
  auth?: HttpAuthConfig;
  allow_private_host?: boolean;
}

const MAX_TIMEOUT_MS = 60_000;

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

function pathGet(source: unknown, path: string): unknown {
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

function typeMatches(value: unknown, type: string): boolean {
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

/** 网络层异常归因：区分「连不上」和「超时」，其余按协议错误处理 */
function classifyNetworkError(err: unknown, timedOut: boolean): 'unreachable' | 'timeout' | 'protocol' {
  if (timedOut) return 'timeout';
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'AbortError') return 'timeout';
  const cause = (err as { cause?: { code?: string } } | null)?.cause;
  const code = cause?.code ?? (err as { code?: string } | null)?.code ?? '';
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') {
    return 'timeout';
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'EPIPE'
  ) {
    return 'unreachable';
  }
  return 'protocol';
}

export class HttpExternalAdapter implements ExternalAdapter {
  readonly protocol = 'http' as const;

  private readonly config: HttpConfig;
  private readonly secret: string | null;
  private readonly base: URL;

  constructor(conn: ExternalConnectionRecord, secret: string | null) {
    this.config = (conn.config ?? {}) as HttpConfig;
    this.secret = secret;
    const raw = this.config.base_url;
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new ExternalAdapterError('config', `HTTP 连接 ${conn.key} 缺少 base_url`, { connection: conn.key });
    }
    let base: URL;
    try {
      base = new URL(raw);
    } catch {
      throw new ExternalAdapterError('config', `HTTP 连接 ${conn.key} 的 base_url 不是合法 URL`, {
        connection: conn.key,
      });
    }
    if (base.protocol !== 'http:' && base.protocol !== 'https:') {
      throw new ExternalAdapterError('config', `HTTP 连接 ${conn.key} 只支持 http/https`, {
        connection: conn.key,
      });
    }
    if (isPrivateHost(base.hostname) && this.config.allow_private_host !== true) {
      throw new ExternalAdapterError(
        'config',
        `HTTP 连接 ${conn.key} 指向私网/回环地址，但未在连接参数中声明 allow_private_host`,
        { connection: conn.key, host: base.hostname },
      );
    }
    this.base = base;
  }

  private buildUrl(payload: ExternalRequestPayload): URL {
    const pathPart = typeof payload.path === 'string' ? payload.path : '';
    const url = new URL(this.base.toString());
    const basePath = url.pathname.replace(/\/$/, '');
    const suffix = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
    url.pathname = `${basePath}${suffix}`.replace(/\/{2,}/g, '/');
    for (const [name, value] of Object.entries(payload.query ?? {})) {
      url.searchParams.set(name, String(value));
    }
    return url;
  }

  private buildHeaders(payload: ExternalRequestPayload, method: string): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.config.headers ?? {})) {
      if (typeof value !== 'string') continue;
      headers[name] = value;
    }
    const auth = this.config.auth;
    if (auth && auth.type && auth.type !== 'header' && !this.secret) {
      throw new ExternalAdapterError(
        'config',
        `HTTP 连接声明了 ${auth.type} 鉴权，但没有可用的 credential_ref`,
      );
    }
    if (auth?.type === 'bearer') {
      headers[auth.header || 'Authorization'] = `Bearer ${this.secret}`;
    } else if (auth?.type === 'header') {
      if (!auth.header) {
        throw new ExternalAdapterError('config', 'HTTP 连接声明了 header 鉴权，但缺少 auth.header');
      }
      headers[auth.header] = String(this.secret ?? '');
    } else if (auth?.type === 'basic') {
      const username = auth.username ?? '';
      headers['authorization'] = `Basic ${Buffer.from(`${username}:${this.secret ?? ''}`).toString('base64')}`;
    }
    if (payload.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/json';
      }
    }
    return headers;
  }

  private async request(
    payload: ExternalRequestPayload,
    opts: ExternalCallOptions,
    defaultMethod: string,
  ): Promise<{ statusCode: number; contentType: string; text: string; body: unknown; elapsedMs: number }> {
    const method = String(payload.method ?? defaultMethod).toUpperCase();
    const url = this.buildUrl(payload);
    const headers = this.buildHeaders(payload, method);
    const controller = new AbortController();
    const timeoutMs = Math.min(Math.max(opts.timeoutMs, 100), MAX_TIMEOUT_MS);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const started = Date.now();
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method,
        headers,
        body:
          payload.body === undefined || method === 'GET' || method === 'HEAD'
            ? undefined
            : typeof payload.body === 'string'
              ? payload.body
              : JSON.stringify(payload.body),
        signal: controller.signal,
      });
    } catch (err) {
      const kind = classifyNetworkError(err, timedOut);
      const message = err instanceof Error ? err.message : String(err);
      throw new ExternalAdapterError(
        kind,
        kind === 'timeout'
          ? `HTTP 调用超时（>${timeoutMs}ms）：${method} ${url.pathname}`
          : `HTTP 调用失败（${kind}）：${method} ${url.pathname}：${message}`,
        { method, path: url.pathname, timeout_ms: timeoutMs },
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    let body: unknown = text;
    if (text && contentType.includes('json')) {
      try {
        body = JSON.parse(text);
      } catch {
        throw new ExternalAdapterError(
          'schema',
          `HTTP 返回声明为 JSON 但无法解析：${method} ${url.pathname}`,
          { method, path: url.pathname, status: response.status, body_preview: text.slice(0, 300) },
        );
      }
    }
    return {
      statusCode: response.status,
      contentType,
      text,
      body,
      elapsedMs: Date.now() - started,
    };
  }

  private assertStructure(
    payload: ExternalRequestPayload,
    statusCode: number,
    contentType: string,
    body: unknown,
  ): void {
    const expect = payload.expect ?? {};
    const allowed = expect.status ?? [200, 201, 202, 204];
    if (!allowed.includes(statusCode)) {
      throw new ExternalAdapterError(
        'rejected',
        `HTTP 对端拒绝：状态码 ${statusCode}`,
        { status: statusCode, allowed },
      );
    }
    if (expect.json === true && !contentType.includes('json')) {
      throw new ExternalAdapterError(
        'schema',
        `HTTP 返回不是 JSON（content-type=${contentType || '(空)'}）`,
        { content_type: contentType || null },
      );
    }
    for (const [path, type] of Object.entries(expect.fields ?? {})) {
      const value = pathGet(body, path);
      if (value === undefined) {
        throw new ExternalAdapterError('schema', `HTTP 返回缺少字段：${path}`, { field: path });
      }
      if (!typeMatches(value, type)) {
        throw new ExternalAdapterError(
          'schema',
          `HTTP 返回字段类型不符：${path} 期望 ${type}，实际 ${Array.isArray(value) ? 'array' : typeof value}`,
          { field: path, expected: type },
        );
      }
    }
  }

  async execute(
    operation: 'read' | 'write' | 'health',
    payload: ExternalRequestPayload,
    opts: ExternalCallOptions,
  ): Promise<ExternalCallResult> {
    if (operation === 'health') {
      const health = await this.healthCheck(opts.timeoutMs);
      if (!health.ok) {
        throw new ExternalAdapterError('rejected', health.detail, { protocol: this.protocol });
      }
      return {
        status: 'ok',
        protocol: this.protocol,
        operation,
        elapsedMs: health.latencyMs,
        data: { healthy: true, latency_ms: health.latencyMs },
      };
    }
    const defaultMethod = operation === 'write' ? 'POST' : 'GET';
    const res = await this.request(payload, opts, defaultMethod);
    this.assertStructure(payload, res.statusCode, res.contentType, res.body);
    return {
      status: 'ok',
      protocol: this.protocol,
      operation,
      elapsedMs: res.elapsedMs,
      data: {
        status_code: res.statusCode,
        content_type: res.contentType || null,
        body: res.body,
      },
    };
  }

  async healthCheck(timeoutMs: number): Promise<ExternalHealthResult> {
    const payload: ExternalRequestPayload = {
      method: 'GET',
      path: this.config.health_path ?? '/',
    };
    const started = Date.now();
    try {
      const res = await this.request(payload, { timeoutMs, operation: 'health' }, 'GET');
      const ok = res.statusCode < 400;
      return {
        ok,
        protocol: this.protocol,
        latencyMs: res.elapsedMs,
        detail: ok ? `HTTP 探活成功（${res.statusCode}）` : `HTTP 探活失败（${res.statusCode}）`,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, protocol: this.protocol, latencyMs: Date.now() - started, detail: message };
    }
  }

  async close(): Promise<void> {
    // fetch 无需显式关闭连接
  }
}
