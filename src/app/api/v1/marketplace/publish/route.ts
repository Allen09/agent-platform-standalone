import { NextResponse } from "next/server";
import { queryDb } from "@/lib/db";
import { getCurrentUser, roleAtLeast } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import {
  ensureMarketplaceSchema,
  genMarketId,
  type MarketKind,
} from "@/lib/marketplace";

class ApiError extends Error {
  status: number;
  constructor(msg: string, status = 400) {
    super(msg);
    this.status = status;
  }
}

interface SkillRow {
  id: string;
  name: string;
  description: string;
  version: string;
  category: string;
  tags: string[];
  author: string;
  status: string;
  content: string;
  references: unknown;
  scripts: unknown;
  assets: unknown;
}

/** 读取技能并校验，生成发布快照（技能为内容型，全量快照） */
async function buildSkillSnapshot(
  sourceId: string,
): Promise<{ snapshot: Record<string, unknown>; name: string; category: string; tags: string[]; version: string }> {
  const res = await queryDb(
    `SELECT id, name, description, version, category, tags, author, status, content, "references", scripts, assets
     FROM skills WHERE id = $1`,
    [sourceId],
  );
  if (res.rowCount === 0) throw new ApiError("技能不存在", 404);
  const s = res.rows[0] as SkillRow;
  if (s.status !== "published") {
    throw new ApiError("仅已发布(published)的技能可上架市场，请先在技能管理中发布该技能", 400);
  }
  const snapshot: Record<string, unknown> = {
    name: s.name,
    description: s.description || "",
    version: s.version,
    category: s.category,
    tags: s.tags || [],
    author: s.author || "",
    content: s.content || "",
    references: s.references || [],
    scripts: s.scripts || [],
    assets: s.assets || [],
  };
  return { snapshot, name: s.name, category: s.category, tags: s.tags || [], version: s.version };
}

interface ToolRow {
  id: string;
  name: string;
  description: string;
  source_service: string;
  visibility: string;
  param_count: number;
  input_schema: unknown;
  resource_uri: string;
  connection_id: string;
}

/** 读取 MCP 工具并校验；生成不携带任何密钥/连接凭证的快照 */
async function buildToolSnapshot(
  sourceId: string,
): Promise<{ snapshot: Record<string, unknown>; name: string; category: string; version: string }> {
  const res = await queryDb(
    `SELECT id, name, description, source_service, visibility, param_count, input_schema, resource_uri, connection_id
     FROM mcp_tools WHERE id = $1`,
    [sourceId],
  );
  if (res.rowCount === 0) throw new ApiError("工具不存在", 404);
  const t = res.rows[0] as ToolRow;

  // 读取工具依赖的连接（仅取非敏感元信息，url/command 视作地址而非凭证；若未来连接含密钥列则不携带）
  let connection: Record<string, unknown> | null = null;
  if (t.connection_id) {
    const cres = await queryDb(
      `SELECT id, name, transport, url, command, auth_type FROM mcp_connections WHERE id = $1`,
      [t.connection_id],
    );
    if (cres.rowCount > 0) {
      const c = cres.rows[0] as Record<string, unknown>;
      connection = {
        id: c.id as string,
        name: (c.name as string) || "",
        transport: (c.transport as string) || "sse",
        url: (c.url as string) || "",
        command: (c.command as string) || "",
        auth_type: (c.auth_type as string) || "none",
      };
    }
  }

  const snapshot: Record<string, unknown> = {
    name: t.name,
    description: t.description || "",
    source_service: t.source_service,
    visibility: t.visibility,
    param_count: t.param_count || 0,
    input_schema: t.input_schema || [],
    resource_uri: t.resource_uri || "",
    connection, // 不含任何密钥；auth_type 供安装时提示是否需补凭证
  };
  return { snapshot, name: t.name, category: t.source_service || "tool", version: "1.0.0" };
}

// POST /api/v1/marketplace/publish — 发布到市场（member+）
export async function POST(request: Request) {
  try {
    await ensureMarketplaceSchema();
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ code: 401, msg: "未登录或会话已过期", data: null }, { status: 401 });
    }
    if (!roleAtLeast(user.role, "member")) {
      return NextResponse.json({ code: 403, msg: "权限不足：仅编辑者及以上可发布到市场", data: null }, { status: 403 });
    }

    const body = await request.json().catch(() => ({}));
    const kind = body.kind as MarketKind;
    const sourceId = body.source_id as string;
    if (kind !== "skill" && kind !== "mcp_tool") {
      return NextResponse.json({ code: 1, msg: "kind 仅支持 skill / mcp_tool", data: null }, { status: 400 });
    }
    if (!sourceId) {
      return NextResponse.json({ code: 1, msg: "source_id 不能为空", data: null }, { status: 400 });
    }
    const category = (body.category as string) || "";
    const tags = Array.isArray(body.tags) ? (body.tags as string[]) : [];
    const icon = (body.icon as string) || "";

    // 生成快照与元信息
    let snapshot: Record<string, unknown>;
    let name: string;
    let resolvedCategory: string;
    let resolvedTags: string[];
    let version: string;
    if (kind === "skill") {
      const s = await buildSkillSnapshot(String(sourceId));
      snapshot = s.snapshot;
      name = s.name;
      resolvedCategory = category || s.category;
      resolvedTags = tags.length ? tags : s.tags;
      version = s.version;
    } else {
      const t = await buildToolSnapshot(String(sourceId));
      snapshot = t.snapshot;
      name = t.name;
      resolvedCategory = category || t.category;
      resolvedTags = tags;
      version = t.version;
    }

    // 同源复用：有 listed 行 → 更新；只有 delisted 行 → 恢复为 listed 并更新
    const existing = await queryDb(
      `SELECT id, status FROM marketplace_items WHERE kind = $1 AND source_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [kind, String(sourceId)],
    );

    if (existing.rowCount > 0) {
      const oldRow = existing.rows[0] as Record<string, unknown>;
      const oldId = oldRow.id as string;
      const oldStatus = oldRow.status as string;
      await queryDb(
        `UPDATE marketplace_items SET
           name = $1, description = $2, category = $3, tags = $4::jsonb, icon = $5,
           publisher_id = $6, publisher_name = $7, version = $8,
           payload_snapshot = $9::jsonb, status = 'listed', delisted_at = NULL, updated_at = now()
         WHERE id = $10`,
        [
          name,
          (snapshot.description as string) || "",
          resolvedCategory,
          JSON.stringify(resolvedTags),
          icon,
          user.id,
          user.display_name || user.email,
          version,
          JSON.stringify(snapshot),
          oldId,
        ],
      );
      const restored = oldStatus === "delisted";
      await recordAudit({
        action: AUDIT.MARKETPLACE_PUBLISH,
        actor: { id: user.id, email: user.email, role: user.role },
        request,
        resourceType: "marketplace_item",
        resourceId: oldId,
        result: "success",
        detail: { kind, source_id: String(sourceId), name, restored, version },
      });
      return NextResponse.json({ code: 0, msg: restored ? "已重新上架并更新市场条目" : "已更新市场条目", data: { id: oldId, ...(oldStatus === "delisted" ? { restored: true } : { updated: true }) } });
    }

    // 全新发布
    const id = genMarketId("mi");
    await queryDb(
      `INSERT INTO marketplace_items (
         id, kind, source_id, name, description, category, tags, icon,
         publisher_id, publisher_name, version, payload_snapshot, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12::jsonb,'listed')`,
      [
        id, kind, String(sourceId), name, (snapshot.description as string) || "", resolvedCategory,
        JSON.stringify(resolvedTags), icon, user.id, user.display_name || user.email, version,
        JSON.stringify(snapshot),
      ],
    );

    await recordAudit({
      action: AUDIT.MARKETPLACE_PUBLISH,
      actor: { id: user.id, email: user.email, role: user.role },
      request,
      resourceType: "marketplace_item",
      resourceId: id,
      result: "success",
      detail: { kind, source_id: String(sourceId), name, version },
    });

    return NextResponse.json({ code: 0, msg: "发布成功", data: { id, kind, name, status: "listed" } });
  } catch (err) {
    if (err instanceof ApiError) {
      return NextResponse.json({ code: 1, msg: err.message, data: null }, { status: err.status });
    }
    console.error("[marketplace/publish] error:", err);
    return NextResponse.json({ code: 1, msg: "发布到市场失败", data: null }, { status: 500 });
  }
}