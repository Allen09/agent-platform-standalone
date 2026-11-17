import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { updateVersionRuntime } from '@/lib/mechanism';

// PUT /api/v1/mechanism-models/:id/versions/:versionId/runtime - 切换执行方式（内置公式 / 外部 runtime）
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
      execution_mode?: string;
      runtime_id?: string | null;
      runtime_config?: Record<string, unknown>;
    };
    if (!body || typeof body !== 'object') return apiError('请求体非法');
    const version = await updateVersionRuntime(
      id,
      versionId,
      {
        execution_mode: body.execution_mode,
        runtime_id: body.runtime_id ?? null,
        runtime_config: body.runtime_config,
      },
      user,
    );
    await recordAudit({
      action: AUDIT.MECHANISM_RUNTIME_BIND,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: versionId,
      detail: {
        model_id: id,
        execution_mode: version.execution_mode,
        runtime_id: version.runtime_id ?? null,
      },
    });
    return apiSuccess(version, '执行方式已更新');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/runtime PUT');
  }
}
