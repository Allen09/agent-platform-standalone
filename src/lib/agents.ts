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
import { queryDb } from "@/lib/db";

// ============ 常量 ============
export const API_KEY_PREFIX = "sk-agent-";
export const API_KEY_BYTES = 32; // 32+ 字节随机密钥

// ============ 类型 ============
export type AgentStatus = "draft" | "published" | "unpublished";

export interface AgentConfig {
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

// ============ Schema 保障 ============
let schemaEnsured = false;

export async function ensureAgentsSchema(): Promise<void> {
  if (schemaEnsured) return;
  try {
    await queryDb(`
      CREATE TABLE IF NOT EXISTS public.agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        workflow_id TEXT NOT NULL REFERENCES public.workflows(id) ON DELETE RESTRICT,
        status TEXT NOT NULL DEFAULT 'draft',
        config JSONB NOT NULL DEFAULT '{}'::jsonb,
        published_version INTEGER,
        created_by TEXT,
        updated_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        published_at TIMESTAMPTZ
      )
    `);

    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_agents_status ON public.agents(status)`,
    );
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_agents_workflow ON public.agents(workflow_id)`,
    );
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_agents_created_by ON public.agents(created_by)`,
    );

    await queryDb(`
      CREATE TABLE IF NOT EXISTS public.agent_api_keys (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES public.agents(id) ON DELETE CASCADE,
        name TEXT,
        key_prefix TEXT,
        key_hash TEXT,
        enabled BOOLEAN NOT NULL DEFAULT true,
        expires_at TIMESTAMPTZ,
        call_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TIMESTAMPTZ,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_agent_api_keys_agent ON public.agent_api_keys(agent_id)`,
    );
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_agent_api_keys_hash ON public.agent_api_keys(key_hash)`,
    );

    schemaEnsured = true;
  } catch (e) {
    // 由 ensureAgentsSchema 捕获，日志不阻断
    console.warn(
      "[agents] ensureAgentsSchema warning:",
      e instanceof Error ? e.message : String(e),
    );
  }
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