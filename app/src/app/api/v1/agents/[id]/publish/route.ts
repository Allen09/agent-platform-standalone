import { NextRequest } from "next/server";
import { getCurrentUser, ensureAuthSchema } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureAgentsSchema, canManageAgent, resolveWorkflowGraph } from "@/lib/agents";
import { validateGraph } from "@/app/api/v1/workflows/engine";
import type { GraphData } from "@/app/api/v1/workflows/engine";
import { requireQualityGate, toErrorResponse } from "@/kernel";
import { tenantOf } from "@/lib/kernel-console";

export const runtime = "nodejs";

// POST /api/v1/agents/{id}/publish - 发布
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
    `SELECT a.id, a.name, a.workflow_id, a.status, a.created_by, a.published_version
     FROM public.agents a WHERE a.id = $1`,
    [id],
  );
  const agentRows = agentRes.rows as Array<Record<string, unknown>>;
  if (agentRows.length === 0) return apiError("Agent 不存在", 404, 404);
  const agent = agentRows[0];

  if (!canManageAgent(String(agent.created_by || ""), user.id, user.role)) {
    return apiError("无权发布该 Agent", 403, 403);
  }

  // 可选的指定版本号
  let requestedVersion: number | null = null;
  let qualityOverrideReason: string | null = null;
  try {
    const body = await req.json().catch(() => ({}));
    if (body && typeof body.version === "number") requestedVersion = body.version;
    if (body && typeof body.quality_override_reason === "string") {
      qualityOverrideReason = body.quality_override_reason;
    }
  } catch {
    /* 忽略 */
  }

  // 1. 校验 workflow 存在
  if (!agent.workflow_id) {
    return apiError("该智能体未绑定工作流，无法发布为对外 API（可直接在对话中选择使用）", 400, 400);
  }
  const workflowId = String(agent.workflow_id);
  const wfRes = await queryDb(
    "SELECT id, current_version, graph_json FROM public.workflows WHERE id = $1",
    [workflowId],
  );
  const wfRows = wfRes.rows as Array<Record<string, unknown>>;
  if (wfRows.length === 0) return apiError("绑定的工作流不存在", 400, 400);
  const wf = wfRows[0];

  // 2. 确定发布版本：指定版本 > 档案中已锁定版本 > 工作流当前版本
  let version: number | null = requestedVersion;
  if (version == null) {
    version =
      agent.published_version != null
        ? Number(agent.published_version)
        : wf.current_version != null
          ? Number(wf.current_version)
          : null;
  }

  // 3. 取发布图并校验有效性
  const { graph, source } = await resolveWorkflowGraph(workflowId, version);
  if (source === "missing" || graph == null) {
    return apiError("工作流图缺失，无法发布", 400, 400);
  }
  const errors = validateGraph(graph as GraphData);
  if (errors.length > 0) {
    return apiError(`工作流图无效：${errors.join("；")}`, 400, 400);
  }

  // 发布质量闸门：P0 失败阻断；豁免仅管理员且必须写原因
  if (qualityOverrideReason && user.role !== "admin") {
    return apiError("只有管理员可以豁免质量闸门", 403, 403);
  }
  try {
    await requireQualityGate({
      tenantId: tenantOf(user),
      targetType: "agent",
      targetKey: id,
      candidateVersion: version === null ? null : String(version),
      actor: { id: user.id, role: user.role },
      overrideReason: qualityOverrideReason,
    });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }

  const now = new Date();
  await queryDb(
    `UPDATE public.agents
     SET status = 'published', published_version = $2, published_at = $3, updated_at = NOW(), updated_by = $4
     WHERE id = $1`,
    [id, version, now, user.id],
  );

  await recordAudit({
    action: AUDIT.AGENT_PUBLISH,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "agent",
    resourceId: id,
    result: "success",
    detail: { name: agent.name, workflow_id: workflowId, version, graph_source: source },
  });

  return apiSuccess({
    id,
    status: "published",
    version,
    published_at: now,
    graph_source: source,
  }, "发布成功");
}