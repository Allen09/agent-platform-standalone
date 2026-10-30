import { NextRequest } from "next/server";
import { getCurrentUser, ensureAuthSchema } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureAgentsSchema, canManageAgent } from "@/lib/agents";

export const runtime = "nodejs";

// PATCH /api/v1/agents/{id}/keys/{keyId} - 启用/禁用
export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; keyId: string }> },
) {
  const { params } = ctx;
  const { id, keyId } = await params;

  await ensureAuthSchema();
  await ensureAgentsSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);

  const agentRes = await queryDb(
    `SELECT a.id, a.created_by, a.name FROM public.agents a WHERE a.id = $1`,
    [id],
  );
  const agentRows = agentRes.rows as Array<Record<string, unknown>>;
  if (agentRows.length === 0) return apiError("Agent 不存在", 404, 404);
  const agent = agentRows[0];
  if (!canManageAgent(String(agent.created_by || ""), user.id, user.role)) {
    return apiError("无权管理该 Agent 的 API Key", 403, 403);
  }

  let enabled: boolean | null = null;
  try {
    const body = await req.json().catch(() => ({}));
    if (body && typeof body.enabled === "boolean") enabled = body.enabled;
  } catch {
    /* 忽略 */
  }
  if (enabled === null) return apiError("缺少 enabled 字段", 400, 400);

  const keyRes = await queryDb(
    `SELECT id FROM public.agent_api_keys WHERE id = $1 AND agent_id = $2`,
    [keyId, id],
  );
  if ((keyRes.rows as unknown[]).length === 0) return apiError("API Key 不存在", 404, 404);

  await queryDb(
    `UPDATE public.agent_api_keys SET enabled = $1 WHERE id = $2 AND agent_id = $3`,
    [enabled, keyId, id],
  );

  await recordAudit({
    action: AUDIT.AGENT_KEY_UPDATE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "agent",
    resourceId: id,
    result: "success",
    detail: { agent_name: agent.name, key_id: keyId, enabled },
  });

  return apiSuccess({ id: keyId, enabled });
}

// DELETE /api/v1/agents/{id}/keys/{keyId} - 删除/吊销
export async function DELETE(
  req: NextRequest,
  ctx: { params: Promise<{ id: string; keyId: string }> },
) {
  const { id, keyId } = await ctx.params;

  await ensureAuthSchema();
  await ensureAgentsSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);

  const agentRes = await queryDb(
    `SELECT a.id, a.created_by, a.name FROM public.agents a WHERE a.id = $1`,
    [id],
  );
  const agentRows = agentRes.rows as Array<Record<string, unknown>>;
  if (agentRows.length === 0) return apiError("Agent 不存在", 404, 404);
  const agent = agentRows[0];
  if (!canManageAgent(String(agent.created_by || ""), user.id, user.role)) {
    return apiError("无权管理该 Agent 的 API Key", 403, 403);
  }

  const keyRes = await queryDb(
    `SELECT id FROM public.agent_api_keys WHERE id = $1 AND agent_id = $2`,
    [keyId, id],
  );
  if ((keyRes.rows as unknown[]).length === 0) return apiError("API Key 不存在", 404, 404);

  await queryDb(
    `DELETE FROM public.agent_api_keys WHERE id = $1 AND agent_id = $2`,
    [keyId, id],
  );

  await recordAudit({
    action: AUDIT.AGENT_KEY_DELETE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "agent",
    resourceId: id,
    result: "success",
    detail: { agent_name: agent.name, key_id: keyId },
  });

  return apiSuccess({ id: keyId }, "已删除");
}