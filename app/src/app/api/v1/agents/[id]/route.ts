import { NextRequest } from "next/server";
import { getCurrentUser, ensureAuthSchema } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureAgentsSchema, canManageAgent, findAgentReferences, AGENT_NAME_MAX, AGENT_PROMPT_MAX } from "@/lib/agents";

export const runtime = "nodejs";

async function loadAgent(id: string) {
  await ensureAgentsSchema();
  const res = await queryDb(
    `SELECT a.id, a.name, a.description, a.workflow_id, a.status, a.config,
            a.published_version, a.created_by, a.updated_by, a.created_at, a.updated_at, a.published_at,
            w.name AS workflow_name
     FROM public.agents a
     LEFT JOIN public.workflows w ON w.id = a.workflow_id
     WHERE a.id = $1`,
    [id],
  );
  const rows = res.rows as Array<Record<string, unknown>>;
  return rows.length > 0 ? rows[0] : null;
}

// GET /api/v1/agents/{id} - 详情（含 keys 列表，只含前缀/状态/用量，不含明文）
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const { id } = await ctx.params;

  const agent = await loadAgent(id);
  if (!agent) return apiError("Agent 不存在", 404, 404);

  const keysRes = await queryDb(
    `SELECT id, name, key_prefix, enabled, expires_at, call_count, last_used_at, created_at
     FROM public.agent_api_keys WHERE agent_id = $1 ORDER BY created_at DESC`,
    [id],
  );
  const keys = (keysRes.rows as Record<string, unknown>[]).map((k) => ({
    id: k.id,
    name: k.name || "",
    key_prefix: k.key_prefix,
    enabled: Boolean(k.enabled),
    expires_at: k.expires_at,
    call_count: Number(k.call_count) || 0,
    last_used_at: k.last_used_at,
    created_at: k.created_at,
  }));

  return apiSuccess({
    id: agent.id,
    name: agent.name,
    description: agent.description || "",
    workflow_id: agent.workflow_id,
    workflow_name: agent.workflow_name || "",
    status: agent.status,
    config: agent.config,
    published_version: agent.published_version,
    created_by: agent.created_by,
    created_at: agent.created_at,
    updated_at: agent.updated_at,
    published_at: agent.published_at,
    keys,
  });
}

// PATCH /api/v1/agents/{id} - 更新名称/描述/config
export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  await ensureAgentsSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const { id } = await ctx.params;

  const agent = await loadAgent(id);
  if (!agent) return apiError("Agent 不存在", 404, 404);

  if (!canManageAgent(String(agent.created_by || ""), user.id, user.role)) {
    return apiError("无权修改该 Agent", 403, 403);
  }

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    return apiError("参数错误", 400, 400);
  }

  const next: {
    name?: string;
    description?: string;
    workflow_id?: string | null;
    config?: Record<string, unknown>;
  } = {};
  if (typeof body.name === "string" && body.name.trim()) {
    const name = body.name.trim();
    if (name.length > AGENT_NAME_MAX) return apiError(`名称不能超过 ${AGENT_NAME_MAX} 个字符`, 400, 400);
    next.name = name;
  }
  if (typeof body.description === "string") next.description = body.description;
  if (body.workflow_id === null) next.workflow_id = null;
  else if (typeof body.workflow_id === "string") next.workflow_id = body.workflow_id.trim() || null;
  if (body.config && typeof body.config === "object") {
    const config = body.config as Record<string, unknown>;
    const prompt = typeof config.prompt === "string" ? config.prompt : "";
    if (prompt.length > AGENT_PROMPT_MAX) {
      return apiError(`提示词不能超过 ${AGENT_PROMPT_MAX} 个字符`, 400, 400);
    }
    next.config = config;
  }

  // 校验工作流存在（若变更）
  if (next.workflow_id) {
    const wf = await queryDb("SELECT id FROM public.workflows WHERE id = $1", [next.workflow_id]);
    if ((wf.rows as unknown[]).length === 0) {
      return apiError("绑定的工作流不存在", 400, 400);
    }
  }

  const sets: string[] = [];
  const params: unknown[] = [];
  let idx = 1;
  if (next.name !== undefined) {
    sets.push(`name = $${idx++}`);
    params.push(next.name);
  }
  if (next.description !== undefined) {
    sets.push(`description = $${idx++}`);
    params.push(next.description);
  }
  if (next.workflow_id !== undefined) {
    sets.push(`workflow_id = $${idx++}`);
    params.push(next.workflow_id);
  }
  if (next.config !== undefined) {
    sets.push(`config = $${idx++}::jsonb`);
    params.push(JSON.stringify(next.config));
  }
  if (sets.length === 0) return apiError("没有可更新的字段", 400, 400);
  sets.push(`updated_by = $${idx++}`);
  params.push(user.id);
  sets.push(`updated_at = NOW()`);
  params.push(id);

  try {
    await queryDb(
      `UPDATE public.agents SET ${sets.join(", ")} WHERE id = $${idx}`,
      params,
    );
  } catch (e) {
    return apiError(e instanceof Error ? e.message : "更新失败", 400, 400);
  }

  await recordAudit({
    action: AUDIT.AGENT_UPDATE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "agent",
    resourceId: id,
    result: "success",
    detail: { fields: Object.keys(next) },
  });

  const updated = await loadAgent(id);
  return apiSuccess(updated);
}

// DELETE /api/v1/agents/{id} - 删除 Agent（被团队成员或 agent_call 引用时 409）
export async function DELETE(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const { id } = await ctx.params;

  const agent = await loadAgent(id);
  if (!agent) return apiError("Agent 不存在", 404, 404);

  if (!canManageAgent(String(agent.created_by || ""), user.id, user.role)) {
    return apiError("无权删除该 Agent", 403, 403);
  }

  // 引用保护：team_members 或任意工作流 agent_call 节点
  const refs = await findAgentReferences(id);
  if (refs.length > 0) {
    const teams = refs.filter((r) => r.kind === "team").map((r) => r.name);
    const workflows = refs.filter((r) => r.kind === "workflow").map((r) => r.name);
    return apiError(
      `Agent 仍被引用，无法删除（团队: ${teams.join("、") || "无"}；工作流: ${workflows.join("、") || "无"}），请先解除引用`,
      409,
      409,
    );
  }

  await queryDb("DELETE FROM public.agents WHERE id = $1", [id]);

  await recordAudit({
    action: AUDIT.AGENT_DELETE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "agent",
    resourceId: id,
    result: "success",
  });

  return apiSuccess({ ok: true });
}