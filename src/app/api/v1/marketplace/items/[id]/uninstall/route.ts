import { NextResponse } from "next/server";
import { queryDb } from "@/lib/db";
import { getCurrentUser, roleAtLeast } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { ensureMarketplaceSchema } from "@/lib/marketplace";

// POST /api/v1/marketplace/items/[id]/uninstall — 卸载（仅安装者本人或 admin）
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await ensureMarketplaceSchema();
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ code: 401, msg: "未登录或会话已过期", data: null }, { status: 401 });
    }
    if (!roleAtLeast(user.role, "member")) {
      return NextResponse.json({ code: 403, msg: "权限不足：仅编辑者及以上可卸载", data: null }, { status: 403 });
    }

    const { id } = await ctx.params;
    const itemRes = await queryDb(`SELECT id, kind, name, install_count FROM marketplace_items WHERE id = $1`, [id]);
    if (itemRes.rowCount === 0) {
      return NextResponse.json({ code: 404, msg: "市场条目不存在", data: null }, { status: 404 });
    }
    const item = itemRes.rows[0] as Record<string, unknown>;

    // 当前用户该条目的安装记录
    const instRes = await queryDb(
      `SELECT id, installed_kind, installed_resource_id FROM marketplace_installs WHERE item_id = $1 AND installer_id = $2 AND status = 'installed'`,
      [id, user.id],
    );
    if (instRes.rowCount === 0) {
      return NextResponse.json({ code: 1, msg: "尚未安装该条目", data: null }, { status: 400 });
    }
    const inst = instRes.rows[0] as Record<string, unknown>;
    const installId = inst.id as string;
    const installedKind = inst.installed_kind as string;
    const resourceId = inst.installed_resource_id as string | null;

    // 仅安装者本人或 admin
    if (user.role !== "admin") {
      // 校验该安装确属当前用户
      const ownerCheck = await queryDb(
        `SELECT installer_id FROM marketplace_installs WHERE id = $1`,
        [installId],
      );
      if (ownerCheck.rowCount === 0 || String((ownerCheck.rows[0] as Record<string, unknown>).installer_id) !== user.id) {
        return NextResponse.json({ code: 403, msg: "仅安装者本人或管理员可卸载", data: null }, { status: 403 });
      }
    }

    // 安全删除本地产生的资源：仅删除当前用户本次安装生成的记录
    if (installedKind === "skill" && resourceId) {
      await queryDb(`DELETE FROM skills WHERE id = $1`, [resourceId]);
    } else if (installedKind === "mcp_tool" && resourceId) {
      // 先取该工具关联的连接，再删连接（仅删本次安装创建、未被其他工具引用的连接）
      const toolRes = await queryDb(`SELECT connection_id FROM mcp_tools WHERE id = $1`, [resourceId]);
      let connId: string | null = null;
      if (toolRes.rowCount > 0) connId = (toolRes.rows[0] as Record<string, unknown>).connection_id as string | null;
      await queryDb(`DELETE FROM mcp_tools WHERE id = $1`, [resourceId]);
      if (connId) {
        // 仅当没有其他 mcp_tools 还引用该连接时才删除连接
        const stillRef = await queryDb(`SELECT COUNT(*) AS n FROM mcp_tools WHERE connection_id = $1`, [connId]);
        const refCount = (stillRef.rows[0] as Record<string, unknown>).n as number;
        if (refCount === 0) {
          await queryDb(`DELETE FROM mcp_connections WHERE id = $1`, [connId]);
        }
      }
    }

    // 标记卸载
    await queryDb(
      `UPDATE marketplace_installs SET status = 'uninstalled', uninstalled_at = now() WHERE id = $1`,
      [installId],
    );
    // install_count 不小于 0
    await queryDb(
      `UPDATE marketplace_items SET install_count = GREATEST(0, install_count - 1), updated_at = now() WHERE id = $1`,
      [id],
    );

    await recordAudit({
      action: AUDIT.MARKETPLACE_UNINSTALL,
      actor: { id: user.id, email: user.email, role: user.role },
      request,
      resourceType: "marketplace_item",
      resourceId: id,
      result: "success",
      detail: { kind: item.kind, item_name: item.name, install_id: installId, resource_id: resourceId },
    });

    return NextResponse.json({
      code: 0,
      msg: "已卸载",
      data: { id, install_id: installId, kind: item.kind },
    });
  } catch (err) {
    console.error("[marketplace uninstall] error:", err);
    return NextResponse.json({ code: 1, msg: "卸载失败", data: null }, { status: 500 });
  }
}