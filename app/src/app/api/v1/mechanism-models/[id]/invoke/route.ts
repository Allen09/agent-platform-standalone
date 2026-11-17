import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { invokeModel } from '@/lib/mechanism';
import { resolveDataSourceInputs } from '@/lib/data-sources';

// POST /api/v1/mechanism-models/:id/invoke - 服务端调用（内置公式或外部 runtime）
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json()) as {
      inputs?: Record<string, unknown>;
      params?: Record<string, unknown>;
      version_policy?: 'latest_published' | 'pinned';
      version?: number;
      line_id?: string;
      tenant_id?: string;
      user_id?: string;
      /** 灰度请求特征：批次号、工况标签等，如 { batch_no: 'B2026-1104-01' } */
      request_tags?: Record<string, unknown>;
      strict_unit?: boolean;
      data_source_id?: string;
      source_values?: Record<string, unknown>;
      source_query?: Record<string, unknown>;
    };
    if (!body || typeof body !== 'object') return apiError('请求体非法');

    // 数据源拉取 + 合并（手工 inputs/params 优先于数据源值），与试算/工作流节点共用同一实现
    const resolved = await resolveDataSourceInputs(body.data_source_id, body.inputs ?? {}, {
      values: body.source_values,
      query: body.source_query,
      manualParams: body.params ?? {},
    });
    const inputs = resolved.inputs;
    const dataSourceId = resolved.data_source_id;

    const { result, model, version, invocation_id } = await invokeModel({
      modelId: id,
      versionPolicy: body.version_policy === 'pinned' ? 'pinned' : 'latest_published',
      version: body.version,
      lineId: body.line_id,
      // 灰度分流上下文：未显式传 user_id 时回落到当前调用者，便于按用户维度分流
      tenantId: body.tenant_id ?? null,
      userId: body.user_id ?? user.id ?? null,
      requestTags: body.request_tags ?? null,
      inputs,
      params: resolved.params,
      strictUnit: Boolean(body.strict_unit),
      source: 'api',
      dataSourceId,
      actor: user,
    });
    await recordAudit({
      action: AUDIT.MECHANISM_INVOKE,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: id,
      detail: {
        model_code: model.code,
        version: version.version,
        invocation_id,
        source: 'api',
        execution_mode: version.execution_mode,
        data_source_id: dataSourceId,
      },
    });
    return apiSuccess({
      outputs: result.outputs,
      output_meta: result.output_meta,
      intermediate: result.intermediate,
      unit_warnings: result.unit_warnings,
      hybrid: result.hybrid ?? null,
      invocation_id,
      model_code: model.code,
      version: version.version,
      version_id: version.id,
      execution_mode: version.execution_mode,
    });
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/invoke POST');
  }
}
