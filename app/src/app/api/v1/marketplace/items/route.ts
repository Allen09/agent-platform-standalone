import { NextResponse } from "next/server";
import { queryDb, fixNumericFields } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { ensureMarketplaceSchema, type MarketKind } from "@/lib/marketplace";

interface ListItem {
  id: string;
  kind: MarketKind;
  source_id: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  icon: string;
  publisher_name: string;
  version: string;
  install_count: number;
  created_at: string;
  installed: boolean;
  /** 是否使用过（新增；对 workflow_template 表示"是否已使用过"，不影响再次使用） */
  used: boolean;
  /** 仅 workflow_template：节点数 / 节点类型概览 */
  node_count?: number;
  node_types?: string[];
}

// GET /api/v1/marketplace/items — 浏览/搜索（仅 listed；不返回快照全量与任何密钥）
export async function GET(request: Request) {
  try {
    await ensureMarketplaceSchema();
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ code: 401, msg: "未登录或会话已过期", data: null }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const kind = searchParams.get("kind") as MarketKind | "";
    const category = searchParams.get("category") || "";
    const q = searchParams.get("q") || "";
    const tag = searchParams.get("tag") || "";
    const sort = searchParams.get("sort") === "install_count" ? "install_count" : "created_at";
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(searchParams.get("page_size") || "20", 10) || 20));

    const conditions: string[] = ["mi.status = 'listed'"];
    const params: unknown[] = [];
    let idx = 1;

    if (kind === "skill" || kind === "mcp_tool" || kind === "workflow_template") {
      conditions.push(`mi.kind = $${idx++}`);
      params.push(kind);
    }
    if (category) {
      conditions.push(`mi.category = $${idx++}`);
      params.push(category);
    }
    if (q) {
      conditions.push(`(mi.name ILIKE $${idx} OR mi.description ILIKE $${idx})`);
      params.push(`%${q}%`);
      idx++;
    }
    if (tag) {
      conditions.push(`mi.tags @> $${idx++}::jsonb`);
      params.push(JSON.stringify([tag]));
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`;
    const orderClause =
      sort === "install_count" ? "ORDER BY mi.install_count DESC, mi.created_at DESC" : "ORDER BY mi.created_at DESC";
    const offset = (page - 1) * pageSize;

    const countRes = await queryDb(`SELECT COUNT(*) AS n FROM marketplace_items mi ${whereClause}`, params);
    const total = (countRes.rows[0] as Record<string, unknown>).n as number;

    const listRes = await queryDb(
      `SELECT mi.id, mi.kind, mi.source_id, mi.name, mi.description, mi.category, mi.tags,
              mi.icon, mi.publisher_name, mi.version, mi.install_count, mi.created_at,
              mi.payload_snapshot,
              CASE WHEN inst.id IS NOT NULL THEN true ELSE false END AS installed
       FROM marketplace_items mi
       LEFT JOIN marketplace_installs inst
              ON inst.item_id = mi.id AND inst.installer_id = $${idx} AND inst.status = 'installed'
       ${whereClause}
       ${orderClause}
       LIMIT $${idx + 1} OFFSET $${idx + 2}`,
      [...params, user.id, pageSize, offset],
    );

    const list: ListItem[] = (listRes.rows as Array<Record<string, unknown>>).map((r) => {
      const rn = fixNumericFields(r, ["install_count", "total"]);
      const base: ListItem = {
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
        created_at: rn.created_at ? new Date(rn.created_at as string).toISOString() : "",
        installed: Boolean(rn.installed),
        used: Boolean(rn.installed),
      };
      // 工作流模板补充节点量/类型概览（不返回全量图）
      if (base.kind === "workflow_template") {
        const snap = (rn.payload_snapshot as Record<string, unknown>) || {};
        base.node_count = (snap.node_count as number) ?? 0;
        base.node_types = (snap.node_types as string[]) ?? [];
      }
      return base;
    });

    return NextResponse.json({
      code: 0,
      msg: "success",
      data: { list, total, page, page_size: pageSize },
    });
  } catch (err) {
    console.error("[marketplace items GET] error:", err);
    return NextResponse.json({ code: 1, msg: "获取市场列表失败", data: null }, { status: 500 });
  }
}