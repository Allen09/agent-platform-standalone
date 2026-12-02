/**
 * Agent 发布与对外 API（Phase 3 第4批）
 *
 * - ensureAgentsSchema: 幂等建表/索引（agents、agent_api_keys）
 * - generateApiKey / hashApiKey: 对外 API Key 生成与存储（只存 sha256 哈希）
 * - resolveApiKey: 从请求头解析 API Key 并校验（含禁用/过期）
 * - 对外端点鉴权辅助
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { queryDb, assertTablesExist } from "@/lib/db";

// ============ 常量 ============
export const API_KEY_PREFIX = "sk-agent-";
export const API_KEY_BYTES = 32; // 32+ 字节随机密钥

// ============ 类型 ============
export type AgentStatus = "draft" | "published" | "unpublished";

export interface AgentConfig {
  /** 智能体图标：emoji 或图片 data URL */
  icon?: string;
  /** 提示词：角色/语气/工作流程/工具偏好/规则 */
  prompt?: string;
  /** 是否可被其他（内置/自定义）智能体调用 */
  callable?: boolean;
  /** 已选 MCP Servers（mcp_connections.id） */
  mcp_servers?: string[];
  /** 已选内置工具：read / edit / terminal / preview */
  builtin_tools?: string[];
  input_schema?: Array<{
    name: string;
    type?: string;
    required?: boolean;
    description?: string;
    default?: unknown;
  }>;
  default_params?: Record<string, unknown>;
  sync?: boolean;
  [key: string]: unknown;
}

/** 名称上限（与创建页计数一致） */
export const AGENT_NAME_MAX = 20;
/** 提示词上限（与创建页计数一致） */
export const AGENT_PROMPT_MAX = 10000;

// ============ Schema 校验（运行时只读，不执行 DDL） ============
// 表结构由 `pnpm run db:init`（migrations/003_app_runtime_schema.sql）创建。
let schemaEnsured = false;

export async function ensureAgentsSchema(): Promise<void> {
  if (schemaEnsured) return;
  await assertTablesExist(["agents", "agent_api_keys"]);
  schemaEnsured = true;
}

// ============ Teams（多智能体协作）Schema ============
let teamsSchemaEnsured = false;

export interface TeamMemberRow {
  team_id: string;
  agent_id: string;
  role: "coordinator" | "member";
  added_at: string;
  added_by: string | null;
}

export async function ensureTeamsSchema(): Promise<void> {
  if (teamsSchemaEnsured) return;
  await ensureAgentsSchema();
  await assertTablesExist(["teams", "team_members"]);
  teamsSchemaEnsured = true;
}

/**
 * 检查 Agent 是否仍被引用：
 * 1) team_members（作为团队成员/协调者）
 * 2) 任意工作流图中的 agent_call 节点（agent_id 命中）
 * 返回引用描述列表；空数组表示可安全删除。
 */
export async function findAgentReferences(
  agentId: string,
): Promise<Array<{ kind: "team" | "workflow"; id: string; name: string }>> {
  await ensureTeamsSchema();
  const refs: Array<{ kind: "team" | "workflow"; id: string; name: string }> = [];

  const teamRes = await queryDb(
    `SELECT t.id, t.name FROM public.team_members tm
       JOIN public.teams t ON t.id = tm.team_id
      WHERE tm.agent_id = $1`,
    [agentId],
  );
  for (const row of teamRes.rows as Array<{ id: string; name: string }>) {
    refs.push({ kind: "team", id: row.id, name: row.name });
  }

  // 扫描所有工作流图中的 agent_call 节点
  const wfRes = await queryDb(
    `SELECT id, name, graph_json FROM public.workflows`,
  );
  for (const row of wfRes.rows as Array<{
    id: string;
    name: string;
    graph_json?: { nodes?: Array<{ type?: string; data?: Record<string, unknown> }> } | null;
  }>) {
    const g = row.graph_json;
    const nodes = g?.nodes;
    if (!Array.isArray(nodes)) continue;
    const hit = nodes.some(
      (n) => n?.type === "agent_call" && n.data?.agent_id === agentId,
    );
    if (hit) refs.push({ kind: "workflow", id: row.id, name: row.name });
  }

  return refs;
}

// ============ API Key 生成 & 哈希 ============

/** 生成足够随机的对外 API Key（明文仅创建时返回一次） */
export function generateApiKey(): string {
  const random = crypto.randomBytes(API_KEY_BYTES).toString("hex");
  return `${API_KEY_PREFIX}${random}`;
}

/** 仅存 sha256 哈希，禁止存明文 */
export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf-8").digest("hex");
}

/** 从 key 生成展示用前缀（如 sk-agent-abcd...） */
export function buildKeyPrefix(rawKey: string): string {
  return rawKey.length > 12 ? `${rawKey.slice(0, 12)}...` : rawKey;
}

// ============ 对外鉴权 ============

export interface ApiKeyIdentity {
  keyId: string;
  agentId: string;
  name: string | null;
  callCount: number;
}

/**
 * 从请求头解析 API Key。
 * 支持 Authorization: Bearer sk-agent-xxx 或 X-Api-Key: sk-agent-xxx 两种方式。
 */
function extractApiKey(req: NextRequest | Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth) {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m && m[1].trim().startsWith(API_KEY_PREFIX)) return m[1].trim();
  }
  const xKey = req.headers.get("x-api-key");
  if (xKey && xKey.trim().startsWith(API_KEY_PREFIX)) return xKey.trim();
  return null;
}

export interface ApiKeyVerifyResult {
  ok: boolean;
  /** ok=false 时的状态码：401（key 无效/缺失/禁用/过期） */
  status: number;
  message: string;
  /** 校验通过后的身份信息 */
  identity?: { keyId: string; agentId: string; name: string | null };
}

/**
 * 校验对外 API Key（sha256 比对）。
 * 同时校验 enabled=true 且未过期。
 */
export async function verifyApiKey(req: NextRequest | Request): Promise<ApiKeyVerifyResult> {
  await ensureAgentsSchema();
  const rawKey = extractApiKey(req);
  if (!rawKey) {
    return { ok: false, status: 401, message: "缺少或无效的 API Key" };
  }

  const hash = hashApiKey(rawKey);
  const res = await queryDb(
    `SELECT id, agent_id, name, enabled, expires_at
     FROM public.agent_api_keys WHERE key_hash = $1 LIMIT 1`,
    [hash],
  );
  const rows = res.rows as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    return { ok: false, status: 401, message: "API Key 无效" };
  }
  const row = rows[0];
  if (!row.enabled) {
    return { ok: false, status: 401, message: "API Key 已被禁用" };
  }
  if (row.expires_at) {
    const exp = new Date(row.expires_at as string).getTime();
    if (exp <= Date.now()) {
      return { ok: false, status: 401, message: "API Key 已过期" };
    }
  }

  return {
    ok: true,
    status: 200,
    message: "ok",
    identity: {
      keyId: String(row.id),
      agentId: String(row.agent_id),
      name: row.name ? String(row.name) : null,
    },
  };
}

/** 记录一次成功调用（call_count+1, last_used_at） */
export async function bumpApiKeyUsage(keyId: string): Promise<void> {
  try {
    await queryDb(
      `UPDATE public.agent_api_keys
       SET call_count = call_count + 1, last_used_at = NOW()
       WHERE id = $1`,
      [keyId],
    );
  } catch (e) {
    console.warn(
      "[agents] bumpApiKeyUsage failed:",
      e instanceof Error ? e.message : String(e),
    );
  }
}

// ============ 归属校验 ============

export interface ManageRule {
  allowed: boolean;
}

/**
 * 判断当前用户能否管理该 Agent。
 * admin 全部；member 仅能管理自己创建的；viewer 不可写（middleware 已拦截）。
 */
export function canManageAgent(
  agentCreatedBy: string | null,
  currentUserId: string,
  currentUserRole: string,
): boolean {
  if (currentUserRole === "admin") return true;
  if (currentUserRole === "member") {
    return agentCreatedBy === currentUserId;
  }
  return false;
}

// ============ 版本图解析 ============

/**
 * 获取执行 Agent 时对应的工作流图（GraphData）。
 *
 * 发布版本锁定策略：
 *   优先取 agents.published_version 对应的正式版本 graph_json（发布时锁定）；
 *   若取不到（版本被删或未发布），回退到 workflows 当前 graph_json。
 */
export async function resolveWorkflowGraph(
  workflowId: string,
  publishedVersion: number | null,
): Promise<{ graph: unknown; source: "locked" | "current" | "missing" }> {
  if (publishedVersion != null) {
    const verRes = await queryDb(
      `SELECT graph_json FROM public.workflow_versions
       WHERE workflow_id = $1 AND version = $2 AND is_draft = false
       LIMIT 1`,
      [workflowId, publishedVersion],
    );
    const verRows = verRes.rows as Array<Record<string, unknown>>;
    if (verRows.length > 0 && verRows[0].graph_json) {
      return { graph: verRows[0].graph_json, source: "locked" };
    }
  }

  const wfRes = await queryDb(
    `SELECT graph_json FROM public.workflows WHERE id = $1 LIMIT 1`,
    [workflowId],
  );
  const wfRows = wfRes.rows as Array<Record<string, unknown>>;
  if (wfRows.length === 0 || !wfRows[0].graph_json) {
    return { graph: null, source: "missing" };
  }
  return { graph: wfRows[0].graph_json, source: "current" };
}