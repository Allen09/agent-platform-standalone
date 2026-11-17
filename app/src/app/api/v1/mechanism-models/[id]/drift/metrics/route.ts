import { apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { evaluateDrift, getUsageSummary, listDriftAlerts } from '@/lib/mechanism-drift';

// GET /api/v1/mechanism-models/:id/drift/metrics?window_days=7&group_by=version|line
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const evaluation = await evaluateDrift(id, {
      window_days: Number(searchParams.get('window_days') || 0) || undefined,
      output_code: searchParams.get('output_code') || undefined,
      persist_alert: false,
    });
    const alerts = await listDriftAlerts(id, { status: 'open', page: 1, pageSize: 20 });
    const usage = await getUsageSummary(id, {
      days: Number(searchParams.get('window_days') || 30),
      group_by: (searchParams.get('usage_group_by') as 'day' | 'version' | 'line') || 'day',
    });
    return apiSuccess({ ...evaluation, open_alerts: alerts.list, open_alert_count: alerts.total, usage });
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/metrics GET');
  }
}
