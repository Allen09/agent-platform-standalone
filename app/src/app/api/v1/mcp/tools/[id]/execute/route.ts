import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { authGuard, ensureCanWrite } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { getModel, invokeModel } from '@/lib/mechanism';
import { resolveMechanismTool } from '@/lib/mechanism-tools';
import { executeMcpConnectionTool, type McpToolRow } from '@/lib/mcp-execute';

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

    const execution = await executeMcpConnectionTool(
      tool as unknown as McpToolRow,
      (inputArgs || {}) as Record<string, unknown>,
    );
    if (execution.error) {
      return apiError(`工具执行失败：${execution.error}`, 2, 400);
    }

    return apiSuccess(
      {
        tool_id: id,
        tool_name: tool.name,
        source_service: sourceService,
        executed: execution.executed,
        input: inputArgs,
        result: execution.result,
      },
      '工具执行接口（桩）',
    );
  } catch (err) {
    console.error('[mcp/tools/:id/execute] error:', err);
    return apiError(err instanceof Error ? err.message : '执行工具失败', 1, 500);
  }
}
