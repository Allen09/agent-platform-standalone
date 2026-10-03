import { NextRequest } from "next/server";
import {
  ensureAuthSchema,
  getCurrentUser,
  requireRole,
  hashPassword,
  UserRole,
} from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";

// PATCH /api/v1/users/[id]
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureAuthSchema();
  const currentUser = await getCurrentUser(req);
  if (!currentUser) return apiError("未登录", 401, 401);
  const err = requireRole(currentUser, "admin");
  if (err) return err;

  const { id } = await params;
  const targetResult = await queryDb(
    "SELECT id, role, status FROM public.users WHERE id = $1",
    [id]
  );
  if (targetResult.rows.length === 0)
    return apiError("用户不存在", 404, 404);
  const target = targetResult.rows[0] as Record<string, unknown>;

  const isSelf = currentUser.id === id;

  const body = await req.json().catch(() => null);
  if (!body) return apiError("参数错误", 400, 400);

  const updates: string[] = [];
  const vals: unknown[] = [];
  let idx = 1;

  if (body.display_name !== undefined) {
    updates.push(`display_name = $${idx++}`);
    vals.push(String(body.display_name));
  }
  if (body.role !== undefined) {
    const newRole = body.role as UserRole;
    if (!["admin", "member", "viewer"].includes(newRole)) {
      return apiError("角色取值非法", 400, 400);
    }
    if (isSelf && newRole !== "admin") {
      return apiError("不能降级自己的管理员角色", 400, 400);
    }
    updates.push(`role = $${idx++}`);
    vals.push(newRole);
  }
  if (body.status !== undefined) {
    if (!["active", "disabled"].includes(body.status)) {
      return apiError("状态取值非法", 400, 400);
    }
    if (isSelf && body.status === "disabled") {
      return apiError("不能禁用自己的账户", 400, 400);
    }
    if (
      body.status === "disabled" &&
      String(target.role) === "admin"
    ) {
      const adminCountResult = await queryDb(
        "SELECT COUNT(*)::int AS cnt FROM public.users WHERE role = 'admin' AND status = 'active' AND id != $1",
        [id]
      );
      const cnt = (adminCountResult.rows[0] as { cnt: number })?.cnt || 0;
      if (cnt < 1) {
        return apiError("系统至少需要保留一个可用的管理员", 400, 400);
      }
    }
    updates.push(`status = $${idx++}`);
    vals.push(body.status);
  }
  if (body.team_id !== undefined) {
    updates.push(`team_id = $${idx++}`);
    vals.push(body.team_id || null);
  }
  if (body.reset_password === true || body.new_password) {
    const newPwd = String(body.new_password || "");
    if (!newPwd) return apiError("新密码不能为空", 400, 400);
    if (newPwd.length < 8)
      return apiError("新密码长度不能少于 8 位", 400, 400);
    const { hash, salt } = hashPassword(newPwd);
    updates.push(`password_hash = $${idx++}`);
    vals.push(hash);
    updates.push(`password_salt = $${idx++}`);
    vals.push(salt);
    updates.push(`must_change_password = $${idx++}`);
    vals.push(body.must_change_password !== false);
  }
  if (
    body.must_change_password !== undefined &&
    !body.reset_password &&
    !body.new_password
  ) {
    updates.push(`must_change_password = $${idx++}`);
    vals.push(Boolean(body.must_change_password));
  }

  if (updates.length === 0) return apiError("无可更新字段", 400, 400);

  updates.push(`updated_at = NOW()`);
  vals.push(id);

  const setClause = updates.join(", ");
  await queryDb(`UPDATE public.users SET ${setClause} WHERE id = $${idx}`, vals);

  await recordAudit({
    action: AUDIT.USER_UPDATE,
    actor: {
      id: currentUser.id,
      email: currentUser.email,
      role: currentUser.role,
    },
    request: req,
    resourceType: "user",
    resourceId: id,
    result: "success",
    detail: {
      updated_fields: Array.from(
        new Set(
          Object.keys(body).filter(
            (k) =>
              ![
                "new_password",
                "old_password",
                "password",
                "reset_password",
              ].includes(k),
          ),
        ),
      ),
      reset_password:
        body.reset_password === true || !!body.new_password || false,
      target_role_before: target.role,
      target_status_before: target.status,
    },
  });

  return apiSuccess({ ok: true });
}

// GET /api/v1/users/[id]
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureAuthSchema();
  const currentUser = await getCurrentUser(req);
  if (!currentUser) return apiError("未登录", 401, 401);
  const err = requireRole(currentUser, "admin");
  if (err) return err;

  const { id } = await params;
  const result = await queryDb(
    `SELECT id, email, display_name, role, status, team_id,
            must_change_password, last_login_at, failed_count, locked_until,
            created_at, updated_at
     FROM public.users WHERE id = $1`,
    [id]
  );
  if (result.rows.length === 0)
    return apiError("用户不存在", 404, 404);
  return apiSuccess(result.rows[0]);
}

// DELETE /api/v1/users/[id]
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureAuthSchema();
  const currentUser = await getCurrentUser(req);
  if (!currentUser) return apiError("未登录", 401, 401);
  const err = requireRole(currentUser, "admin");
  if (err) return err;

  const { id } = await params;

  // 目标用户存在性
  const targetResult = await queryDb(
    "SELECT id, role, status FROM public.users WHERE id = $1",
    [id]
  );
  if (targetResult.rows.length === 0)
    return apiError("用户不存在", 404, 404);
  const target = targetResult.rows[0] as Record<string, unknown>;

  // 不能删除自己
  if (currentUser.id === id) {
    return apiError("不能删除自己的账户", 400, 400);
  }

  // 删除管理员时，保证系统至少保留一个活跃 admin
  if (String(target.role) === "admin") {
    const adminCountResult = await queryDb(
      "SELECT COUNT(*)::int AS cnt FROM public.users WHERE role = 'admin' AND status = 'active' AND id != $1",
      [id]
    );
    const cnt = (adminCountResult.rows[0] as { cnt: number })?.cnt || 0;
    if (cnt < 1) {
      return apiError("系统至少需要保留一个可用的管理员", 400, 400);
    }
  }

  // 处理关联数据（无外键约束，手动解除归属，保留业务记录）
  // 1. 虚拟密钥：解除归属
  await queryDb(
    "UPDATE public.virtual_keys SET user_id = NULL, updated_at = NOW() WHERE user_id = $1",
    [id]
  ).catch(() => {});
  // 2. 会话历史：解除创建人
  await queryDb(
    "UPDATE public.chat_sessions SET created_by = NULL WHERE created_by = $1",
    [id]
  ).catch(() => {});
  // 3. 工作流版本：解除创建人
  await queryDb(
    "UPDATE public.workflow_versions SET created_by = NULL WHERE created_by = $1",
    [id]
  ).catch(() => {});

  // 删除用户
  await queryDb("DELETE FROM public.users WHERE id = $1", [id]);

  await recordAudit({
    action: AUDIT.USER_DELETE,
    actor: {
      id: currentUser.id,
      email: currentUser.email,
      role: currentUser.role,
    },
    request: req,
    resourceType: "user",
    resourceId: id,
    result: "success",
    detail: {
      target_role: target.role,
      target_status: target.status,
      disassociated: ["virtual_keys", "chat_sessions", "workflow_versions"],
    },
  });

  return apiSuccess({ ok: true });
}
