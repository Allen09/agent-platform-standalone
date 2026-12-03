import { NextRequest } from "next/server";
import {
  ensureAuthSchema,
  getCurrentUser,
  requireRole,
  hashPassword,
  type AssignedRole,
} from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { isRole } from "@/lib/access";
import { queryDb, apiSuccess, apiError } from "@/lib/db";

// GET /api/v1/users
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "admin");
  if (err) return err;

  const { searchParams } = new URL(req.url);
  const role = searchParams.get("role");
  const status = searchParams.get("status");
  const teamId = searchParams.get("team_id");
  const keyword = searchParams.get("keyword");
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const pageSize = Math.min(100, Number(searchParams.get("page_size")) || 20);

  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  if (role) {
    conditions.push(`role = $${idx++}`);
    params.push(role);
  }
  if (status) {
    conditions.push(`status = $${idx++}`);
    params.push(status);
  }
  if (teamId) {
    conditions.push(`team_id = $${idx++}`);
    params.push(teamId);
  }
  if (keyword) {
    conditions.push(`(email ILIKE $${idx} OR display_name ILIKE $${idx})`);
    params.push(`%${keyword}%`);
    idx++;
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const countResult = await queryDb(
    `SELECT COUNT(*)::int AS total FROM public.users ${where}`,
    params
  );
  const total = (countResult.rows[0] as { total: number })?.total || 0;

  const offset = (page - 1) * pageSize;
  const rowsResult = await queryDb(
    `SELECT id, email, display_name, role, status, team_id,
            must_change_password, last_login_at, failed_count, locked_until,
            created_at, updated_at
     FROM public.users ${where}
     ORDER BY created_at DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    [...params, pageSize, offset]
  );

  return apiSuccess({
    list: rowsResult.rows,
    total,
    page,
    page_size: pageSize,
  });
}

// POST /api/v1/users
export async function POST(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "admin");
  if (err) return err;

  let email: string, display_name: string, role: AssignedRole = "viewer";
  let password: string | null = null;
  let team_id: string | null = null;
  let must_change_password = true;

  try {
    const body = await req.json();
    email = String(body.email || "").trim().toLowerCase();
    display_name = String(body.display_name || "").trim();
    // 角色白名单校验：非法值直接 400，避免脏数据落入 role 列导致权限排名为 0
    const roleInput: unknown = body.role === undefined ? "viewer" : body.role;
    if (!isRole(roleInput)) {
      return apiError("角色取值非法", 400, 400);
    }
    role = roleInput;
    if (body.password) password = String(body.password);
    if (body.team_id) team_id = String(body.team_id);
    if (typeof body.must_change_password === "boolean") {
      must_change_password = body.must_change_password;
    }
  } catch {
    return apiError("参数错误", 400, 400);
  }

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return apiError("邮箱格式不正确", 400, 400);
  }
  if (!display_name) return apiError("显示名不能为空", 400, 400);

  const existsResult = await queryDb(
    "SELECT id FROM public.users WHERE email = $1",
    [email]
  );
  if (existsResult.rows.length > 0)
    return apiError("邮箱已存在", 400, 400);

  let generatedPassword: string | null = null;
  if (!password) {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#";
    generatedPassword = Array.from(
      { length: 12 },
      () => chars[Math.floor(Math.random() * chars.length)]
    ).join("");
    password = generatedPassword;
  }

  if (password.length < 8) {
    return apiError("密码长度不能少于 8 位", 400, 400);
  }

  const { hash, salt } = hashPassword(password);
  const id = `u-${Math.random().toString(36).slice(2, 10)}`;

  await queryDb(
    `INSERT INTO public.users (
       id, email, display_name, role, status,
       password_hash, password_salt, team_id, must_change_password
     ) VALUES ($1, $2, $3, $4, 'active', $5, $6, $7, $8)`,
    [id, email, display_name, role, hash, salt, team_id, must_change_password]
  );

  await recordAudit({
    action: AUDIT.USER_CREATE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "user",
    resourceId: id,
    result: "success",
    detail: {
      id,
      email,
      display_name,
      role,
      team_id,
      must_change_password,
      generated_password: generatedPassword ? true : false,
    },
  });

  return apiSuccess({
    id,
    email,
    display_name,
    role,
    generated_password: generatedPassword,
  });
}
