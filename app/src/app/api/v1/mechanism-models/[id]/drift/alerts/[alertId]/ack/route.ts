import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { ackDriftAlert } from '@/lib/mechanism-drift';

// POST /api/v1/mechanism-models/:id/drift/alerts/:alertId/ack
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; alertId: string }> },
) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id, alertId } = await params;
    const alert = await ackDriftAlert(id, alertId, user.id);
    if (!alert) return apiError('告警记录不存在', 1, 404);
    await recordAudit({
      action: AUDIT.MECHANISM_DRIFT_ACK,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: id,
      detail: { alert_id: alertId },
    });
    return apiSuccess(alert, '告警已确认');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/alerts/:alertId/ack POST');
  }
}
