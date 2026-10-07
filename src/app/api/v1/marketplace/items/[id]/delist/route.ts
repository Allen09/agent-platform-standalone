import { NextResponse } from "next/server";
import { queryDb } from "@/lib/db";
import { getCurrentUser, roleAtLeast } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { ensureMarketplaceSchema } from "@/lib/marketplace";

// POST /api/v1/marketplace/items/[id]/delist — 撤销发布（仅发布者本人或 admin）
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await ensureMarketplaceSchema();
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ code: 401, msg: "未登录或会话已过期", data: null }, { status: 401 });
    }
    if (!roleAtLeast(user.role, "member")) {
      return NextResponse.json({ code: 403, msg: "权限不足", data: null }, { status: 403 });
    }

    const { id } = await ctx.params;
    const res = await queryDb(
      `SELECT id, publisher_id, name, status, kind FROM marketplace_items WHERE id = $1`,
      [id],
    );
    if (res.rowCount === 0) {
      return NextResponse.json({ code: 404, msg: "市场条目不存在", data: null }, { status: 404 });
    }
    const item = res.rows[0] as Record<string, unknown>;
    if (item.status === "delisted") {
      return NextResponse.json({ code: 0, msg: "该条目已是撤销状态", data: { id, status: "delisted" } });
    }
    // 仅发布者本人或 admin
    if (user.role !== "admin" && String(item.publisher_id) !== user.id) {
      return NextResponse.json({ code: 403, msg: "仅发布者本人或管理员可撤销发布", data: null }, { status: 403 });
    }

    await queryDb(
      `UPDATE marketplace_items SET status = 'delisted', delisted_at = now(), updated_at = now() WHERE id = $1`,
      [id],
    );

    await recordAudit({
      action: AUDIT.MARKETPLACE_DELIST,
      actor: { id: user.id, email: user.email, role: user.role },
      request,
      resourceType: "marketplace_item",
      resourceId: id,
      result: "success",
      detail: { kind: item.kind, name: item.name },
    });

    return NextResponse.json({ code: 0, msg: "已撤销发布", data: { id, status: "delisted" } });
  } catch (err) {
    console.error("[marketplace delist] error:", err);
    return NextResponse.json({ code: 1, msg: "撤销发布失败", data: null }, { status: 500 });
  }
}