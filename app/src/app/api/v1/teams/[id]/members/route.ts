import { NextRequest } from "next/server";
import { ensureAuthSchema, getCurrentUser, requireRole } from "@/lib/auth";
import { requireResourceWrite } from "@/lib/access";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureTeamsSchema } from "@/lib/agents";

export const runtime = "nodejs";

// GET /api/v1/teams/[id]/members —— 成员 Agent 列表（登录即可）
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  await ensureTeamsSchema();

  const { id } = await params;
  const res = await queryDb(
    `SELECT tm.agent_id, tm.role, tm.added_at, tm.added_by,
            a.name AS agent_name, a.status AS agent_status, a.workflow_id, a.description
       FROM public.team_members tm
       JOIN public.agents a ON a.id = tm.agent_id
      WHERE tm.team_id = $1
      ORDER BY tm.role DESC, tm.added_at ASC`,
    [id],
  );
  return apiSuccess(res.rows);
}

// POST /api/v1/teams/[id]/members —— 添加成员 Agent（member+）
// body: { agent_id, role?: 'member' | 'coordinator' }
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "member");
  if (err) return err;
  await ensureTeamsSchema();

  const { id } = await params;
  const ownerDenied = await requireResourceWrite(user, "teams", id);
  if (ownerDenied) return ownerDenied;
  const body = await req.json().catch(() => null);
  if (!body) return apiError("参数错误", 400, 400);

  const agentId = String(body.agent_id || "").trim();
  const role = body.role === "coordinator" ? "coordinator" : "member";
  if (!agentId) return apiError("agent_id 不能为空", 400, 400);

  const team = await queryDb("SELECT id FROM public.teams WHERE id = $1", [id]);
  if (team.rows.length === 0) return apiError("团队不存在", 404, 404);

  const agent = await queryDb(
    "SELECT id, name FROM public.agents WHERE id = $1",
    [agentId],
  );
  if (agent.rows.length === 0) return apiError("Agent 不存在", 400, 400);

  const existingMember = await queryDb(
    "SELECT role FROM public.team_members WHERE team_id = $1 AND agent_id = $2",
    [id, agentId],
  );
  if (existingMember.rows.length > 0) {
    return apiError("该 Agent 已是团队成员", 409, 409);
  }

  if (role === "coordinator") {
    const existing = await queryDb(
      `SELECT agent_id FROM public.team_members WHERE team_id = $1 AND role = 'coordinator' AND agent_id <> $2`,
      [id, agentId],
    );
    if (existing.rows.length > 0) {
      return apiError("该团队已存在协调者 Agent（至多一个）", 400, 400);
    }
  }

  try {
    await queryDb(
      `INSERT INTO public.team_members (team_id, agent_id, role, added_by)
       VALUES ($1, $2, $3, $4)`,
      [id, agentId, role, user.id],
    );
  } catch (e) {
    return apiError(
      `添加成员失败：${e instanceof Error ? e.message : String(e)}`,
      400,
      400,
    );
  }

  await recordAudit({
    action: AUDIT.TEAM_MEMBER_ADD,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "team_member",
    resourceId: `${id}:${agentId}`,
    result: "success",
    detail: { team_id: id, agent_id: agentId, role },
  });

  return apiSuccess({ ok: true, agent_id: agentId, role });
}
