import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { authGuard, ensureCanWrite } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { getModel, invokeModel } from '@/lib/mechanism';
import { resolveMechanismTool } from '@/lib/mechanism-tools';

// POST /api/v1/mcp/tools/:id/execute - 执行工具
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const inputArgs = body.input_args ?? body.arguments ?? body.args ?? body ?? {};

    const toolResult = await queryDb('SELECT * FROM mcp_tools WHERE id = $1', [id]);
    if (toolResult.rows.length === 0) {
      return apiError('工具不存在', 404, 404);
    }

    const tool = toolResult.rows[0] as Record<string, unknown>;
    if (tool.status !== 'enabled') {
      return apiError('工具已禁用，无法执行', 1, 400);
    }

    const sourceService = tool.source_service as string;

    // 机理/hybrid 模型工具：复用统一 invoke 链路（校验、灰度解析、invocation 落库、审计）
    if (sourceService === 'mechanism') {
      const user = await authGuard(request);
      if (user instanceof Response) return user;
      const denied = ensureCanWrite(user);
      if (denied) return denied;
      const resolved = await resolveMechanismTool(id);
      if (!resolved || !resolved.model_id) return apiError('工具未注册到机理模型', 1, 404);
      const model = await getModel(resolved.model_id);
      if (!model) return apiError('模型不存在', 1, 404);
      if (model.status !== 'published' || !model.enabled) {
        return apiError('模型未发布或已停用，不可作为工具调用', 2, 409);
      }
      const { result, version, invocation_id } = await invokeModel({
        modelId: resolved.model_id,
        versionPolicy: 'latest_published',
        inputs: inputArgs as Record<string, unknown>,
        params: {},
        source: 'agent_tool',
        actor: user,
        agentId: resolved.tool_id,
      });
      await recordAudit({
        action: AUDIT.MECHANISM_TOOL_INVOKE,
        actor: user,
        request,
        resourceType: 'mechanism_tool',
        resourceId: resolved.tool_id,
        detail: {
          model_id: resolved.model_id,
          version: version.version,
          invocation_id,
          via: 'mcp/tools/:id/execute',
        },
      });
      return apiSuccess({
        tool_id: resolved.tool_id,
        model_id: resolved.model_id,
        model_code: model.code,
        version: version.version,
        execution_mode: version.execution_mode,
        outputs: result.outputs,
        output_meta: result.output_meta,
        intermediate: result.intermediate,
        unit_warnings: result.unit_warnings,
        hybrid: result.hybrid ?? null,
        invocation_id,
        executed: true,
      });
    }

    const connResult = await queryDb(
      'SELECT id, status, transport, url FROM mcp_connections WHERE name = $1 LIMIT 1',
      [sourceService],
    );

    if (connResult.rows.length === 0) {
      return apiError(
        `工具执行失败：未找到所属 MCP 连接「${sourceService}」，请先在连接管理中配置`,
        2,
        400,
      );
    }

    const conn = connResult.rows[0] as Record<string, unknown>;
    if (conn.status !== 'connected') {
      return apiError(
        `工具执行失败：所属 MCP 连接「${sourceService}」当前状态为 ${conn.status}，未就绪，请先检查连接`,
        3,
        400,
      );
    }

    // 当前版本未接入真实 MCP 客户端调用，返回连接未就绪的可读错误
    // 后续接入 FastMCP/SDK 时在此处替换为真实调用
    return apiSuccess(
      {
        tool_id: id,
        tool_name: tool.name,
        source_service: sourceService,
        executed: false,
        input: inputArgs,
        result: null,
        error: `工具「${tool.name}」的 MCP 客户端调用尚未接入，当前为桩实现。`,
      },
      '工具执行接口（桩）',
    );
  } catch (err) {
    console.error('[mcp/tools/:id/execute] error:', err);
    return apiError(err instanceof Error ? err.message : '执行工具失败', 1, 500);
  }
}
