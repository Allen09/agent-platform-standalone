import { NextRequest } from "next/server";
import { ensureAuthSchema, getCurrentUser, requireRole } from "@/lib/auth";
import { requireResourceWrite } from "@/lib/access";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureTeamsSchema } from "@/lib/agents";

export const runtime = "nodejs";

// DELETE /api/v1/teams/[id]/members/[agentId] —— 移除成员（member+）
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; agentId: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "member");
  if (err) return err;
  await ensureTeamsSchema();

  const { id, agentId } = await params;
  const ownerDenied = await requireResourceWrite(user, "teams", id);
  if (ownerDenied) return ownerDenied;

  const before = await queryDb(
    "SELECT role FROM public.team_members WHERE team_id = $1 AND agent_id = $2",
    [id, agentId],
  );
  if (before.rows.length === 0) return apiError("成员不存在", 404, 404);

  // 若移除的是 coordinator，清空团队 coordinator_workflow_id 不强制（协调 Agent 与 workflow 独立）
  await queryDb("DELETE FROM public.team_members WHERE team_id = $1 AND agent_id = $2", [
    id,
    agentId,
  ]);

  await recordAudit({
    action: AUDIT.TEAM_MEMBER_REMOVE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "team_member",
    resourceId: `${id}:${agentId}`,
    result: "success",
    detail: { team_id: id, agent_id: agentId, role: (before.rows[0] as { role: string }).role },
  });

  return apiSuccess({ ok: true });
}

// PATCH /api/v1/teams/[id]/members/[agentId] —— 修改角色（coordinator/member）
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; agentId: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "member");
  if (err) return err;
  await ensureTeamsSchema();

  const { id, agentId } = await params;
  const ownerDenied = await requireResourceWrite(user, "teams", id);
  if (ownerDenied) return ownerDenied;
  const body = await req.json().catch(() => null);
  if (!body) return apiError("参数错误", 400, 400);
  const role = body.role === "coordinator" ? "coordinator" : "member";

  const exists = await queryDb(
    "SELECT 1 FROM public.team_members WHERE team_id = $1 AND agent_id = $2",
    [id, agentId],
  );
  if (exists.rows.length === 0) return apiError("成员不存在", 404, 404);

  if (role === "coordinator") {
    const other = await queryDb(
      `SELECT agent_id FROM public.team_members WHERE team_id = $1 AND role = 'coordinator' AND agent_id <> $2`,
      [id, agentId],
    );
    if (other.rows.length > 0) {
      return apiError("该团队已存在协调者 Agent（至多一个）", 400, 400);
    }
  }

  await queryDb("UPDATE public.team_members SET role = $3 WHERE team_id = $1 AND agent_id = $2", [
    id,
    agentId,
    role,
  ]);

  return apiSuccess({ ok: true, role });
}
