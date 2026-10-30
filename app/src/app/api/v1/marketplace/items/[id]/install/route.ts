import { NextResponse } from "next/server";
import { queryDb } from "@/lib/db";
import { getCurrentUser, roleAtLeast } from "@/lib/auth";
import { AUDIT, recordAudit } from "@/lib/audit";
import { ensureMarketplaceSchema } from "@/lib/marketplace";

// POST /api/v1/marketplace/items/[id]/install — 安装到本地空间（member+）
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    await ensureMarketplaceSchema();
    const user = await getCurrentUser(request);
    if (!user) {
      return NextResponse.json({ code: 401, msg: "未登录或会话已过期", data: null }, { status: 401 });
    }
    if (!roleAtLeast(user.role, "member")) {
      return NextResponse.json({ code: 403, msg: "权限不足：仅编辑者及以上可安装", data: null }, { status: 403 });
    }

    const { id } = await ctx.params;
    const res = await queryDb(
      `SELECT id, kind, name, source_id, payload_snapshot, status FROM marketplace_items WHERE id = $1`,
      [id],
    );
    if (res.rowCount === 0) {
      return NextResponse.json({ code: 404, msg: "市场条目不存在", data: null }, { status: 404 });
    }
    const item = res.rows[0] as Record<string, unknown>;
    if (item.status === "delisted") {
      return NextResponse.json({ code: 1, msg: "该条目已撤销发布，无法安装", data: null }, { status: 400 });
    }
    const kind = item.kind as string;
    const snapshot = (item.payload_snapshot as Record<string, unknown>) || {};

    // 幂等：技能/工具已安装直接返回（不重复创建）。workflow_template 允许多次实例化，不做幂等拦截
    if (kind !== "workflow_template") {
      const installedRes = await queryDb(
        `SELECT id, installed_resource_id, installed_kind FROM marketplace_installs WHERE item_id = $1 AND installer_id = $2 AND status = 'installed'`,
        [id, user.id],
      );
      if (installedRes.rowCount > 0) {
        const existing = installedRes.rows[0] as Record<string, unknown>;
        return NextResponse.json({
          code: 0,
          msg: "已安装",
          data: {
            idempotent: true,
            install_id: existing.id as string,
            resource_id: existing.installed_resource_id as string | null,
            installed_kind: existing.installed_kind as string,
          },
        });
      }
    }

    // ---- 技能安装：在本地创建独立副本（与源技能不同 id，内容一致）----
    if (kind === "skill") {
      const newSkillId = `skill-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
      const localTags = Array.isArray(snapshot.tags)
        ? [...(snapshot.tags as string[]), `market:${id}`]
        : [`market:${id}`];
      await queryDb(
        `INSERT INTO skills (id, name, description, version, category, tags, author, status, content, "references", scripts, assets)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,'draft',$8,$9::jsonb,$10::jsonb,$11::jsonb)`,
        [
          newSkillId,
          (snapshot.name as string) || (item.name as string),
          (snapshot.description as string) || "",
          (snapshot.version as string) || "0.1.0",
          (snapshot.category as string) || "",
          JSON.stringify(localTags),
          user.display_name || user.email,
          (snapshot.content as string) || "",
          JSON.stringify(snapshot.references || []),
          JSON.stringify(snapshot.scripts || []),
          JSON.stringify(snapshot.assets || []),
        ],
      );

      const installId = `inst-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
      await queryDb(
        `INSERT INTO marketplace_installs (id, item_id, installer_id, installer_name, installed_kind, installed_resource_id, status)
         VALUES ($1,$2,$3,$4,'skill',$5,'installed')`,
        [installId, id, user.id, user.display_name || user.email, newSkillId],
      );
      await queryDb(`UPDATE marketplace_items SET install_count = install_count + 1, updated_at = now() WHERE id = $1`, [id]);

      await recordAudit({
        action: AUDIT.MARKETPLACE_INSTALL,
        actor: { id: user.id, email: user.email, role: user.role },
        request,
        resourceType: "marketplace_item",
        resourceId: id,
        result: "success",
        detail: { kind, item_name: item.name, install_id: installId, resource_id: newSkillId },
      });

      return NextResponse.json({
        code: 0,
        msg: "技能安装成功",
        data: { install_id: installId, resource_id: newSkillId, kind, resource: "skill", goto: "/skills" },
      });
    }

    // ---- 工具安装----
    if (kind === "mcp_tool") {
      // 无依赖连接（源工具未绑定 connection）→ 直接克隆为可调用工具；
      // 有连接：auth_type=none 直接克隆连接(connected)；需凭证则克隆连接(disconnected)并引导补全
      const rawConn = snapshot.connection;
      const hasConn =
        rawConn !== null &&
        rawConn !== undefined &&
        typeof rawConn === "object" &&
        !Array.isArray(rawConn) &&
        Object.keys(rawConn as Record<string, unknown>).length > 0;
      const connInfo = hasConn ? (rawConn as Record<string, unknown>) : null;
      const requiresCredential = connInfo ? (connInfo.auth_type as string) !== "none" : false;
      const rawInputSchema = (snapshot.input_schema as Array<Record<string, unknown>>) || [];

      // 创建工具本地副本（connection_id 视有无连接而定）
      const newToolId = `tool-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;

      let newConnId: string | null = null;
      let connStatus: string | null = null;
      let connErr = "";
      if (connInfo) {
        newConnId = `conn-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;
        connStatus = requiresCredential ? "disconnected" : "connected";
        connErr = requiresCredential
          ? "该工具由市场安装，需在工具管理中补全连接凭证/地址后即可调用（发布者凭证不会随快照共享）"
          : "";
        await queryDb(
          `INSERT INTO mcp_connections (id, name, transport, url, command, auth_type, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            newConnId,
            `市场工具连接:${(connInfo.name as string) || (snapshot.name as string) || item.name}`,
            (connInfo.transport as string) || "sse",
            (connInfo.url as string) || "",
            (connInfo.command as string) || "",
            (connInfo.auth_type as string) || "none",
            connStatus,
          ],
        );
      }

      await queryDb(
        `INSERT INTO mcp_tools (id, name, description, param_count, source_service, visibility, status, input_schema, connection_id)
         VALUES ($1,$2,$3,$4,$5,$6,'enabled',$7::jsonb,$8)`,
        [
          newToolId,
          (snapshot.name as string) || (item.name as string),
          (snapshot.description as string) || "",
          (snapshot.param_count as number) || rawInputSchema.length || 0,
          (snapshot.source_service as string) || "market",
          (snapshot.visibility as string) || "model_visible",
          JSON.stringify(rawInputSchema),
          newConnId,
        ],
      );

      const installId = `inst-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
      await queryDb(
        `INSERT INTO marketplace_installs (id, item_id, installer_id, installer_name, installed_kind, installed_resource_id, status)
         VALUES ($1,$2,$3,$4,'mcp_tool',$5,'installed')`,
        [installId, id, user.id, user.display_name || user.email, newToolId],
      );
      await queryDb(`UPDATE marketplace_items SET install_count = install_count + 1, updated_at = now() WHERE id = $1`, [id]);

      await recordAudit({
        action: AUDIT.MARKETPLACE_INSTALL,
        actor: { id: user.id, email: user.email, role: user.role },
        request,
        resourceType: "marketplace_item",
        resourceId: id,
        result: "success",
        detail: {
          kind,
          item_name: item.name,
          install_id: installId,
          resource_id: newToolId,
          connection_id: newConnId,
          requires_credential: requiresCredential,
        },
      });

      return NextResponse.json({
        code: 0,
        msg: requiresCredential ? "工具已安装，请补全连接凭证后使用" : "工具安装成功",
        data: {
          install_id: installId,
          resource_id: newToolId,
          connection_id: newConnId,
          kind,
          resource: "mcp_tool",
          requires_credential: requiresCredential,
          credential_hint: connErr || undefined,
          goto: "/tools",
        },
      });
    }

    // ---- 工作流模板实例化：为自己创建一份独立可编辑的工作流副本（允许多次实例化）----
    if (kind === "workflow_template") {
      const graph = snapshot.graph_json;
      if (!graph || typeof graph !== "object") {
        return NextResponse.json({ code: 1, msg: "模板数据异常：缺少图快照", data: null }, { status: 400 });
      }

      const newWfId = `wf-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;
      const tplName = (snapshot.name as string) || (item.name as string);
      const newName = `${tplName} 的副本`;
      // 兼容性：确保 owner_id / status 列存在（旧库可能缺失）
      await queryDb(
        `ALTER TABLE workflows ADD COLUMN IF NOT EXISTS owner_id TEXT,
                                      ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'draft'`,
      );
      await queryDb(
        `INSERT INTO workflows (id, name, description, graph_json, owner_id, status, current_version)
         VALUES ($1,$2,$3,$4::jsonb,$5,'draft',NULL)`,
        [
          newWfId,
          newName,
          (snapshot.description as string) || "",
          JSON.stringify(graph),
          user.id,
        ],
      );

      const installId = `inst-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
      await queryDb(
        `INSERT INTO marketplace_installs (id, item_id, installer_id, installer_name, installed_kind, installed_resource_id, status)
         VALUES ($1,$2,$3,$4,'workflow_template',$5,'installed')`,
        [installId, id, user.id, user.display_name || user.email, newWfId],
      );
      await queryDb(`UPDATE marketplace_items SET install_count = install_count + 1, updated_at = now() WHERE id = $1`, [id]);

      await recordAudit({
        action: AUDIT.MARKETPLACE_INSTALL,
        actor: { id: user.id, email: user.email, role: user.role },
        request,
        resourceType: "marketplace_item",
        resourceId: id,
        result: "success",
        detail: { kind, item_name: item.name, install_id: installId, workflow_id: newWfId, source_workflow: item.source_id },
      });

      return NextResponse.json({
        code: 0,
        msg: "模板实例化成功，已为你创建工作流副本",
        data: {
          install_id: installId,
          resource_id: newWfId,
          workflow_id: newWfId,
          kind,
          resource: "workflow_template",
          name: newName,
          node_count: (snapshot.node_count as number) || 0,
          goto: `/workflows?id=${newWfId}`,
        },
      });
    }

    return NextResponse.json({ code: 1, msg: "不支持的条目类型", data: null }, { status: 400 });
  } catch (err) {
    console.error("[marketplace install] error:", err);
    return NextResponse.json({ code: 1, msg: "安装失败", data: null }, { status: 500 });
  }
}