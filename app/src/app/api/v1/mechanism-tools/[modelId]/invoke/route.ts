import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { getModel, invokeModel } from '@/lib/mechanism';
import { resolveMechanismTool } from '@/lib/mechanism-tools';

// POST /api/v1/mechanism-tools/:modelId/invoke - Agent 按 schema 传参调用（统一 invoke 链路）
export async function POST(request: Request, { params }: { params: Promise<{ modelId: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  // 角色控制：viewer 可发现但不可调用
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { modelId: toolIdOrModelId } = await params;
    const tool = await resolveMechanismTool(toolIdOrModelId);
    if (!tool || !tool.model_id) return apiError('工具不存在或未注册，请先确认模型已发布', 1, 404);
    if (tool.status !== 'enabled') return apiError('工具已禁用（模型未发布或已停用）', 2, 409);

    const model = await getModel(tool.model_id);
    if (!model) return apiError('模型不存在', 1, 404);
    if (model.status !== 'published' || !model.enabled) {
      return apiError('模型未发布或已停用，不可作为工具调用', 2, 409);
    }

    const body = (await request.json().catch(() => ({}))) as {
      arguments?: Record<string, unknown>;
      inputs?: Record<string, unknown>;
      params?: Record<string, unknown>;
      line_id?: string;
      tenant_id?: string;
      user_id?: string;
      request_tags?: Record<string, unknown>;
      version_policy?: 'latest_published' | 'pinned';
      version?: number;
      strict_unit?: boolean;
    };
    const args = body.arguments ?? body.inputs ?? {};
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return apiError('arguments 必须是对象', 1, 400);
    }

    const { result, version, invocation_id } = await invokeModel({
      modelId: tool.model_id,
      versionPolicy: body.version_policy === 'pinned' ? 'pinned' : 'latest_published',
      version: body.version,
      lineId: body.line_id,
      tenantId: body.tenant_id ?? null,
      userId: body.user_id ?? user.id ?? null,
      requestTags: body.request_tags ?? null,
      inputs: args as Record<string, unknown>,
      params: body.params ?? {},
      strictUnit: Boolean(body.strict_unit),
      source: 'agent_tool',
      actor: user,
      agentId: tool.tool_id,
    });
    await recordAudit({
      action: AUDIT.MECHANISM_TOOL_INVOKE,
      actor: user,
      request,
      resourceType: 'mechanism_tool',
      resourceId: tool.tool_id,
      detail: {
        model_id: tool.model_id,
        model_code: model.code,
        version: version.version,
        invocation_id,
        execution_mode: version.execution_mode,
      },
    });
    return apiSuccess({
      tool_id: tool.tool_id,
      model_id: tool.model_id,
      model_code: model.code,
      version: version.version,
      version_id: version.id,
      execution_mode: version.execution_mode,
      outputs: result.outputs,
      output_meta: result.output_meta,
      intermediate: result.intermediate,
      unit_warnings: result.unit_warnings,
      hybrid: result.hybrid ?? null,
      invocation_id,
    });
  } catch (e) {
    return faultResponse(e, 'mechanism-tools/:modelId/invoke POST');
  }
}
