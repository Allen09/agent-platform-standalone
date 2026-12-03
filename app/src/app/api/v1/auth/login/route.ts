import { NextRequest } from "next/server";
import {
  ensureAuthSchema,
  verifyPassword,
  buildSessionCookie,
  type AssignedRole,
} from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiError } from "@/lib/db";

const MAX_FAILED_ATTEMPTS = 10;
const LOCK_DURATION_MS = 15 * 60 * 1000;

export async function POST(req: NextRequest) {
  await ensureAuthSchema();

  let email: string, password: string;
  try {
    const body = await req.json();
    email = String(body.email || "").trim().toLowerCase();
    password = String(body.password || "");
  } catch {
    return apiError("参数错误", 400, 400);
  }

  if (!email || !password) {
    return apiError("邮箱和密码不能为空", 400, 400);
  }

  const result = await queryDb(
    `SELECT id, email, display_name, password_hash, password_salt, status,
            failed_count, locked_until, must_change_password, role
     FROM public.users WHERE email = $1`,
    [email]
  );
  const users = result.rows as Array<Record<string, unknown>>;
  const now = new Date();

  const genericFail = () => apiError("邮箱或密码错误", 401, 401);

  /**
   * 记录登录失败审计。
   * 无论用户是否存在都记录（actor 仅在用户存在时填充），detail 中仅保留脱敏邮箱域信息。
   */
  const logLoginFailure = async (
    reason: string,
    knownUser: Record<string, unknown> | null,
  ) => {
    await recordAudit({
      action: AUDIT.AUTH_LOGIN_FAILURE,
      actor: knownUser
        ? {
            id: String(knownUser.id),
            email: String(knownUser.email ?? email),
            role: String(knownUser.role ?? "viewer"),
          }
        : null,
      request: req,
      resourceType: "auth",
      resourceId: "login",
      result: "failure",
      detail: { attempted_email: email, reason },
      errorMsg: reason,
    });
  };

  if (users.length === 0) {
    await logLoginFailure("用户不存在或邮箱密码错误", null);
    return genericFail();
  }

  const user = users[0];
  const userId = String(user.id);
  const failedCount = Number(user.failed_count) || 0;
  const lockedUntil = user.locked_until
    ? new Date(String(user.locked_until))
    : null;

  if (lockedUntil && lockedUntil > now) {
    await logLoginFailure("账户临时锁定", user);
    return apiError("账户已被临时锁定，请稍后再试", 423, 423);
  }

  if (user.status !== "active") {
    await logLoginFailure("账户已禁用", user);
    return genericFail();
  }

  const hash = String(user.password_hash || "");
  const salt = String(user.password_salt || "");
  if (!hash || !salt) {
    await logLoginFailure("账户缺少凭据", user);
    return genericFail();
  }

  const ok = verifyPassword(password, hash, salt);
  if (!ok) {
    const newFailed = failedCount + 1;
    const newLocked =
      newFailed >= MAX_FAILED_ATTEMPTS
        ? new Date(now.getTime() + LOCK_DURATION_MS).toISOString()
        : null;
    await queryDb(
      `UPDATE public.users SET failed_count = $1, locked_until = $2, updated_at = NOW()
       WHERE id = $3`,
      [newFailed, newLocked, userId]
    );
    await logLoginFailure(
      newLocked ? "密码错误并触发临时锁定" : "密码错误",
      user,
    );
    return genericFail();
  }

  // 登录成功
  await queryDb(
    `UPDATE public.users SET failed_count = 0, locked_until = NULL,
            last_login_at = NOW(), updated_at = NOW()
     WHERE id = $1`,
    [userId]
  );

  const userData = {
    id: userId,
    email: user.email,
    display_name: user.display_name,
    role: String(user.role || "viewer"),
    must_change_password: Boolean(user.must_change_password),
  };

  const body = JSON.stringify({
    code: 0,
    msg: "success",
    data: userData,
  });
  const response = new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  response.headers.append(
    "Set-Cookie",
    buildSessionCookie({
      id: userId,
      role: String(user.role || "viewer") as AssignedRole,
      status: String(user.status || "active"),
      must_change_password: Boolean(user.must_change_password),
    }, req)
  );

  await recordAudit({
    action: AUDIT.AUTH_LOGIN_SUCCESS,
    actor: {
      id: userId,
      email: String(user.email),
      role: String(user.role || "viewer"),
    },
    request: req,
    resourceType: "auth",
    resourceId: "login",
    result: "success",
    detail: {
      must_change_password: Boolean(user.must_change_password),
    },
  });

  return response;
}
