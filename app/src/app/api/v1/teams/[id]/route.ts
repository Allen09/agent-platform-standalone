import { NextRequest } from "next/server";
import { ensureAuthSchema, getCurrentUser, requireRole } from "@/lib/auth";
import { requireResourceWrite } from "@/lib/access";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureTeamsSchema } from "@/lib/agents";
import {
  moveOrgUnit,
  orgUnitHasChildren,
  OrgUnitError,
} from "@/lib/org-units";

export const runtime = "nodejs";

async function loadTeam(id: string) {
  const res = await queryDb(
    `SELECT t.id, t.name, t.description, t.config, t.coordinator_workflow_id,
            t.owner_id, t.parent_id, t.path, t.created_at, t.updated_at,
            (SELECT json_agg(json_build_object(
                'agent_id', tm.agent_id, 'role', tm.role, 'added_at', tm.added_at,
                'agent_name', a.name, 'agent_status', a.status, 'workflow_id', a.workflow_id))
               FROM public.team_members tm JOIN public.agents a ON a.id = tm.agent_id
              WHERE tm.team_id = t.id) AS members
     FROM public.teams t WHERE t.id = $1`,
    [id],
  );
  return res.rows[0] ?? null;
}

// GET /api/v1/teams/[id] —— 详情（含成员 Agent 列表）
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(_req);
  if (!user) return apiError("未登录", 401, 401);
  await ensureTeamsSchema();

  const { id } = await params;
  const team = await loadTeam(id);
  if (!team) return apiError("团队不存在", 404, 404);
  return apiSuccess(team);
}

// PUT /api/v1/teams/[id] —— 更新名称/描述/config/coordinator workflow（member+）
export async function PUT(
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
  const denied = await requireResourceWrite(user, "teams", id);
  if (denied) return denied;
  const body = await req.json().catch(() => null);
  if (!body) return apiError("参数错误", 400, 400);

  const exists = await queryDb("SELECT id FROM public.teams WHERE id = $1", [id]);
  if (exists.rows.length === 0) return apiError("团队不存在", 404, 404);

  // 先处理父子关系：环检测失败时不写入任何字段
  if (body.parent_id !== undefined) {
    const parentId = body.parent_id ? String(body.parent_id) : null;
    try {
      await moveOrgUnit(id, parentId);
    } catch (err) {
      if (err instanceof OrgUnitError) {
        return apiError(err.message, 400, 400);
      }
      throw err;
    }
  }

  const updates: string[] = [];
  const vals: unknown[] = [];
  let idx = 1;

  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) return apiError("团队名称不能为空", 400, 400);
    const dup = await queryDb("SELECT id FROM public.teams WHERE name = $1 AND id != $2", [name, id]);
    if (dup.rows.length > 0) return apiError("团队名称已存在", 400, 400);
    updates.push(`name = $${idx++}`);
    vals.push(name);
  }
  if (body.description !== undefined) {
    updates.push(`description = $${idx++}`);
    vals.push(body.description || null);
  }
  if (body.config !== undefined) {
    if (typeof body.config !== "object" || body.config === null) {
      return apiError("config 必须是对象", 400, 400);
    }
    updates.push(`config = $${idx++}::jsonb`);
    vals.push(JSON.stringify(body.config));
  }
  if (body.coordinator_workflow_id !== undefined) {
    const wfId = body.coordinator_workflow_id ? String(body.coordinator_workflow_id) : null;
    if (wfId) {
      const wf = await queryDb("SELECT id FROM public.workflows WHERE id = $1", [wfId]);
      if (wf.rows.length === 0) return apiError("协调工作流不存在", 400, 400);
    }
    updates.push(`coordinator_workflow_id = $${idx++}`);
    vals.push(wfId);
  }

  if (updates.length > 0) {
    updates.push("updated_at = NOW()");
    vals.push(id);
    await queryDb(`UPDATE public.teams SET ${updates.join(", ")} WHERE id = $${idx}`, vals);
  } else if (body.parent_id === undefined) {
    return apiError("无可更新字段", 400, 400);
  }

  await recordAudit({
    action: AUDIT.TEAM_UPDATE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "team",
    resourceId: id,
    result: "success",
    detail: { updated_fields: Object.keys(body) },
  });

  return apiSuccess(await loadTeam(id));
}

// DELETE /api/v1/teams/[id] —— 删除团队（级联 team_members，保留 Agent）
export async function DELETE(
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
  const denied = await requireResourceWrite(user, "teams", id);
  if (denied) return denied;
  if (id === "t-default") {
    return apiError("不能删除默认团队", 400, 400);
  }

  const exists = await queryDb("SELECT id FROM public.teams WHERE id = $1", [id]);
  if (exists.rows.length === 0) return apiError("团队不存在", 404, 404);
  if (await orgUnitHasChildren(id)) {
    return apiError("存在子组织，请先删除或移走子组织", 400, 400);
  }

  // team_members ON DELETE CASCADE 自动清理；Agent 行保留
  await queryDb("DELETE FROM public.teams WHERE id = $1", [id]);

  await recordAudit({
    action: AUDIT.TEAM_DELETE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "team",
    resourceId: id,
    result: "success",
  });

  return apiSuccess({ ok: true });
}
