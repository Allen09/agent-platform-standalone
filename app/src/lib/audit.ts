/**
 * 统一审计日志模块（Phase 3 - Audit Logs）
 *
 * - ensureAuditSchema: 幂等建表/索引
 * - recordAudit: 统一写审计日志，内部永不抛出，不阻断主业务
 * - sanitizeAuditDetail: 敏感字段脱敏（password / api_key / secret / token 等）
 */
import { randomUUID } from "crypto";
import { queryDb, assertTablesExist } from "@/lib/db";

export type AuditResult = "success" | "failure";

export interface AuditActor {
  id: string;
  email?: string | null;
  role?: string | null;
}

export interface AuditInput {
  action: AuditAction;
  actor?: AuditActor | null;
  request?: Request | null;
  resourceType?: string;
  resourceId?: string | null;
  result?: AuditResult;
  /** 任意可序列化数据，写入前会自动脱敏 */
  detail?: unknown;
  errorMsg?: string | null;
}

/** 审计动作常量 */
export const AUDIT = {
  AUTH_LOGIN_SUCCESS: "auth.login.success",
  AUTH_LOGIN_FAILURE: "auth.login.failure",
  AUTH_LOGOUT: "auth.logout",
  AUTH_CHANGE_PASSWORD: "auth.change_password",
  USER_CREATE: "user.create",
  USER_UPDATE: "user.update",
  USER_DELETE: "user.delete",
  TEAM_CREATE: "team.create",
  TEAM_UPDATE: "team.update",
  TEAM_DELETE: "team.delete",
  WORKFLOW_CREATE: "workflow.create",
  WORKFLOW_UPDATE: "workflow.update",
  WORKFLOW_DELETE: "workflow.delete",
  WORKFLOW_PUBLISH: "workflow.publish",
  WORKFLOW_RUN: "workflow.run",
  WORKFLOW_SCHEDULE_CREATE: "workflow.schedule_create",
  WORKFLOW_SCHEDULE_UPDATE: "workflow.schedule_update",
  WORKFLOW_SCHEDULE_DELETE: "workflow.schedule_delete",
  WORKFLOW_SCHEDULE_TRIGGER: "workflow.schedule_trigger",
  WORKFLOW_APPROVE: "workflow.approve",
  WORKFLOW_REJECT: "workflow.reject",
  MODEL_CREATE: "model.create",
  MODEL_UPDATE: "model.update",
  MODEL_DELETE: "model.delete",
  MECHANISM_CREATE: "mechanism.create",
  MECHANISM_UPDATE: "mechanism.update",
  MECHANISM_DELETE: "mechanism.delete",
  MECHANISM_VERSION_CREATE: "mechanism.version_create",
  MECHANISM_VALIDATE: "mechanism.validate",
  MECHANISM_TEST: "mechanism.test",
  MECHANISM_PUBLISH: "mechanism.publish",
  MECHANISM_OFFLINE: "mechanism.offline",
  MECHANISM_GRAY: "mechanism.gray",
  MECHANISM_INVOKE: "mechanism.invoke",
  MECHANISM_PROMOTE: "mechanism.promote",
  MECHANISM_ROLLBACK: "mechanism.rollback",
  MECHANISM_RUNTIME_BIND: "mechanism.runtime_bind",
  MECHANISM_RUNTIME_HEALTH: "mechanism.runtime_health",
  MECHANISM_RUNTIME_TEST: "mechanism.runtime_test",
  MECHANISM_DATA_SOURCE_CREATE: "mechanism.data_source_create",
  MECHANISM_DATA_SOURCE_UPDATE: "mechanism.data_source_update",
  MECHANISM_DATA_SOURCE_DELETE: "mechanism.data_source_delete",
  MECHANISM_DATA_SOURCE_TEST: "mechanism.data_source_test",
  MECHANISM_HYBRID_PLAN: "mechanism.hybrid_plan",
  MECHANISM_TOOL_SYNC: "mechanism.tool_sync",
  MECHANISM_TOOL_INVOKE: "mechanism.tool_invoke",
  MECHANISM_DRIFT_CONFIG: "mechanism.drift_config",
  MECHANISM_DRIFT_SAMPLE: "mechanism.drift_sample",
  MECHANISM_DRIFT_EVALUATE: "mechanism.drift_evaluate",
  MECHANISM_DRIFT_ACK: "mechanism.drift_ack",
  MODEL_DELETE_BLOCKED: "model.delete_blocked",
  SKILL_CREATE: "skill.create",
  SKILL_UPDATE: "skill.update",
  SKILL_DELETE: "skill.delete",
  GATEWAY_CONFIG_UPDATE: "gateway.config_update",
  AGENT_CREATE: "agent.create",
  AGENT_UPDATE: "agent.update",
  AGENT_DELETE: "agent.delete",
  AGENT_PUBLISH: "agent.publish",
  AGENT_UNPUBLISH: "agent.unpublish",
  AGENT_KEY_CREATE: "agent.key_create",
  AGENT_KEY_UPDATE: "agent.key_update",
  AGENT_KEY_DELETE: "agent.key_delete",
  AGENT_EXTERNAL_INVOKE: "agent.external_invoke",
  AGENT_CALL: "agent.call",
  TEAM_MEMBER_ADD: "team.member_add",
  TEAM_MEMBER_REMOVE: "team.member_remove",
  TEAM_RUN: "team.run",
  BLACKBOARD_OP: "blackboard.op",
  FILE_UPLOAD: "file.upload",
  FILE_DOWNLOAD: "file.download",
  FILE_DELETE: "file.delete",
  FILE_PARSE: "file.parse",
  FILE_PURGE: "file.purge",
  FILE_QUOTA_EXCEEDED: "file.quota_exceeded",
  MARKETPLACE_PUBLISH: "marketplace.publish",
  MARKETPLACE_DELIST: "marketplace.delist",
  MARKETPLACE_INSTALL: "marketplace.install",
  MARKETPLACE_UNINSTALL: "marketplace.uninstall",
  PERMISSION_DENIED: "permission.denied",
} as const;

export type AuditAction = (typeof AUDIT)[keyof typeof AUDIT];

/** 需要脱敏的字段名关键字（小写包含匹配） */
const SENSITIVE_KEYS = [
  "password",
  "passwd",
  "old_password",
  "new_password",
  "api_key",
  "apikey",
  "secret",
  "token",
  "master_key",
  "password_hash",
  "password_salt",
  "authorization",
  "credential",
];

const MASK = "***";
const MAX_DETAIL_CHARS = 20000;

/** 判断字段名是否敏感 */
function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEYS.some((k) => lower === k || lower.includes(k));
}

/**
 * 递归脱敏：对象/数组中命中敏感关键字的字段值替换为 ***
 */
export function sanitizeAuditDetail(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 6) return MASK;

  if (Array.isArray(value)) {
    return value.map((v) => sanitizeAuditDetail(v, depth + 1));
  }

  if (typeof value === "object") {
    if (value instanceof Date) return value.toISOString();
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = MASK;
      } else {
        out[k] = sanitizeAuditDetail(v, depth + 1);
      }
    }
    return out;
  }

  return value;
}

/** 从请求头提取客户端 IP（x-forwarded-for 第一个） */
export function getClientIp(request?: Request | null): string {
  if (!request) return "";
  try {
    const xff = request.headers.get("x-forwarded-for");
    if (xff) return xff.split(",")[0].trim();
    const realIp = request.headers.get("x-real-ip");
    if (realIp) return realIp.trim();
  } catch {
    /* ignore */
  }
  return "";
}

function getHeader(request: Request | null | undefined, name: string): string {
  if (!request) return "";
  try {
    return request.headers.get(name) || "";
  } catch {
    return "";
  }
}

let schemaReady = false;

/** 运行时只读校验：审计表由 `pnpm run db:init` 创建，进程内只校验一次。 */
export async function ensureAuditSchema(): Promise<void> {
  if (schemaReady) return;
  await assertTablesExist(["audit_logs"]);
  schemaReady = true;
}

/**
 * 写一条审计日志。
 *
 * 安全保证：
 * - 内部捕获所有异常，永不抛出，绝不阻断/影响主业务响应
 * - detail 自动脱敏，敏感字段不落库
 * - 单条失败仅打印警告
 */
export async function recordAudit(input: AuditInput): Promise<void> {
  try {
    await ensureAuditSchema();

    const {
      action,
      actor = null,
      request = null,
      resourceType = null,
      resourceId = null,
      result = "success",
      detail = null,
      errorMsg = null,
    } = input;

    const sanitized = sanitizeAuditDetail(detail);
    let detailJson: string | null = null;
    if (sanitized !== null) {
      detailJson = JSON.stringify(sanitized);
      if (detailJson.length > MAX_DETAIL_CHARS) {
        detailJson = detailJson.slice(0, MAX_DETAIL_CHARS);
      }
    }

    let path = "";
    let method = "";
    if (request) {
      try {
        const u = new URL(request.url);
        path = u.pathname + u.search;
        if (path.length > 500) path = path.slice(0, 500);
      } catch {
        path = "";
      }
      method = request.method || "";
    }

    const ip = getClientIp(request);
    const ua = (getHeader(request, "user-agent") || "").slice(0, 500);

    await queryDb(
      `INSERT INTO public.audit_logs (
         ts, actor_id, actor_email, actor_role,
         action, resource_type, resource_id, result,
         request_ip, user_agent, request_path, request_method, detail, error_msg
       ) VALUES (NOW(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13)`,
      [
        actor?.id ?? null,
        actor?.email ?? null,
        actor?.role ?? null,
        action,
        resourceType,
        resourceId,
        result,
        ip,
        ua,
        path,
        method,
        detailJson,
        errorMsg ? String(errorMsg).slice(0, 1000) : null,
      ],
    );
  } catch (err) {
    console.warn(
      "[audit] recordAudit failed (non-blocking):",
      err instanceof Error ? err.message : err,
      "action=",
      input.action,
    );
  }
}

/**
 * 便捷封装：在响应已确定后记录一条审计。
 * 返回传入的 response（便于链路中透传），但审计为 fire-and-forget。
 */
export function auditInBackground(input: AuditInput): void {
  void recordAudit(input);
}

/** 生成用于幂等/追踪的请求标识（可选使用） */
export function newAuditRequestId(): string {
  return randomUUID();
}
