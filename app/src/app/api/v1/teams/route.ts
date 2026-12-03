import { NextRequest } from "next/server";
import { ensureAuthSchema, getCurrentUser, requireRole } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureTeamsSchema } from "@/lib/agents";
import { createOrgUnit, OrgUnitError } from "@/lib/org-units";

export const runtime = "nodejs";

// GET /api/v1/teams —— 列表（登录即可），含用户成员数 / Agent 成员数 / 协调 Agent
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  await ensureTeamsSchema();

  const result = await queryDb(
    `SELECT t.id, t.name, t.description, t.config, t.coordinator_workflow_id, t.owner_id,
            t.parent_id, t.path, t.created_at, t.updated_at,
            (SELECT COUNT(*)::int FROM public.users u WHERE u.team_id = t.id) AS member_count,
            (SELECT COUNT(*)::int FROM public.team_members tm WHERE tm.team_id = t.id) AS agent_count,
            (SELECT json_agg(json_build_object('agent_id', tm.agent_id, 'role', tm.role))
               FROM public.team_members tm WHERE tm.team_id = t.id) AS agents
     FROM public.teams t
     ORDER BY t.created_at ASC`,
  );

  return apiSuccess(result.rows);
}

// POST /api/v1/teams —— 新建团队（member+）
export async function POST(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "member");
  if (err) return err;
  await ensureTeamsSchema();

  let name = "";
  let description: string | null = null;
  let parentId: string | null = null;
  let config: Record<string, unknown> = {};
  try {
    const body = await req.json();
    name = String(body.name || "").trim();
    description = body.description ? String(body.description) : null;
    parentId = body.parent_id ? String(body.parent_id) : null;
    if (body.config && typeof body.config === "object") config = body.config;
  } catch {
    return apiError("参数错误", 400, 400);
  }

  if (!name) return apiError("团队名称不能为空", 400, 400);

  const existsResult = await queryDb("SELECT id FROM public.teams WHERE name = $1", [name]);
  if (existsResult.rows.length > 0) return apiError("团队名称已存在", 400, 400);

  const id = `t-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const created = await createOrgUnit({
      id,
      name,
      description,
      parentId,
      ownerId: user.id,
    });
    if (Object.keys(config).length > 0) {
      await queryDb("UPDATE public.teams SET config = $2::jsonb WHERE id = $1", [
        id,
        JSON.stringify(config),
      ]);
    }

    await recordAudit({
      action: AUDIT.TEAM_CREATE,
      actor: { id: user.id, email: user.email, role: user.role },
      request: req,
      resourceType: "team",
      resourceId: id,
      result: "success",
      detail: { id, name, description, parent_id: created.parent_id },
    });

    return apiSuccess({ ...created, config });
  } catch (err) {
    if (err instanceof OrgUnitError) {
      return apiError(err.message, 400, 400);
    }
    throw err;
  }
}
