import { NextRequest } from "next/server";
import { getCurrentUser, ensureAuthSchema } from "@/lib/auth";
import { apiSuccess, apiError } from "@/lib/db";

export async function GET(req: NextRequest) {
  await ensureAuthSchema();
  const user = await getCurrentUser(req);
  if (!user) {
    return apiError("未登录或会话已过期", 401, 401);
  }
  return apiSuccess({
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role,
    assigned_role: user.assigned_role,
    permissions: user.permissions,
    team_id: user.team_id,
    must_change_password: user.must_change_password,
    last_login_at: user.last_login_at,
  });
}
