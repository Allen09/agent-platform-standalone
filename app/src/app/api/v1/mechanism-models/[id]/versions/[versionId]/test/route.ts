import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { MechanismError } from '@/lib/mechanism-errors';
import { AUDIT, recordAudit } from '@/lib/audit';
import { testVersion } from '@/lib/mechanism';
import { resolveDataSourceInputs, validateSourceValues } from '@/lib/data-sources';

// POST /api/v1/mechanism-models/:id/versions/:versionId/test - 试算
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id, versionId } = await params;
    const body = (await request.json()) as {
      inputs?: Record<string, unknown>;
      params?: Record<string, unknown>;
      strict_unit?: boolean;
      data_source_id?: string;
      source_query?: Record<string, unknown>;
      source_values?: Record<string, unknown>;
    };
    const sourceValuesError = validateSourceValues(body?.source_values);
    if (sourceValuesError) {
      throw new MechanismError(`source_values ${sourceValuesError}`, 400);
    }
    // 数据源拉取 + 合并与 invoke 共用同一实现；未传 data_source_id 时行为完全不变
    const resolved = await resolveDataSourceInputs(body?.data_source_id, body?.inputs ?? {}, {
      values: body?.source_values,
      query: body?.source_query,
      manualParams: body?.params ?? {},
    });
    const result = await testVersion(
      id,
      versionId,
      resolved.inputs,
      resolved.params,
      Boolean(body?.strict_unit),
      user,
      resolved.data_source_id,
    );
    await recordAudit({
      action: AUDIT.MECHANISM_TEST,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: {
        model_id: id,
        invocation_id: result.invocation_id,
        outputs: Object.keys(result.result.outputs),
        data_source_id: resolved.data_source_id,
      },
    });
    return apiSuccess({
      outputs: result.result.outputs,
      output_meta: result.result.output_meta,
      intermediate: result.result.intermediate,
      unit_warnings: result.result.unit_warnings,
      invocation_id: result.invocation_id,
      version: result.version.version,
      data_source_id: resolved.data_source_id,
      data_source_name: resolved.data_source_name,
    });
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/test POST');
  }
}
