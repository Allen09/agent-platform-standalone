import { NextRequest } from "next/server";
import { ensureAuthSchema, getCurrentUser, requireRole } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { apiError, apiSuccess, queryDb } from "@/lib/db";
import { ensureTeamsSchema } from "@/lib/agents";
import { startWorkflowRun, type GraphData } from "../../../workflows/engine";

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

  const result = await startWorkflowRun(team.coordinator_workflow_id, graph, triggerInput, {
    teamId: team.id,
    runKind: "team",
    actorUserId: user.id,
  });

  await recordAudit({
    action: AUDIT.TEAM_RUN,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "team_run",
    resourceId: result.runId,
    result: result.status === "running" ? "success" : "failure",
    detail: {
      team_id: team.id,
      team_name: team.name,
      workflow_id: team.coordinator_workflow_id,
      trigger_input: triggerInput,
    },
    errorMsg: result.status === "failed" ? result.errorMessage : null,
  });

  return apiSuccess(
    {
      run_id: result.runId,
      team_id: team.id,
      workflow_id: team.coordinator_workflow_id,
      status: result.status,
      started_at: result.startedAt.toISOString(),
      error_message: result.status === "failed" ? result.errorMessage : undefined,
    },
    result.status === "running" ? "团队协作运行已开始" : "运行失败",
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
    `SELECT r.id, r.workflow_id, r.status, r.trigger_input, r.final_output, r.error_message,
            r.started_at, r.finished_at, r.duration_ms, r.run_kind, r.root_run_id,
            r.parallel_count, r.total_branch_count, r.subgraph_count
       FROM public.workflow_runs r
      WHERE r.team_id = $1
      ORDER BY r.started_at DESC
      LIMIT $2`,
    [id, limit],
  );
  return apiSuccess(res.rows);
}
