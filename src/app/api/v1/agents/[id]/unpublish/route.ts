import { NextRequest } from "next/server";
import { getCurrentUser, ensureAuthSchema } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureAgentsSchema, canManageAgent } from "@/lib/agents";

export const runtime = "nodejs";

// POST /api/v1/agents/{id}/unpublish - 下线
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  await ensureAgentsSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const { id } = await ctx.params;

  const agentRes = await queryDb(
    `SELECT a.id, a.name, a.created_by, a.status FROM public.agents a WHERE a.id = $1`,
    [id],
  );
  const agentRows = agentRes.rows as Array<Record<string, unknown>>;
  if (agentRows.length === 0) return apiError("Agent 不存在", 404, 404);
  const agent = agentRows[0];

  if (!canManageAgent(String(agent.created_by || ""), user.id, user.role)) {
    return apiError("无权下线该 Agent", 403, 403);
  }

  await queryDb(
    `UPDATE public.agents SET status = 'unpublished', updated_at = NOW(), updated_by = $2 WHERE id = $1`,
    [id, user.id],
  );

  await recordAudit({
    action: AUDIT.AGENT_UNPUBLISH,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "agent",
    resourceId: id,
    result: "success",
    detail: { name: agent.name },
  });

  return apiSuccess({ id, status: "unpublished" }, "已下线");
}