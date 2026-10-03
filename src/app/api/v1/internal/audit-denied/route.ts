import { AUDIT, recordAudit } from "@/lib/audit";
import { queryDb } from "@/lib/db";

export const runtime = "nodejs";

/**
 * 内部路由：完成 middleware 中 403 事件的审计落库，并返回 403。
 *
 * 调用来源：middleware 在识别到权限不足时，将请求 rewrite 到本路由，
 * 审计上下文通过 x-audit-* 请求头传递。
 *
 * 说明：该路由不校验登录态（被 middleware 白名单放行），但只会产生审计记录，
 * 不泄露任何业务信息；actor 身份来自经过签名校验的 session 对应请求头。
 */
async function handle(request: Request): Promise<Response> {
  /** 解码 middleware 中 ASCII 百分号编码的头值，失败则回退原值 */
  const dec = (v: string): string => {
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  };

  const actorId = dec(request.headers.get("x-audit-actor-id") || "") || null;
  const actorRole = dec(request.headers.get("x-audit-actor-role") || "") || null;
  const originalPath = dec(request.headers.get("x-audit-original-path") || "");
  const originalMethod = dec(request.headers.get("x-audit-original-method") || "");
  const reason = dec(request.headers.get("x-audit-reason") || "permission denied");

  let actorEmail: string | null = null;
  if (actorId) {
    try {
      const r = await queryDb(
        "SELECT email FROM public.users WHERE id = $1 LIMIT 1",
        [actorId],
      );
      if (r.rows.length > 0) {
        actorEmail = String((r.rows[0] as { email?: string }).email ?? null);
      }
    } catch {
      /* ignore */
    }
  }

  await recordAudit({
    action: AUDIT.PERMISSION_DENIED,
    actor: actorId
      ? { id: actorId, email: actorEmail, role: actorRole }
      : null,
    request,
    resourceType: "api",
    resourceId: originalPath || null,
    result: "failure",
    detail: {
      original_path: originalPath,
      original_method: originalMethod,
      reason,
    },
    errorMsg: reason,
  });

  return new Response(
    JSON.stringify({ code: 403, msg: "无权限执行此操作", data: null }),
    {
      status: 403,
      headers: { "Content-Type": "application/json" },
    },
  );
}

export async function GET(request: Request): Promise<Response> {
  return handle(request);
}
export async function POST(request: Request): Promise<Response> {
  return handle(request);
}
export async function PUT(request: Request): Promise<Response> {
  return handle(request);
}
export async function PATCH(request: Request): Promise<Response> {
  return handle(request);
}
export async function DELETE(request: Request): Promise<Response> {
  return handle(request);
}
