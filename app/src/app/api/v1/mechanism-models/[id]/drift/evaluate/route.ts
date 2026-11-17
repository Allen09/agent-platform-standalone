import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { evaluateDrift } from '@/lib/mechanism-drift';

// POST /api/v1/mechanism-models/:id/drift/evaluate - 手动触发评估（超阈写告警）
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json().catch(() => ({}))) as {
      window_days?: number;
      output_code?: string;
    };
    const evaluation = await evaluateDrift(id, {
      window_days: body.window_days,
      output_code: body.output_code,
      persist_alert: true,
    });
    await recordAudit({
      action: AUDIT.MECHANISM_DRIFT_EVALUATE,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: id,
      detail: {
        window_days: evaluation.window_days,
        sample_size: evaluation.sample_size,
        alerts_created: (evaluation.alerts as unknown[]).length,
      },
    });
    return apiSuccess(evaluation, '评估完成');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/evaluate POST');
  }
}
