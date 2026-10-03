import { NextRequest } from "next/server";
import { ensureAuthSchema, getCurrentUser, requireRole } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";

// PATCH /api/v1/teams/[id]
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "admin");
  if (err) return err;

  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body) return apiError("参数错误", 400, 400);

  const updates: string[] = [];
  const vals: unknown[] = [];
  let idx = 1;

  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) return apiError("团队名称不能为空", 400, 400);
    const existsResult = await queryDb(
      "SELECT id FROM public.teams WHERE name = $1 AND id != $2",
      [name, id]
    );
    if (existsResult.rows.length > 0)
      return apiError("团队名称已存在", 400, 400);
    updates.push(`name = $${idx++}`);
    vals.push(name);
  }
  if (body.description !== undefined) {
    updates.push(`description = $${idx++}`);
    vals.push(body.description || null);
  }

  if (updates.length === 0) return apiError("无可更新字段", 400, 400);
  updates.push(`updated_at = NOW()`);
  vals.push(id);

  await queryDb(
    `UPDATE public.teams SET ${updates.join(", ")} WHERE id = $${idx}`,
    vals
  );

  await recordAudit({
    action: AUDIT.TEAM_UPDATE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "team",
    resourceId: id,
    result: "success",
    detail: { updated_fields: Object.keys(body) },
  });

  return apiSuccess({ ok: true });
}

// DELETE /api/v1/teams/[id]
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "admin");
  if (err) return err;

  const { id } = await params;
  if (id === "t-default") {
    return apiError("不能删除默认团队", 400, 400);
  }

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
