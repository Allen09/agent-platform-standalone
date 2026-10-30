import { NextRequest } from "next/server";
import {
  ensureAuthSchema,
  buildClearCookie,
  getCurrentUser,
} from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";

export async function POST(req: NextRequest) {
  await ensureAuthSchema();

  // 登出接口匿名可访问，但在仍能识别用户时记录操作者
  const currentUser = await getCurrentUser(req).catch(() => null);

  const body = JSON.stringify({ code: 0, msg: "success", data: { ok: true } });
  const response = new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  response.headers.append("Set-Cookie", buildClearCookie(req));

  if (currentUser) {
    await recordAudit({
      action: AUDIT.AUTH_LOGOUT,
      actor: {
        id: currentUser.id,
        email: currentUser.email,
        role: currentUser.role,
      },
      request: req,
      resourceType: "auth",
      resourceId: "logout",
      result: "success",
    });
  }

  return response;
}
