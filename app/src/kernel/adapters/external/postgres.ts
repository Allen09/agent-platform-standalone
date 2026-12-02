import { Client, type ClientConfig } from 'pg';
import {
  ExternalAdapterError,
  type ExternalAdapter,
  type ExternalCallOptions,
  type ExternalCallResult,
  type ExternalConnectionRecord,
  type ExternalFailureKind,
  type ExternalHealthResult,
  type ExternalRequestPayload,
} from './contract';

/**
 * PostgreSQL 通用适配器（只读）。
 *
 * 与 datasets/connection 的差别：
 *   - 这里是「连接登记 → 一次外部调用」的统一契约实现，供通用适配器/连接测试使用；
 *   - 不做任何业务字段映射，只执行调用方给出的只读 SQL；
 *   - 凭据统一由 registry 通过 SecretBroker 解析后以 password / conninfo 传入。
 *
 * 安全约束：只允许 SELECT / WITH / EXPLAIN / SHOW，单条语句；写操作直接拒绝。
 */

interface PostgresConfig {
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  ssl?: boolean | 'require';
  connection_timeout_ms?: number;
  schema?: string;
  max_rows?: number;
}

const DEFAULT_MAX_ROWS = 500;
const READONLY_SQL = /^\s*(select|with|explain|show)\b/i;

function classify(err: unknown): ExternalFailureKind {
  const code = (err as { code?: string } | null)?.code;
  if (code === '57014') return 'timeout';
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ECONNRESET'
  ) {
    return 'unreachable';
  }
  if (code === '28P01' || code === '28000') return 'rejected';
  const message = err instanceof Error ? err.message : String(err);
  if (/timeout|timed out/i.test(message)) return 'timeout';
  return 'rejected';
}

function messageOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

function toAdapterError(err: unknown, details?: Record<string, unknown>): ExternalAdapterError {
  if (err instanceof ExternalAdapterError) return err;
  const pgCode = (err as { code?: string } | null)?.code;
  return new ExternalAdapterError(classify(err), `PostgreSQL 调用失败：${messageOf(err)}`, {
    ...(details ?? {}),
    ...(pgCode ? { pg_code: pgCode } : {}),
  });
}

export class PostgresExternalAdapter implements ExternalAdapter {
  readonly protocol = 'postgres' as const;

  private readonly config: PostgresConfig;
  private readonly secret: string | null;
  private readonly key: string;

  constructor(conn: ExternalConnectionRecord, secret: string | null) {
    this.config = (conn.config ?? {}) as PostgresConfig;
    this.secret = secret;
    this.key = conn.key;
  }

  private buildClientConfig(timeoutMs: number): ClientConfig {
    const connectionTimeoutMillis = Math.max(
      1000,
      Number(this.config.connection_timeout_ms ?? timeoutMs),
    );
    const base: ClientConfig = {
      connectionTimeoutMillis,
      statement_timeout: timeoutMs,
      query_timeout: timeoutMs,
      application_name: 'agent-platform-external-adapter',
    };

    // credential_ref 允许直接是 conninfo（env: 里存整串），也允许是密码
    if (this.secret && /^(postgres|postgresql):\/\//i.test(this.secret)) {
      return { ...base, connectionString: this.secret };
    }

    const host = typeof this.config.host === 'string' ? this.config.host.trim() : '';
    const database = typeof this.config.database === 'string' ? this.config.database.trim() : '';
    if (!host || !database) {
      throw new ExternalAdapterError(
        'config',
        `PostgreSQL 连接 ${this.key} 缺少 host/database（或让 credential_ref 指向完整 conninfo）`,
        { connection: this.key },
      );
    }
    return {
      ...base,
      host,
      port: Number(this.config.port ?? 5432),
      database,
      user: typeof this.config.user === 'string' ? this.config.user : undefined,
      password: this.secret ?? undefined,
      ssl: this.config.ssl === true || this.config.ssl === 'require' ? { rejectUnauthorized: true } : undefined,
    };
  }

  private assertReadOnly(sql: string): string {
    const trimmed = sql.trim().replace(/;\s*$/, '');
    if (!trimmed) {
      throw new ExternalAdapterError('config', 'PostgreSQL 读操作缺少 sql');
    }
    if (trimmed.includes(';')) {
      throw new ExternalAdapterError('rejected', 'PostgreSQL 适配器只允许单条只读语句');
    }
    if (!READONLY_SQL.test(trimmed)) {
      throw new ExternalAdapterError('rejected', 'PostgreSQL 适配器只允许 SELECT/WITH/EXPLAIN/SHOW');
    }
    return trimmed;
  }

  async execute(
    operation: 'read' | 'write' | 'health',
    payload: ExternalRequestPayload,
    opts: ExternalCallOptions,
  ): Promise<ExternalCallResult> {
    if (operation === 'write') {
      throw new ExternalAdapterError('rejected', 'PostgreSQL 通用适配器为只读，拒绝写操作');
    }
    const started = Date.now();
    const sql =
      operation === 'health'
        ? 'SELECT 1 AS ok'
        : this.assertReadOnly(typeof payload.sql === 'string' ? payload.sql : '');
    const params = Array.isArray(payload.params) ? payload.params : [];

    const client = new Client(this.buildClientConfig(opts.timeoutMs));
    try {
      await client.connect();
      if (this.config.schema && /^[A-Za-z_][A-Za-z0-9_]*$/.test(this.config.schema)) {
        await client.query(`SET search_path TO ${this.config.schema}`);
      }
      const result = await client.query(sql, params);
      const maxRows = Math.max(
        1,
        Math.min(5000, Number(this.config.max_rows ?? payload.max_rows ?? DEFAULT_MAX_ROWS)),
      );
      const rows = (result.rows ?? []) as Record<string, unknown>[];
      const truncated = rows.length > maxRows;
      return {
        status: 'ok',
        protocol: 'postgres',
        operation,
        elapsedMs: Date.now() - started,
        data: {
          rows: truncated ? rows.slice(0, maxRows) : rows,
          row_count: result.rowCount ?? rows.length,
          truncated,
        },
      };
    } catch (err) {
      throw toAdapterError(err);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  async healthCheck(timeoutMs: number): Promise<ExternalHealthResult> {
    const started = Date.now();
    const client = new Client(this.buildClientConfig(timeoutMs));
    try {
      await client.connect();
      await client.query('SELECT 1');
      return {
        ok: true,
        protocol: 'postgres',
        latencyMs: Date.now() - started,
        detail: 'SELECT 1 ok',
      };
    } catch (err) {
      return {
        ok: false,
        protocol: 'postgres',
        latencyMs: Date.now() - started,
        detail: messageOf(err),
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    // 每次调用独立 Client，无需保留连接
  }
}
