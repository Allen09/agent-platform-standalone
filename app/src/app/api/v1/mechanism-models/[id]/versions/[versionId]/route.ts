import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { getVersion, updateVersionDefinition, type FormulaInput, type VariableInput } from '@/lib/mechanism';

// GET /api/v1/mechanism-models/:id/versions/:versionId
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id, versionId } = await params;
    const detail = await getVersion(id, versionId);
    if (!detail) return apiError('版本不存在', 404, 404);
    return apiSuccess(detail);
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId GET');
  }
}

// PUT /api/v1/mechanism-models/:id/versions/:versionId - 保存变量与公式
export async function PUT(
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
      variables?: VariableInput[];
      formulas?: FormulaInput[];
      change_summary?: string;
      precision_spec?: Record<string, unknown>;
    };
    const updated = await updateVersionDefinition(id, versionId, body ?? {}, user);
    await recordAudit({
      action: AUDIT.MECHANISM_UPDATE,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: {
        model_id: id,
        variable_count: updated.variables.length,
        formula_count: updated.formulas.length,
      },
    });
    return apiSuccess(updated, '保存成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId PUT');
  }
}
