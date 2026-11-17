import { apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { getUsageSummary, listDriftAlerts } from '@/lib/mechanism-drift';

// GET /api/v1/mechanism-models/:id/drift/overview - 当前状态 + 触发记录 + 调用量汇总
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const alerts = await listDriftAlerts(id, {
      status: searchParams.get('status') || 'open',
      page: 1,
      pageSize: 50,
    });
    const usage = await getUsageSummary(id, {
      days: Number(searchParams.get('days') || 30),
      group_by: (searchParams.get('group_by') as 'day' | 'version' | 'line') || 'day',
    });
    return apiSuccess({
      alerts: alerts.list,
      alert_count: alerts.total,
      usage,
    });
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/overview GET');
  }
}
