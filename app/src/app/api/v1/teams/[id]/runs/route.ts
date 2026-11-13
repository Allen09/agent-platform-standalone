import { NextRequest } from "next/server";
import { ensureAuthSchema, getCurrentUser, requireRole } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { apiError, apiSuccess, queryDb } from "@/lib/db";
import { ensureTeamsSchema } from "@/lib/agents";
import { runCanvasWorkflow } from "../../../workflows/canvas-runner";
import type { GraphData } from "../../../workflows/engine";

export const runtime = "nodejs";

interface GraphLike {
  nodes?: unknown[];
}

// POST /api/v1/teams/[id]/runs —— 发起一次团队协作运行（member+）
// body: { input: {...} }
// 以团队 coordinator_workflow_id 作为顶层协作工作流，run_kind='team'，team_id 落运行记录。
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
  const teamRes = await queryDb(
    `SELECT id, name, coordinator_workflow_id,
            (SELECT COUNT(*)::int FROM public.team_members WHERE team_id = $1) AS member_count
       FROM public.teams WHERE id = $1`,
    [id],
  );
  if (teamRes.rows.length === 0) return apiError("团队不存在", 404, 404);
  const team = teamRes.rows[0] as {
    id: string;
    name: string;
    coordinator_workflow_id: string | null;
    member_count: number;
  };

  if (!team.coordinator_workflow_id) {
    return apiError("团队尚未设置协调工作流，无法发起协作运行", 400, 400);
  }
  if (team.member_count < 1) {
    return apiError("团队至少需要 1 个成员 Agent", 400, 400);
  }

  const body = await req.json().catch(() => ({}));
  const triggerInput = (body.input ?? body.inputs ?? {}) as Record<string, unknown>;

  const wfRes = await queryDb(
    "SELECT id, graph_json FROM public.workflows WHERE id = $1",
    [team.coordinator_workflow_id],
  );
  if (wfRes.rows.length === 0) return apiError("协调工作流不存在", 404, 404);
  const wf = wfRes.rows[0] as { graph_json: GraphData };
  const graph = wf.graph_json;
  if (!graph || !Array.isArray((graph as GraphLike).nodes) || (graph as GraphLike).nodes!.length === 0) {
    return apiError("协调工作流为空，无法执行", 400, 400);
  }

  const result = await runCanvasWorkflow({
    workflowId: team.coordinator_workflow_id,
    graph,
    triggerInput,
    actor: {
      id: user.id,
      role: user.role,
      teamId: team.id,
      tenantId: user.tenant_id,
      email: user.email,
    },
    detached: true,
  });

  if (!result.ok) {
    return apiError(
      `画布导出未通过内核准入：${result.issues.map((i) => i.message).join("；")}`,
      400,
      400,
    );
  }

  await recordAudit({
    action: AUDIT.TEAM_RUN,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "team_run",
    resourceId: result.runId ?? team.coordinator_workflow_id,
    result: result.status === "failed" ? "failure" : "success",
    detail: {
      team_id: team.id,
      team_name: team.name,
      workflow_id: team.coordinator_workflow_id,
      trigger_input: triggerInput,
      instance_id: result.instanceId,
      manifest_checksum: result.manifestChecksum,
    },
    errorMsg: result.status === "failed" ? result.errorMessage : null,
  });

  return apiSuccess(
    {
      run_id: result.runId,
      instance_id: result.instanceId,
      team_id: team.id,
      workflow_id: team.coordinator_workflow_id,
      status: result.status,
      started_at: new Date().toISOString(),
      error_message: result.errorMessage,
    },
    "团队协作运行已开始",
  );
}

// GET /api/v1/teams/[id]/runs —— 团队协作运行历史（登录即可）
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  await ensureTeamsSchema();

  const { id } = await params;
  const url = new URL(req.url);
  const limit = Math.min(Number(url.searchParams.get("limit") ?? "50"), 200);

  const res = await queryDb(
    `SELECT c.run_id AS id, c.workflow_id, c.status, NULL::jsonb AS trigger_input, NULL::jsonb AS final_output,
            c.error_message, c.started_at, c.finished_at,
            CASE WHEN c.finished_at IS NULL THEN NULL
                 ELSE (EXTRACT(EPOCH FROM (c.finished_at - c.started_at)) * 1000)::int END AS duration_ms,
            'team' AS run_kind, c.run_id AS root_run_id,
            NULL::int AS parallel_count, NULL::int AS total_branch_count, NULL::int AS subgraph_count
       FROM public.scn_canvas_workflow_runs c
       JOIN public.teams t ON t.coordinator_workflow_id = c.workflow_id AND t.id = $1
      WHERE c.tenant_id = $2
      ORDER BY c.started_at DESC
      LIMIT $3`,
    [id, user.tenant_id ?? user.team_id ?? 't-default', limit],
  ).catch(() => ({ rows: [] }));
  return apiSuccess(res.rows);
}
