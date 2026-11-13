import { NextRequest } from "next/server";
import { queryDb, apiSuccess, apiError } from "@/lib/db";
import {
  ensureAgentsSchema,
  verifyApiKey,
  bumpApiKeyUsage,
  resolveWorkflowGraph,
} from "@/lib/agents";
import { AUDIT, recordAudit } from "@/lib/audit";
import { actorFromUser, runCanvasWorkflow } from "@/app/api/v1/workflows/canvas-runner";
import type { GraphData } from "@/app/api/v1/workflows/engine";

export const runtime = "nodejs";

// 默认请求体上限 2MB
const MAX_BODY_BYTES = 2 * 1024 * 1024;
// 默认同步执行超时 90s
const DEFAULT_TIMEOUT_MS = 90_000;

interface InputField {
  name: string;
  type?: string;
  required?: boolean;
  default?: unknown;
}

/**
 * 按 agent.config.input_schema 对入参做基本校验。
 * 返回 null 表示通过；返回字符串为错误信息（含缺失/类型不符字段）。
 */
function validateInputs(inputSchema: InputField[] | undefined, body: Record<string, unknown>): string | null {
  if (!Array.isArray(inputSchema) || inputSchema.length === 0) return null;
  for (const field of inputSchema) {
    const name = field.name;
    const hasValue = body[name] !== undefined && body[name] !== null && body[name] !== "";
    if (field.required && !hasValue) {
      return `缺少必填参数「${name}」`;
    }
    if (!hasValue) continue;
    if (field.type && field.type !== "object" && field.type !== "array") {
      const actual = Array.isArray(body[name]) ? "array" : typeof body[name];
      const allowed = field.type;
      if (actual !== allowed) {
        return `参数「${name}」类型应为 ${allowed}，实际为 ${actual}`;
      }
    }
  }
  return null;
}

// POST /api/v1/external/agents/{agentId}/invoke - 对外调用（API Key 鉴权）
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ agentId: string }> },
) {
  const { agentId } = await ctx.params;

  // ===== 1. API Key 鉴权（不信任平台 cookie） =====
  await ensureAgentsSchema();
  const verify = await verifyApiKey(req);
  if (!verify.ok) {
    await recordAudit({
      action: AUDIT.AGENT_EXTERNAL_INVOKE,
      actor: { id: verify.identity?.keyId ?? "unknown", role: "external" },
      request: req,
      resourceType: "agent",
      resourceId: agentId,
      result: "failure",
      errorMsg: verify.message,
      detail: { stage: "auth" },
    });
    return apiError(verify.message, 401, verify.status);
  }

  // ===== 2. Agent 必须存在且已发布 =====
  const agentRes = await queryDb(
    `SELECT a.id, a.name, a.status, a.workflow_id, a.published_version, a.config
     FROM public.agents a WHERE a.id = $1`,
    [agentId],
  );
  const agentRows = agentRes.rows as Array<Record<string, unknown>>;
  if (agentRows.length === 0) {
    return apiError("Agent 不存在或未发布", 404, 404);
  }
  const agent = agentRows[0];
  if (agent.status !== "published") {
    return apiError("Agent 未发布，无法调用", 404, 404);
  }

  const config = (agent.config as Record<string, unknown>) || {};
  const inputSchema = config.input_schema as InputField[] | undefined;

  // ===== 3. 请求体大小限制 + 解析 =====
  const contentLength = Number(req.headers.get("content-length") || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return apiError(`请求体过大（上限 ${MAX_BODY_BYTES} 字节）`, 413, 413);
  }
  let body: Record<string, unknown> = {};
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_BYTES) {
      return apiError(`请求体过大（上限 ${MAX_BODY_BYTES} 字节）`, 413, 413);
    }
    if (text) {
      body = JSON.parse(text);
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return apiError("请求体应为 JSON 对象", 400, 400);
      }
    }
  } catch {
    return apiError("请求体不是合法的 JSON", 400, 400);
  }

  // ===== 4. 入参校验 =====
  const validateMsg = validateInputs(inputSchema, body);
  if (validateMsg) {
    await recordAudit({
      action: AUDIT.AGENT_EXTERNAL_INVOKE,
      actor: { id: verify.identity!.keyId, role: "external" },
      request: req,
      resourceType: "agent",
      resourceId: agentId,
      result: "failure",
      errorMsg: validateMsg,
      detail: { stage: "input_validation" },
    });
    return apiError(validateMsg, 400, 400);
  }

  // ===== 5. 解析发布时锁定的工作流图并执行 =====
  const workflowId = String(agent.workflow_id);
  const publishedVersion = agent.published_version != null ? Number(agent.published_version) : null;
  const { graph, source } = await resolveWorkflowGraph(workflowId, publishedVersion);
  if (graph == null) {
    return apiError("Agent 绑定的工作流图缺失", 500, 500);
  }

  const timeoutMs = typeof config.timeout_ms === "number" && config.timeout_ms > 0
    ? Math.min(config.timeout_ms, DEFAULT_TIMEOUT_MS)
    : DEFAULT_TIMEOUT_MS;

  try {
    const ownerRes = await queryDb<{ owner_id: string | null }>(
      `SELECT owner_id FROM workflows WHERE id = $1 LIMIT 1`,
      [workflowId],
    );
    const runActor = await actorFromUser(ownerRes.rows[0]?.owner_id ?? null, {
      id: "system:external",
      role: "member",
    });

    const result = await Promise.race([
      runCanvasWorkflow({
        workflowId,
        graph: graph as GraphData,
        triggerInput: body,
        actor: runActor,
        detached: false,
      }).then((r) => {
        if (!r.ok) {
          throw new Error(
            r.issues.length > 0
              ? `画布导出未通过内核准入：${r.issues.map((i) => i.message).join("；")}`
              : (r.errorMessage ?? "场景启动被策略拒绝"),
          );
        }
        return {
          runId: r.runId ?? "",
          status:
            r.status === "failed"
              ? "failed"
              : r.status === "waiting_human"
                ? "waiting_human"
                : "success",
          finalOutput: r.finalOutput,
          errorMessage: r.errorMessage,
        };
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("执行超时")), timeoutMs),
      ),
    ]);

    // 记录调用量
    await bumpApiKeyUsage(verify.identity!.keyId);

    await recordAudit({
      action: AUDIT.AGENT_EXTERNAL_INVOKE,
      actor: { id: verify.identity!.keyId, role: "external" },
      request: req,
      resourceType: "agent",
      resourceId: agentId,
      result: result.status === "success" ? "success" : "failure",
      detail: {
        run_id: result.runId,
        status: result.status,
        graph_source: source,
        version: publishedVersion,
        // 不记录完整 body，避免敏感输入（密钥等）落库
        input_keys: Object.keys(body),
      },
      errorMsg: result.status === "failed" ? (result.errorMessage || "工作流执行失败") : null,
    });

    if (result.status === "failed") {
      return apiSuccess({
        agent_id: agentId,
        run_id: result.runId,
        status: result.status,
        output: null,
        error: result.errorMessage || "工作流执行失败",
      });
    }

    return apiSuccess({
      agent_id: agentId,
      run_id: result.runId,
      status: result.status,
      output: result.finalOutput,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "执行失败";
    await bumpApiKeyUsage(verify.identity!.keyId).catch(() => undefined);
    await recordAudit({
      action: AUDIT.AGENT_EXTERNAL_INVOKE,
      actor: { id: verify.identity!.keyId, role: "external" },
      request: req,
      resourceType: "agent",
      resourceId: agentId,
      result: "failure",
      errorMsg: msg,
      detail: { stage: "execute" },
    });
    // 不泄露内部堆栈
    return apiError(msg === "执行超时" ? "Agent 执行超时" : "Agent 执行失败", 500, 500);
  }
}