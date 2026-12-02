import { NextRequest } from "next/server";
import { getCurrentUser, requireRole, ensureAuthSchema } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import { ensureAgentsSchema, AGENT_NAME_MAX, AGENT_PROMPT_MAX } from "@/lib/agents";

export const runtime = "nodejs";

function genId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

// GET /api/v1/agents - Agent 列表（含状态、绑定 workflow、key 数量）
export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  await ensureAgentsSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);

  const { searchParams } = new URL(req.url);
  const status = searchParams.get("status");
  const keyword = searchParams.get("keyword");
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const pageSize = Math.min(100, Number(searchParams.get("page_size")) || 50);

  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = 1;
  if (status) {
    conditions.push(`a.status = $${idx++}`);
    params.push(status);
  }
  if (keyword) {
    conditions.push(`(a.name ILIKE $${idx} OR a.id ILIKE $${idx})`);
    params.push(`%${keyword}%`);
    idx++;
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const countRes = await queryDb(
    `SELECT COUNT(*)::int AS total FROM public.agents a ${where}`,
    params,
  );
  const total = (countRes.rows as Array<{ total: number }>)[0]?.total || 0;

  const offset = (page - 1) * pageSize;
  const rowsRes = await queryDb(
    `SELECT a.id, a.name, a.description, a.workflow_id, a.status, a.config,
            a.published_version, a.created_by, a.updated_by, a.created_at, a.updated_at, a.published_at,
            w.name AS workflow_name,
            (SELECT COUNT(*)::int FROM public.agent_api_keys k WHERE k.agent_id = a.id) AS key_count
     FROM public.agents a
     LEFT JOIN public.workflows w ON w.id = a.workflow_id
     ${where}
     ORDER BY a.updated_at DESC
     LIMIT $${idx} OFFSET $${idx + 1}`,
    [...params, pageSize, offset],
  );

  const list = (rowsRes.rows as Record<string, unknown>[]).map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description || "",
    workflow_id: r.workflow_id,
    workflow_name: r.workflow_name || "",
    status: r.status,
    config: r.config,
    published_version: r.published_version,
    created_by: r.created_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
    published_at: r.published_at,
    key_count: Number(r.key_count) || 0,
  }));

  return apiSuccess({ list, total, page, page_size: pageSize });
}

// POST /api/v1/agents - 创建 Agent
export async function POST(req: NextRequest) {
  await ensureAuthSchema();
  await ensureAgentsSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const err = requireRole(user, "member");
  if (err) return err;

  let name: string, workflow_id: string | null = null;
  let description = "";
  let config: Record<string, unknown> = {};
  try {
    const body = await req.json();
    name = String(body.name || "").trim();
    const rawWorkflowId = String(body.workflow_id || "").trim();
    workflow_id = rawWorkflowId || null;
    if (body.description) description = String(body.description).trim();
    if (body.config && typeof body.config === "object") config = body.config;
  } catch {
    return apiError("参数错误", 400, 400);
  }

  if (!name) return apiError("名称不能为空", 400, 400);
  if (name.length > AGENT_NAME_MAX) return apiError(`名称不能超过 ${AGENT_NAME_MAX} 个字符`, 400, 400);
  const prompt = typeof config.prompt === "string" ? config.prompt : "";
  if (prompt.length > AGENT_PROMPT_MAX) {
    return apiError(`提示词不能超过 ${AGENT_PROMPT_MAX} 个字符`, 400, 400);
  }

  // 校验工作流存在（可选绑定）
  if (workflow_id) {
    const wfRes = await queryDb("SELECT id FROM public.workflows WHERE id = $1", [workflow_id]);
    if ((wfRes.rows as unknown[]).length === 0) {
      return apiError("绑定的工作流不存在", 400, 400);
    }
  }

  const id = genId("agent");
  try {
    await queryDb(
      `INSERT INTO public.agents (id, name, description, workflow_id, status, config, created_by, updated_by)
       VALUES ($1, $2, $3, $4, 'draft', $5::jsonb, $6, $6)`,
      [id, name, description, workflow_id, JSON.stringify(config), user.id],
    );
  } catch (e) {
    return apiError(e instanceof Error ? e.message : "创建失败", 400, 400);
  }

  await recordAudit({
    action: AUDIT.AGENT_CREATE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "agent",
    resourceId: id,
    result: "success",
    detail: { name, workflow_id },
  });

  return apiSuccess({
    id,
    name,
    description,
    workflow_id,
    status: "draft",
    config,
    key_count: 0,
  }, "创建成功");
}