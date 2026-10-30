import { NextRequest } from "next/server";
import {
  ensureAuthSchema,
  getCurrentUser,
  hashPassword,
  verifyPassword,
  buildSessionCookie,
} from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiError } from "@/lib/db";

export async function POST(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) {
    return apiError("未登录或会话已过期", 401, 401);
  }

  let oldPassword: string, newPassword: string;
  try {
    const body = await req.json();
    oldPassword = String(body.old_password || "");
    newPassword = String(body.new_password || "");
  } catch {
    return apiError("参数错误", 400, 400);
  }

  if (!oldPassword || !newPassword) {
    return apiError("旧密码和新密码不能为空", 400, 400);
  }
  if (newPassword.length < 8) {
    return apiError("新密码长度不能少于 8 位", 400, 400);
  }
  if (newPassword === oldPassword) {
    return apiError("新密码不能与旧密码相同", 400, 400);
  }

  // 读取当前哈希
  const pwdResult = await queryDb(
    "SELECT password_hash, password_salt FROM public.users WHERE id = $1",
    [user.id]
  );
  if (pwdResult.rows.length === 0) return apiError("用户不存在", 404, 404);
  const row = pwdResult.rows[0] as Record<string, unknown>;

  if (!row.password_hash || !row.password_salt) {
    return apiError("当前账户未设置密码", 400, 400);
  }

  const ok = verifyPassword(
    oldPassword,
    String(row.password_hash),
    String(row.password_salt)
  );
  if (!ok) {
    await recordAudit({
      action: AUDIT.AUTH_CHANGE_PASSWORD,
      actor: { id: user.id, email: user.email, role: user.role },
      request: req,
      resourceType: "user",
      resourceId: user.id,
      result: "failure",
      errorMsg: "旧密码错误",
    });
    return apiError("旧密码错误", 400, 400);
  }

  const { hash, salt } = hashPassword(newPassword);
  await queryDb(
    `UPDATE public.users SET
       password_hash = $1,
       password_salt = $2,
       must_change_password = false,
       updated_at = NOW()
     WHERE id = $3`,
    [hash, salt, user.id]
  );

  // 返回新 cookie（清除 must_change_password）
  const response = new Response(
    JSON.stringify({ code: 0, msg: "success", data: { ok: true } }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
  response.headers.append(
    "Set-Cookie",
    buildSessionCookie({
      id: user.id,
      role: user.role,
      status: user.status,
      must_change_password: false,
    }, req)
  );

  await recordAudit({
    action: AUDIT.AUTH_CHANGE_PASSWORD,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "user",
    resourceId: user.id,
    result: "success",
    detail: { self_service: true },
  });

  return response;
}
