import { NextResponse } from "next/server";
import { queryDb, fixNumericFields } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { ensureMarketplaceSchema, type MarketKind } from "@/lib/marketplace";

const TOOL_SAFE_KEYS = ["name", "description", "source_service", "visibility", "param_count", "input_schema", "resource_uri"];

// GET /api/v1/marketplace/items/[id] — 详情（含非敏感元信息，密钥一律不返回）
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await ensureMarketplaceSchema();
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ code: 401, msg: "未登录或会话已过期", data: null }, { status: 401 });
    }

    const { id } = await ctx.params;
    const res = await queryDb(
      `SELECT mi.*,
              CASE WHEN inst.id IS NOT NULL THEN true ELSE false END AS installed,
              inst.id AS install_id, inst.installed_resource_id
       FROM marketplace_items mi
       LEFT JOIN marketplace_installs inst
              ON inst.item_id = mi.id AND inst.installer_id = $1 AND inst.status = 'installed'
       WHERE mi.id = $2`,
      [user.id, id],
    );
    if (res.rowCount === 0) {
      return NextResponse.json({ code: 404, msg: "市场条目不存在", data: null }, { status: 404 });
    }
    const r = res.rows[0] as Record<string, unknown>;
    // 已撤销发布的条目：仅当当前用户安装/使用过才允许查看（便于维护自己的已安装内容）
    if (r.status !== "listed" && !r.installed) {
      return NextResponse.json({ code: 404, msg: "该条目已撤销发布", data: null }, { status: 404 });
    }

    const rn = fixNumericFields(r, ["install_count", "total"]);
    const snapshot = (r.payload_snapshot as Record<string, unknown>) || {};

    // 仅返回非敏感元信息
    let detail: Record<string, unknown> = {};
    if (r.kind === "skill") {
      detail = {
        name: snapshot.name,
        description: snapshot.description,
        category: snapshot.category,
        tags: snapshot.tags,
        author: snapshot.author,
        version: snapshot.version,
        // 内容型技能：提供说明预览，安装到本地后可见完整内容
        content_preview: typeof snapshot.content === "string" ? snapshot.content.slice(0, 500) : "",
      };
    } else if (r.kind === "workflow_template") {
      // 模板：仅展示概览（节点类型/个数、入口变量、版本），绝不返回全量图
      detail = {
        name: snapshot.name,
        description: snapshot.description,
        node_count: (snapshot.node_count as number) ?? 0,
        node_types: (snapshot.node_types as string[]) ?? [],
        input_vars: (snapshot.input_vars as unknown[]) ?? [],
        publish_version: (snapshot.publish_version as string) ?? rn.version,
        source_version: (snapshot.publish_version as string) ?? "",
        // 供前端提示"图结构已锁定为发布时快照，实例图与之完全一致"
        snapshot_locked: true,
      };
    } else {
      const t = snapshot as Record<string, unknown>;
      const safe: Record<string, unknown> = {};
      for (const key of TOOL_SAFE_KEYS) {
        if (key in t) safe[key] = t[key as keyof typeof t];
      }
      // 连接仅暴露是否需凭证，不暴露连接地址等内部信息
      const conn = t.connection as Record<string, unknown> | null;
      if (conn) {
        safe.requires_credential = conn.auth_type !== "none";
        safe.transport = conn.transport;
      }
      detail = safe;
    }

    return NextResponse.json({
      code: 0,
      msg: "success",
      data: {
        id: rn.id as string,
        kind: rn.kind as MarketKind,
        source_id: rn.source_id as string,
        name: rn.name as string,
        description: (rn.description as string) || "",
        category: (rn.category as string) || "",
        tags: (rn.tags as string[]) || [],
        icon: (rn.icon as string) || "",
        publisher_name: (rn.publisher_name as string) || "",
        version: (rn.version as string) || "",
        install_count: (rn.install_count as number) || 0,
        status: rn.status as string,
        created_at: rn.created_at ? new Date(rn.created_at as string).toISOString() : "",
        detail,
        installed: Boolean(rn.installed),
        used: Boolean(rn.installed),
        install_id: rn.install_id as string | null,
        installed_resource_id: rn.installed_resource_id as string | null,
      },
    });
  } catch (err) {
    console.error("[marketplace item GET] error:", err);
    return NextResponse.json({ code: 1, msg: "获取市场条目失败", data: null }, { status: 500 });
  }
}