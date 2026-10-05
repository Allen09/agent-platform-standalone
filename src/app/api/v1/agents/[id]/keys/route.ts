import { NextRequest } from "next/server";
import { getCurrentUser, ensureAuthSchema } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import {
  ensureAgentsSchema,
  canManageAgent,
  generateApiKey,
  hashApiKey,
  buildKeyPrefix,
} from "@/lib/agents";

export const runtime = "nodejs";

async function loadAgentForManage(id: string, userId: string, userRole: string) {
  await ensureAgentsSchema();
  const res = await queryDb(
    `SELECT a.id, a.name, a.created_by FROM public.agents a WHERE a.id = $1`,
    [id],
  );
  const rows = res.rows as Array<Record<string, unknown>>;
  if (rows.length === 0) return { error: apiError("Agent 不存在", 404, 404) };
  const agent = rows[0];
  if (!canManageAgent(String(agent.created_by || ""), userId, userRole)) {
    return { error: apiError("无权管理该 Agent 的 API Key", 403, 403) };
  }
  return { agent };
}

// GET /api/v1/agents/{id}/keys - 列出（不含明文）
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const { id } = await ctx.params;

  const { error } = await loadAgentForManage(id, user.id, user.role);
  if (error) return error;

  const res = await queryDb(
    `SELECT id, name, key_prefix, enabled, expires_at, call_count, last_used_at, created_at
     FROM public.agent_api_keys WHERE agent_id = $1 ORDER BY created_at DESC`,
    [id],
  );
  const keys = (res.rows as Record<string, unknown>[]).map((k) => ({
    id: k.id,
    name: k.name || "",
    key_prefix: k.key_prefix,
    enabled: Boolean(k.enabled),
    expires_at: k.expires_at,
    call_count: Number(k.call_count) || 0,
    last_used_at: k.last_used_at,
    created_at: k.created_at,
  }));

  return apiSuccess(keys);
}

// POST /api/v1/agents/{id}/keys - 创建 Key（明文仅此一次返回）
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  await ensureAuthSchema();
  await ensureAgentsSchema();
  const user = await getCurrentUser(req);
  if (!user) return apiError("未登录", 401, 401);
  const { id } = await ctx.params;

  const { error, agent } = await loadAgentForManage(id, user.id, user.role);
  if (error) return error;

  let name = "";
  let expiresAt: string | null = null;
  try {
    const body = await req.json().catch(() => ({}));
    if (body && typeof body.name === "string") name = body.name.trim();
    if (body && typeof body.expires_at === "string" && body.expires_at) {
      expiresAt = body.expires_at;
    }
  } catch {
    /* 忽略 */
  }
  if (expiresAt) {
    const t = new Date(expiresAt).getTime();
    if (isNaN(t) || t <= Date.now()) {
      return apiError("有效期必须晚于当前时间", 400, 400);
    }
  }

  const rawKey = generateApiKey();
  const keyId = `ak-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;

  await queryDb(
    `INSERT INTO public.agent_api_keys
       (id, agent_id, name, key_prefix, key_hash, enabled, expires_at, created_by)
     VALUES ($1, $2, $3, $4, $5, true, $6, $7)`,
    [keyId, id, name || null, buildKeyPrefix(rawKey), hashApiKey(rawKey), expiresAt, user.id],
  );

  await recordAudit({
    action: AUDIT.AGENT_KEY_CREATE,
    actor: { id: user.id, email: user.email, role: user.role },
    request: req,
    resourceType: "agent",
    resourceId: id,
    result: "success",
    detail: { agent_name: agent?.name, key_id: keyId, expires_at: expiresAt },
  });

  // 明文仅显示一次
  return apiSuccess({
    id: keyId,
    key: rawKey,
    name,
    key_prefix: buildKeyPrefix(rawKey),
    expires_at: expiresAt,
    hint: "请立即保存，明文仅此一次显示",
  }, "创建成功");
}