import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";
import { queryDb, apiError } from "./db";

// ============ 类型 ============
export type UserRole = "admin" | "member" | "viewer";

export interface AuthUser {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
  status: string;
  team_id: string | null;
  must_change_password: boolean;
  last_login_at: string | null;
  created_at: string;
}

export interface SessionPayload {
  uid: string;
  role: UserRole;
  status: string;
  must_change_password: boolean;
  exp: number; // timestamp ms
  iat: number;
}

// ============ 配置 ============
const COOKIE_NAME = "platform_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
const SCRYPT_KEYLEN = 32;
const SALT_LEN = 16;

function getAuthSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error(
      "AUTH_SECRET 环境变量未设置或长度不足 32 位。请设置一个强随机字符串作为会话签名密钥。"
    );
  }
  return secret;
}

// ============ 密码哈希 ============
// 说明：salt 以 16 字节随机值生成，转成 32-hex 字符存库；
// 计算时统一将 hex salt 解析为底层字节（Buffer.from(salt, 'hex')）再传给 scrypt，
// 而非把 hex 字符串当 UTF-8 文本，保证与外部生成/校验工具（dkLen=32）完全一致。
function scryptSalt(salt: string): Buffer {
  return Buffer.from(salt, "hex");
}

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(SALT_LEN).toString("hex");
  const hash = crypto
    .scryptSync(password, scryptSalt(salt), SCRYPT_KEYLEN, {
      N: 16384,
      r: 8,
      p: 1,
    })
    .toString("hex");
  return { hash, salt };
}

export function verifyPassword(
  password: string,
  hash: string,
  salt: string
): boolean {
  try {
    const candidate = crypto
      .scryptSync(password, scryptSalt(salt), SCRYPT_KEYLEN, {
        N: 16384,
        r: 8,
        p: 1,
      })
      .toString("hex");
    const a = Buffer.from(candidate, "hex");
    const b = Buffer.from(hash, "hex");
    // 长度不同直接判 false，长度相同才用 timingSafeEqual
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// ============ 会话签名 (HMAC-SHA256) ============
function sign(payload: string): string {
  return crypto
    .createHmac("sha256", getAuthSecret())
    .update(payload)
    .digest("hex");
}

export function createSessionToken(user: {
  id: string;
  role: UserRole;
  status: string;
  must_change_password?: boolean;
}): string {
  const now = Date.now();
  const payload: SessionPayload = {
    uid: user.id,
    role: user.role,
    status: user.status,
    must_change_password: Boolean(user.must_change_password),
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = sign(body);
  return `${body}.${sig}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = sign(body);
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
    return null;
  }
  try {
    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf-8")
    ) as SessionPayload;
    if (payload.exp < Date.now()) return null;
    if (!payload.uid) return null;
    return payload;
  } catch {
    return null;
  }
}

// ============ Cookie 操作 ============
const COOKIE_PATH = "/";

export function buildSessionCookie(user: {
  id: string;
  role: UserRole;
  status: string;
  must_change_password?: boolean;
}): string {
  const token = createSessionToken(user);
  const isProd = process.env.NODE_ENV === "production";
  const parts = [
    `${COOKIE_NAME}=${token}`,
    `Path=${COOKIE_PATH}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isProd) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearCookie(): string {
  const isProd = process.env.NODE_ENV === "production";
  const parts = [
    `${COOKIE_NAME}=`,
    `Path=${COOKIE_PATH}`,
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isProd) parts.push("Secure");
  return parts.join("; ");
}

export function setResponseCookie(
  response: NextResponse,
  user: { id: string; role: UserRole; status: string; must_change_password?: boolean }
) {
  response.headers.append("Set-Cookie", buildSessionCookie(user));
}

export function clearResponseCookie(response: NextResponse) {
  response.headers.append("Set-Cookie", buildClearCookie());
}

// ============ 当前用户 ============
function extractTokenFromRequest(req: Request): string | null {
  const cookieHeader = req.headers.get("cookie");
  if (!cookieHeader) return null;
  const match = cookieHeader.match(
    new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`)
  );
  return match ? match[1] : null;
}

/**
 * 从 cookie 中读取当前登录用户。未登录返回 null。
 * 同时校验 status=active；非 active 返回 null。
 */
export async function getCurrentUser(req: Request): Promise<AuthUser | null> {
  const token = extractTokenFromRequest(req);
  if (!token) return null;
  const payload = verifySessionToken(token);
  if (!payload) return null;

  const result = await queryDb(
    "SELECT id, email, display_name, role, status, team_id, must_change_password, last_login_at, created_at FROM public.users WHERE id = $1 AND status = 'active'",
    [payload.uid]
  );
  const rows = result.rows as Array<Record<string, unknown>>;

  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: String(row.id),
    email: String(row.email),
    display_name: String(row.display_name),
    role: row.role as UserRole,
    status: String(row.status),
    team_id: row.team_id ? String(row.team_id) : null,
    must_change_password: Boolean(row.must_change_password),
    last_login_at: row.last_login_at ? String(row.last_login_at) : null,
    created_at: String(row.created_at),
  };
}

// ============ 权限校验 (Route Handler 用) ============
const roleRank: Record<UserRole, number> = {
  admin: 3,
  member: 2,
  viewer: 1,
};

export function roleAtLeast(userRole: UserRole, required: UserRole): boolean {
  return roleRank[userRole] >= roleRank[required];
}

/**
 * 统一鉴权中间件风格函数。用法：
 *   const user = await requireAuth(request);  // 未登录抛 401
 *   await requireRole(user, "admin");         // 权限不足抛 403
 *
 * 返回 Response 时表示校验失败，调用方应直接 return 该 Response。
 * 返回 AuthUser 表示通过。
 */
export async function requireAuth(req: NextRequest): Promise<AuthUser | Response> {
  // 初始化数据库 schema（幂等）
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) {
    return apiError("未登录或会话已过期", 401, 401);
  }
  return user;
}

export function requireRole(
  user: AuthUser,
  requiredRole: UserRole
): Response | null {
  if (!roleAtLeast(user.role, requiredRole)) {
    return apiError("权限不足", 403, 403);
  }
  return null;
}

// ============ Schema 初始化（幂等） ============
let schemaEnsured = false;

export async function ensureAuthSchema(): Promise<void> {
  if (schemaEnsured) return;

  await queryDb(`
    -- teams 表
    CREATE TABLE IF NOT EXISTS public.teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- users 表（public schema 下）
    CREATE TABLE IF NOT EXISTS public.users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      role TEXT NOT NULL DEFAULT 'viewer',
      password_hash TEXT,
      password_salt TEXT,
      team_id TEXT REFERENCES public.teams(id) ON DELETE SET NULL,
      must_change_password BOOLEAN NOT NULL DEFAULT false,
      failed_count INTEGER NOT NULL DEFAULT 0,
      locked_until TIMESTAMPTZ,
      last_login_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // 幂等补列（兼容已有的 users 表结构）
  const columnsToAdd: Array<[string, string]> = [
    ["display_name", "TEXT"],
    ["status", "TEXT NOT NULL DEFAULT 'active'"],
    ["role", "TEXT NOT NULL DEFAULT 'viewer'"],
    ["password_hash", "TEXT"],
    ["password_salt", "TEXT"],
    ["team_id", "TEXT REFERENCES public.teams(id) ON DELETE SET NULL"],
    ["must_change_password", "BOOLEAN NOT NULL DEFAULT false"],
    ["failed_count", "INTEGER NOT NULL DEFAULT 0"],
    ["locked_until", "TIMESTAMPTZ"],
  ];
  for (const [col, def] of columnsToAdd) {
    await queryDb(
      `DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'users' AND column_name = '${col}'
        ) THEN
          ALTER TABLE public.users ADD COLUMN ${col} ${def};
        END IF;
      END $$;`
    );
  }

  // 索引（幂等）
  const indexesToAdd: Array<[string, string]> = [
    ["idx_users_email", "public.users(email)"],
    ["idx_users_status", "public.users(status)"],
    ["idx_users_role", "public.users(role)"],
    ["idx_users_team_id", "public.users(team_id)"],
  ];
  for (const [idxName, def] of indexesToAdd) {
    await queryDb(
      `DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relname = '${idxName}' AND n.nspname = 'public'
        ) THEN
          CREATE INDEX ${idxName} ON ${def};
        END IF;
      END $$;`
    );
  }

  // 种子：默认团队 + 默认管理员
  await seedDefaultData();

  schemaEnsured = true;
}

async function seedDefaultData(): Promise<void> {
  // 默认团队
  await queryDb(
    `INSERT INTO public.teams (id, name, description)
     VALUES ('t-default', '默认团队', '系统默认团队')
     ON CONFLICT (id) DO NOTHING`
  );

  // 默认管理员（幂等）
  const rowsResult = await queryDb(
    "SELECT id FROM public.users WHERE id = $1",
    ["u-admin"]
  );
  if (rowsResult.rows.length > 0) return;

  const { hash, salt } = hashPassword("Admin@2026");
  await queryDb(
    `INSERT INTO public.users (
       id, email, display_name, role, status,
       password_hash, password_salt, team_id, must_change_password
     ) VALUES ($1, $2, $3, 'admin', 'active', $4, $5, 't-default', true)`,
    ["u-admin", "admin@platform.local", "管理员", hash, salt]
  );
}
