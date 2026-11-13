import { Pool } from 'pg';

/**
 * 连接池必须是"进程级单例"。
 *
 * 之前用模块级 `let pool`，在 Next dev 下会被重复创建：instrumentation、route handler、
 * server component 各自是独立的 webpack 模块图（HMR 后还会再生成新模块），
 * 每个模块实例都 new 一个 max=20 的 Pool，长时间开发后连接数与内存持续上涨。
 * 挂到 globalThis 后，无论模块被加载多少次，整个进程只有一个 Pool。
 * application_name 带上 pid，便于在 pg_stat_activity 里按进程核对连接数。
 */
type GlobalWithPool = typeof globalThis & { __agentPlatformPgPool?: Pool };

export function getDbPool(): Pool {
  const g = globalThis as GlobalWithPool;
  if (!g.__agentPlatformPgPool) {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error('DATABASE_URL environment variable is not set');
    }
    g.__agentPlatformPgPool = new Pool({
      connectionString: databaseUrl,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
      application_name: `agent-platform:${process.pid}`,
    });
  }
  return g.__agentPlatformPgPool;
}

/** 诊断用：当前进程连接池的容量/占用（诊断接口与内存排查使用） */
export function getDbPoolStats(): { total: number; idle: number; waiting: number; max: number } {
  const pool = getDbPool();
  return {
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
    max: 20,
  };
}

export async function queryDb<T = unknown>(
  text: string,
  params?: unknown[],
): Promise<{ rows: T[]; rowCount: number }> {
  const client = await getDbPool().connect();
  try {
    const result = await client.query(text, params);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? 0 };
  } finally {
    client.release();
  }
}

/**
 * 运行时只读校验：确认指定表已存在。
 * 表结构由 `pnpm run db:init` 在部署期创建；运行时不再执行任何 DDL。
 * 若表缺失，抛出带修复指引的错误，让问题在启动/首个请求时暴露，
 * 而不是像旧 ensureSchema() 那样静默降级。
 */
export async function assertTablesExist(tables: string[]): Promise<void> {
  if (tables.length === 0) return;
  const placeholders = tables.map((_, i) => `$${i + 1}`).join(", ");
  const res = await queryDb<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name IN (${placeholders})`,
    tables,
  );
  const found = new Set(res.rows.map((r) => r.table_name));
  const missing = tables.filter((t) => !found.has(t));
  if (missing.length > 0) {
    throw new Error(
      `Missing database table(s): ${missing.join(", ")}. ` +
        "Run 'pnpm run db:init' to initialize the schema before starting the application.",
    );
  }
}

export function snakeToCamel(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    const camelKey = key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
    result[camelKey] = obj[key];
  }
  return result;
}

export function camelToSnake(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    const snakeKey = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    result[snakeKey] = obj[key];
  }
  return result;
}

/**
 * 将 PostgreSQL numeric/decimal 返回的字符串转为 JS number
 * null/undefined 保持原值，非数字字符串原样返回（安全兜底）
 */
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const n = Number(value);
    return isNaN(n) ? null : n;
  }
  return null;
}

/**
 * 通用行映射器：对指定字段列表做 numeric → number 转换
 * @param row 数据库行对象
 * @param numericFields 需要转成 number 的字段名数组（蛇形或驼峰均可，调用时需与 row 的 key 一致）
 */
export function fixNumericFields<T extends Record<string, unknown>>(
  row: T,
  numericFields: string[],
): T {
  const result = { ...row };
  for (const field of numericFields) {
    if (field in result && result[field as keyof T] !== null && result[field as keyof T] !== undefined) {
      (result as Record<string, unknown>)[field] = toNumber(result[field as keyof T]);
    }
  }
  return result;
}

export function apiSuccess<T>(data: T, msg = 'success') {
  return Response.json({ code: 0, msg, data });
}

export function apiError(msg: string, code = 1, status = 400, data: unknown = null) {
  return Response.json({ code, msg, data }, { status });
}

export function paginatedResponse<T>(
  list: T[],
  total: number,
  page: number,
  pageSize: number,
) {
  return Response.json({
    code: 0,
    msg: 'success',
    data: { list, total, page, page_size: pageSize },
  });
}
