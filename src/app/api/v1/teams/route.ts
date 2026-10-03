import { NextRequest } from "next/server";
import { ensureAuthSchema, getCurrentUser, requireRole } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";

// GET /api/v1/teams
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);

  const result = await queryDb(
    `SELECT t.id, t.name, t.description, t.created_at, t.updated_at,
            (SELECT COUNT(*)::int FROM public.users u WHERE u.team_id = t.id) AS member_count
     FROM public.teams t
     ORDER BY t.created_at ASC`
  );

  return apiSuccess(result.rows);
}

// POST /api/v1/teams
export async function POST(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "admin");
  if (err) return err;

  let name: string, description: string | null = null;
  try {
    const body = await req.json();
    name = String(body.name || "").trim();
    description = body.description ? String(body.description) : null;
  } catch {
    return apiError("参数错误", 400, 400);
  }

  if (!name) return apiError("团队名称不能为空", 400, 400);

  const existsResult = await queryDb(
    "SELECT id FROM public.teams WHERE name = $1",
    [name]
  );
  if (existsResult.rows.length > 0)
    return apiError("团队名称已存在", 400, 400);

  const id = `t-${Math.random().toString(36).slice(2, 10)}`;
  await queryDb(
    "INSERT INTO public.teams (id, name, description) VALUES ($1, $2, $3)",
    [id, name, description]
  );

  await recordAudit({
    action: AUDIT.TEAM_CREATE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "team",
    resourceId: id,
    result: "success",
    detail: { id, name, description },
  });

  return apiSuccess({ id, name, description });
}
