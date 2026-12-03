import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";
import { queryDb, apiError, assertTablesExist } from "./db";
import { permissionsForRole } from "./roles";

// ============ 类型 ============
/** 生效角色：用于既有写权限判断（support/compliance 一律按 viewer 生效） */
export type UserRole = "admin" | "member" | "viewer";
/** 分配角色：落库值，可携带附加权限（客服/合规/质量管理员） */
export type AssignedRole = UserRole | "support" | "compliance" | "quality_admin";

export interface AuthUser {
  id: string;
  email: string;
  display_name: string;
  /** 生效角色（支撑既有权限判断；support/compliance 映射为 viewer） */
  role: UserRole;
  /** 账号实际分配角色（用于权限绑定与展示） */
  assigned_role: AssignedRole;
  /** 由 assigned_role 解析出的权限集合 */
  permissions: string[];
  status: string;
  team_id: string | null;
  /** 租户（与组织正交，决定内核数据可见范围） */
  tenant_id: string;
  must_change_password: boolean;
  last_login_at: string | null;
  created_at: string;
}

export interface SessionPayload {
  uid: string;
  role: AssignedRole;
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
  role: AssignedRole;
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

/**
 * 判定当前请求是否处于 HTTPS 上下文。
 * 直连看 nextUrl.protocol；反向代理终结 TLS 时看 x-forwarded-proto。
 * 仅在 HTTPS 下才给 Cookie 加 Secure，否则 HTTP 部署时浏览器会静默丢弃 Cookie，
 * 导致登录后跳转回登录页。
 */
function isSecureRequest(req?: NextRequest): boolean {
  if (!req) return process.env.NODE_ENV === "production";
  if (req.nextUrl.protocol === "https:") return true;
  const forwardedProto = req.headers.get("x-forwarded-proto");
  return forwardedProto?.split(",")[0].trim().toLowerCase() === "https";
}

export function buildSessionCookie(
  user: {
    id: string;
    role: AssignedRole;
    status: string;
    must_change_password?: boolean;
  },
  req?: NextRequest
): string {
  const token = createSessionToken(user);
  const parts = [
    `${COOKIE_NAME}=${token}`,
    `Path=${COOKIE_PATH}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearCookie(req?: NextRequest): string {
  const parts = [
    `${COOKIE_NAME}=`,
    `Path=${COOKIE_PATH}`,
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isSecureRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

export function setResponseCookie(
  response: NextResponse,
  user: { id: string; role: AssignedRole; status: string; must_change_password?: boolean },
  req?: NextRequest
) {
  response.headers.append("Set-Cookie", buildSessionCookie(user, req));
}

export function clearResponseCookie(response: NextResponse, req?: NextRequest) {
  response.headers.append("Set-Cookie", buildClearCookie(req));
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
    "SELECT id, email, display_name, role, status, team_id, tenant_id, must_change_password, last_login_at, created_at FROM public.users WHERE id = $1 AND status = 'active'",
    [payload.uid]
  );
  const rows = result.rows as Array<Record<string, unknown>>;

  if (rows.length === 0) return null;
  const row = rows[0];
  const assignedRole = String(row.role ?? "viewer") as AssignedRole;
  // support/compliance/quality_admin 仅通过显式权限获得额外能力；
  // 生效角色统一映射为 viewer，避免绕过既有的写操作守卫。
  const effectiveRole: UserRole =
    assignedRole === "support" ||
    assignedRole === "compliance" ||
    assignedRole === "quality_admin"
      ? "viewer"
      : assignedRole;
  return {
    id: String(row.id),
    email: String(row.email),
    display_name: String(row.display_name),
    role: effectiveRole,
    assigned_role: assignedRole,
    permissions: permissionsForRole(assignedRole),
    status: String(row.status),
    team_id: row.team_id ? String(row.team_id) : null,
    tenant_id: row.tenant_id ? String(row.tenant_id) : 't-default',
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

// ============ Schema 校验（运行时只读，不执行 DDL） ============
// 表结构与种子数据由 `pnpm run db:init`（migrations/003_app_runtime_schema.sql）创建。
let schemaEnsured = false;

export async function ensureAuthSchema(): Promise<void> {
  if (schemaEnsured) return;
  await assertTablesExist(["teams", "users"]);
  schemaEnsured = true;
}
